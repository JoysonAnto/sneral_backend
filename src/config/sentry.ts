import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import logger from '../utils/logger';
import { scrubSentryBreadcrumb, scrubSentryEvent } from '../utils/complianceScrubber';

export const initializeSentry = () => {
    const sentryDsn = process.env.SENTRY_DSN;

    if (!sentryDsn) {
        logger.warn('Sentry DSN not configured, error tracking disabled');
        return;
    }

    const otelCollectorUrl = process.env.OTEL_COLLECTOR_URL?.trim();
    let spanProcessors: any[] | undefined;

    if (otelCollectorUrl) {
        try {
            // Lazy-require so containers updated via dist-only deploy never crash if package is absent
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { BatchSpanProcessor } = require('@opentelemetry/sdk-trace-base');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
            spanProcessors = [
                new BatchSpanProcessor(
                    new OTLPTraceExporter({
                        url: otelCollectorUrl,
                    })
                ),
            ];
        } catch (otelErr) {
            logger.warn('OTLP trace exporter unavailable; continuing with direct Sentry SDK only:', otelErr);
        }
    }

    Sentry.init({
        dsn: sentryDsn,
        environment: process.env.NODE_ENV || 'development',

        sendDefaultPii: false,

        // Set sample rate for performance monitoring
        tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,

        // Set sample rate for profiling
        profilesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,

        integrations: [
            nodeProfilingIntegration() as any,
        ],

        ...(spanProcessors ? { openTelemetrySpanProcessors: spanProcessors } : {}),

        // Enforce strict zero-PII compliance scrubbing before leaving process
        beforeSend(event) {
            return scrubSentryEvent(event);
        },

        beforeBreadcrumb(breadcrumb) {
            return scrubSentryBreadcrumb(breadcrumb);
        },
    });

    Sentry.setTag('app_name', 'backend');
    Sentry.setTag('service.name', process.env.OTEL_SERVICE_NAME || 'snearal-backend');

    logger.info(
        spanProcessors
            ? `Sentry initialized successfully (OTLP Collector forwarding enabled -> ${otelCollectorUrl})`
            : 'Sentry initialized successfully'
    );
};

export { Sentry };
