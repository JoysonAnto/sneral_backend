import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import { AppError } from '../utils/errors';
import { Sentry } from '../config/sentry';
import {
    sanitizeHeaders,
    scrubSensitiveData,
    scrubString,
} from '../utils/complianceScrubber';
import fs from 'fs';
import path from 'path';

// Ensure error log directory exists
const errorLogDir = path.join(process.cwd(), 'logs', 'errors');
if (!fs.existsSync(errorLogDir)) {
    fs.mkdirSync(errorLogDir, { recursive: true });
}

/**
 * Global error handling middleware
 * Logs all errors to Winston and JSON files
 */
export const errorHandler = (
    err: Error | AppError,
    req: Request,
    res: Response,
    _next: NextFunction
): void => {
    try {
        const cleanUrl = scrubString(req.originalUrl || req.url);

        // Create detailed compliance-scrubbed error log (never persist raw bodies, PII, or IP addresses)
        const errorLog = {
            timestamp: new Date().toISOString(),
            method: req.method,
            url: cleanUrl,
            userAgent: req.get('user-agent'),
            body: scrubSensitiveData(req.body),
            params: scrubSensitiveData(req.params),
            query: scrubSensitiveData(req.query),
            error: {
                name: err.name,
                message: scrubString(err.message),
                stack: err.stack ? scrubString(err.stack) : undefined,
            },
        };

        // Return 400 cleanly for malformed URL encoding (e.g., GET /%c0) without Sentry 500 noise
        if (err instanceof URIError) {
            logger.warn('Malformed URI encoding received:', { method: req.method, url: cleanUrl });
            res.status(400).json({
                success: false,
                error: {
                    code: 'INVALID_URI',
                    message: 'Malformed URL path',
                },
            });
            return;
        }

        // Log malformed JSON body-parser errors cleanly as HTTP 400 without Sentry 500 noise
        const isJsonParseError =
            err instanceof SyntaxError &&
            ((err as any).status === 400 || (err as any).statusCode === 400 || (err as any).type === 'entity.parse.failed') &&
            'body' in err;
        if (isJsonParseError) {
            logger.warn('Malformed JSON body received:', { method: req.method, url: cleanUrl });
            res.status(400).json({
                success: false,
                error: {
                    code: 'BAD_JSON',
                    message: 'Invalid JSON request body',
                },
            });
            return;
        }

        // Log to Winston
        logger.error('API Error:', errorLog);

        const isScannerProbe =
            err instanceof AppError &&
            err.statusCode === 404 &&
            (/\.(php|rb|py|pl|cgi|asp|aspx|jsp|bak|old|orig|save|swp|pem|key|crt|log|cfg|conf|ini|yml|yaml|toml|md|sql|tar|gz|zip)$/i.test(cleanUrl) ||
                /\/(?:_profiler|wp-admin|wp-login|xmlrpc|\.env|\.git)/i.test(cleanUrl) ||
                !/^\/api\/v1\//i.test(cleanUrl));

        const isCriticalFlow4xx =
            !isScannerProbe &&
            err instanceof AppError &&
            err.statusCode >= 400 &&
            err.statusCode < 500 &&
            (/\/payments?\b|\/webhook|\/cashfree-return|\/verify-otp\b/i.test(cleanUrl) ||
                (err.statusCode === 404 && err.code !== 'NOT_FOUND' && /^\/api\/v1\/(payments?|bookings?|orders?|wallet)/i.test(cleanUrl)));

        // Send unexpected / 5xx server errors and critical flow 4xx failures to Sentry
        const shouldCaptureInSentry = !(err instanceof AppError) || err.statusCode >= 500 || isCriticalFlow4xx;
        if (process.env.SENTRY_DSN && shouldCaptureInSentry) {
            Sentry.withScope((scope) => {
                scope.setContext('request', {
                    method: req.method,
                    url: cleanUrl,
                    headers: sanitizeHeaders(req.headers as Record<string, unknown>),
                    query: errorLog.query,
                });
                scope.setTag('http.method', req.method);
                scope.setTag('http.route', scrubString(req.route?.path || req.path || cleanUrl.split('?')[0]));

                // Add pseudonymous user context if available
                if (req.user?.userId) {
                    scope.setUser({
                        id: req.user.userId,
                    });
                }

                // Set severity level
                if (err instanceof AppError) {
                    scope.setLevel(err.statusCode >= 500 ? 'error' : 'warning');
                    scope.setTag('error.code', err.code);
                    scope.setTag('http.status_code', String(err.statusCode));
                }

                Sentry.captureException(err);
            });
        }

        // Also log to separate error file for runtime tracking
        const errorFileName = `error-${new Date().toISOString().split('T')[0]}.json`;
        const errorFilePath = path.join(errorLogDir, errorFileName);

        try {
            let existingErrors: any[] = [];
            if (fs.existsSync(errorFilePath)) {
                const fileContent = fs.readFileSync(errorFilePath, 'utf-8');
                existingErrors = JSON.parse(fileContent);
            }
            existingErrors.push(errorLog);
            fs.writeFileSync(errorFilePath, JSON.stringify(existingErrors, null, 2));
        } catch (logError) {
            logger.error('Failed to write error log file:', logError);
        }

        // Handle AppError instances
        if (err instanceof AppError) {
            res.status(err.statusCode).json({
                success: false,
                error: {
                    code: err.code,
                    message: err.message,
                    ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
                },
            });
            return;
        }

        // Handle generic errors
        const statusCode = 500;
        const message = process.env.NODE_ENV === 'production'
            ? 'Internal server error'
            : err.message;

        res.status(statusCode).json({
            success: false,
            error: {
                code: 'INTERNAL_SERVER_ERROR',
                message,
                ...(process.env.NODE_ENV === 'development' && { stack: err.stack }),
            },
        });
    } catch (handlerError) {
        // Fallback error handling
        logger.error('Error in error handler:', handlerError);
        res.status(500).json({
            success: false,
            error: {
                code: 'CRITICAL_ERROR',
                message: 'An unexpected error occurred',
            },
        });
    }
};
