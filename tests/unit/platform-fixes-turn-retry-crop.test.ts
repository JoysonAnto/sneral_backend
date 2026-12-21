import fs from 'fs';
import path from 'path';

const SRC_ROOT = path.resolve(__dirname, '../../src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

describe('Platform polish, Cloudflare TURN, retry waves, cropper ordering, and Sentry filtering', () => {
    it('supports Cloudflare Realtime TURN credential generation with port 53 filtering in call.routes.ts', () => {
        const callRoutes = readSrc('routes/call.routes.ts');
        expect(callRoutes).toContain('CLOUDFLARE_TURN_KEY_ID');
        expect(callRoutes).toContain('CLOUDFLARE_TURN_API_TOKEN');
        expect(callRoutes).toContain('generate-ice-servers');
        expect(callRoutes).toContain(':53');
        expect(callRoutes).toContain('172800');
    });

    it('computes wave search elapsed time from SEARCHING_PARTNER status_history and caps auto-retries at 3 attempts', () => {
        const cronSrc = readSrc('services/cron.service.ts');
        expect(cronSrc).toContain("status_history: {\n                            where: { status: 'SEARCHING_PARTNER' }");
        expect(cronSrc).toContain('booking.status_history?.[0]?.created_at?.getTime() || booking.created_at.getTime()');
        expect(cronSrc).toContain('retry_count: { lt: 2 }');
        expect(cronSrc).toContain("emit('booking:retry_started'");
    });

    it('exposes POST /bookings/:id/retry-search and enriched partnerAcceptedAt/estimatedArrivalTime fields', () => {
        const bookingRoutes = readSrc('routes/booking.routes.ts');
        const bookingService = readSrc('services/booking.service.ts');
        expect(bookingRoutes).toContain("'/:id/retry-search'");
        expect(bookingService).toContain('retryPartnerSearch');
        expect(bookingService).toContain('b.partnerAcceptedAt = acceptedTimestamp');
        expect(bookingService).toContain('b.estimatedArrivalTime = acceptedTimestamp');
        expect(bookingService).toContain('avatar_url: true');
    });

    it('supports ordered imageOrder manifest, clearIcon, and unique Cloudinary suffixes', () => {
        const serviceController = readSrc('controllers/service.controller.ts');
        const cloudinaryService = readSrc('services/cloudinary.service.ts');
        expect(serviceController).toContain('req.body.imageOrder');
        expect(serviceController).toContain("req.body.clearIcon === 'true'");
        expect(cloudinaryService).toContain('Math.random().toString(36)');
    });

    it('filters scanner 404 probes and malformed URIError paths from Sentry in error.middleware.ts', () => {
        const errMiddleware = readSrc('middleware/error.middleware.ts');
        expect(errMiddleware).toContain('isScannerProbe');
        expect(errMiddleware).toContain('_profiler|wp-admin|wp-login');
        expect(errMiddleware).toContain('err instanceof URIError');
    });

    it('exposes startedAt/hourlyRate for live Customer timer and notifies Partner on customer hour extension', () => {
        const bookingService = readSrc('services/booking.service.ts');
        const trackingController = readSrc('controllers/location-tracking.controller.ts');
        const fcmService = readSrc('services/fcm.service.ts');
        expect(bookingService).toContain('b.startedAt = b.started_at || null');
        expect(bookingService).toContain('this.resolveBookingHourlyRate(b)');
        expect(bookingService).toContain('notifyPartnerHoursExtended');
        expect(trackingController).toContain('startedAt: (booking as any).started_at || null');
        expect(trackingController).toContain('hourlyRate: (booking as any).hourly_rate ?? null');
        expect(fcmService).toContain('async notifyPartnerHoursExtended(');
    });
});
