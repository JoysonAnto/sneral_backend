import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import logger from '../utils/logger';

export const initializeSentry = () => {
    const sentryDsn = process.env.SENTRY_DSN;

    if (!sentryDsn) {
        logger.warn('Sentry DSN not configured, error tracking disabled');
        return;
    }

    const otelCollectorUrl = process.env.OTEL_COLLECTOR_URL?.trim();
    const spanProcessors = otelCollectorUrl
        ? [
              new BatchSpanProcessor(
                  new OTLPTraceExporter({
                      url: otelCollectorUrl,
                  })
              ) as any,
          ]
        : undefined;

    Sentry.init({
        dsn: sentryDsn,
        environment: process.env.NODE_ENV || 'development',

        // Set sample rate for performance monitoring
        tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,

        // Set sample rate for profiling
        profilesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,

        integrations: [
            nodeProfilingIntegration() as any,
        ],

        ...(spanProcessors ? { openTelemetrySpanProcessors: spanProcessors } : {}),

        // Filter out sensitive data
        beforeSend(event) {
            if (event.request?.headers) {
                delete event.request.headers['authorization'];
                delete event.request.headers['cookie'];
            }

            return event;
        },
    });

    Sentry.setTag('app_name', 'backend');
    Sentry.setTag('service.name', process.env.OTEL_SERVICE_NAME || 'snearal-backend');

    logger.info(
        otelCollectorUrl
            ? `Sentry initialized successfully (OTLP Collector forwarding enabled -> ${otelCollectorUrl})`
            : 'Sentry initialized successfully'
    );
};

export { Sentry };
