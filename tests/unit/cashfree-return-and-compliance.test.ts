const mockCaptureMessage = jest.fn(() => 'evt-1');
const mockCaptureException = jest.fn(() => 'evt-2');

jest.mock('../../src/config/sentry', () => ({
    initializeSentry: jest.fn(),
    Sentry: {
        withScope: (fn: (scope: any) => void) =>
            fn({
                setLevel: jest.fn(),
                setTag: jest.fn(),
                setContext: jest.fn(),
                setUser: jest.fn(),
                setExtra: jest.fn(),
            }),
        captureMessage: (...args: any[]) => (mockCaptureMessage as any)(...args),
        captureException: (...args: any[]) => (mockCaptureException as any)(...args),
        flush: jest.fn().mockResolvedValue(true),
    },
}));

import crypto from 'crypto';
import request from 'supertest';
import {
    scrubSentryEvent,
    scrubSentryBreadcrumb,
    scrubSensitiveData,
    scrubString,
} from '../../src/utils/complianceScrubber';
import { CashfreeService } from '../../src/services/cashfree.service';
import { PaymentService } from '../../src/services/payment.service';
import { PaymentController } from '../../src/controllers/payment.controller';
import app from '../../src/app';

describe('Compliance Scrubber & Cashfree Redirect 404 Fix', () => {
    const originalEnv = process.env;

    beforeEach(() => {
        jest.restoreAllMocks();
        process.env = { ...originalEnv };
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    describe('Zero-PII Compliance Scrubber', () => {
        it('redacts sensitive keys, headers, cookies, user PII, and regex secrets from Sentry events', () => {
            const dirtyEvent = {
                message: 'Payment failed for customer@example.com with PAN ABCDE1234F phone 9876543210 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
                user: {
                    id: 'user-uuid-123',
                    email: 'customer@example.com',
                    ip_address: '103.45.67.89',
                    username: 'Ravi Kumar',
                },
                request: {
                    url: 'https://api.snearal.com/api/v1/auth/verify?otp=111000&phone=9876543210&bookingId=bk-1',
                    query_string: 'token=supersecret&otp=4455',
                    headers: {
                        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.abc.def',
                        cookie: 'session=secret',
                        'x-request-id': 'req-999',
                        'content-type': 'application/json',
                    },
                    cookies: { sid: 'abc' },
                    data: {
                        password: 'MyPassword@123',
                        otp: '111000',
                        aadhaarNumber: '2345 6789 0123',
                        upiId: 'test@okaxis',
                        orderId: 'ORDER_bk1_1765432109876',
                    },
                },
                extra: {
                    paymentSessionId: 'session_abc123',
                    pan: 'ABCDE1234F',
                    phone: '+91 9876543210',
                    orderId: 'ORDER_bk1_1765432109876',
                    aadhaarRaw: '2345 6789 0123',
                    docNote: 'Ref 2345 6789 0123',
                },
                exception: {
                    values: [
                        {
                            type: 'Error',
                            value: 'Failed UPI 9876543210@ybl for Bearer tokensecret123',
                        },
                    ],
                },
            };

            const clean = scrubSentryEvent(dirtyEvent);

            expect(clean.user).toEqual({ id: 'user-uuid-123' });
            expect(clean.request.cookies).toBeUndefined();
            expect(clean.request.headers.authorization).toBeUndefined();
            expect(clean.request.headers.cookie).toBeUndefined();
            expect(clean.request.headers['x-request-id']).toBe('req-999');
            expect(clean.request.data.password).toBe('[REDACTED]');
            expect(clean.request.data.otp).toBe('[REDACTED]');
            expect(clean.request.data.aadhaarNumber).toBe('[REDACTED]');
            expect(clean.request.data.upiId).toBe('[REDACTED]');
            expect(clean.request.data.orderId).toBe('ORDER_bk1_1765432109876');
            expect(clean.extra.paymentSessionId).toBe('[REDACTED]');
            expect(clean.extra.pan).toBe('[REDACTED]');
            expect(clean.extra.phone).toBe('[REDACTED]');
            expect(clean.extra.orderId).toBe('ORDER_bk1_1765432109876');
            expect(clean.extra.aadhaarRaw).toBe('[REDACTED]');
            expect(clean.extra.docNote).toBe('Ref [REDACTED_AADHAAR]');
            expect(clean.message).not.toContain('customer@example.com');
            expect(clean.message).not.toContain('ABCDE1234F');
            expect(clean.message).not.toContain('9876543210');
            expect(clean.message).not.toContain('eyJhbGci');
            expect(clean.request.url).toContain('otp=[REDACTED]');
            expect(clean.request.url).toContain('bookingId=bk-1');
            expect(clean.exception.values[0].value).not.toContain('9876543210@ybl');
            expect(clean.exception.values[0].value).not.toContain('tokensecret123');
        });

        it('scrubs circular references and breadcrumbs cleanly without throwing', () => {
            const obj: any = { password: 'secret', bookingId: 'b-1' };
            obj.self = obj;
            const scrubbed = scrubSensitiveData(obj) as any;
            expect(scrubbed.password).toBe('[REDACTED]');
            expect(scrubbed.bookingId).toBe('b-1');
            expect(scrubbed.self).toBe('[CIRCULAR]');

            const crumb = scrubSentryBreadcrumb({
                message: 'Visited https://api.snearal.com?token=abc&otp=1234',
                data: { phone: '9876543210', status: 200 },
            });
            expect(crumb.message).toContain('token=[REDACTED]');
            expect(crumb.message).toContain('otp=[REDACTED]');
            expect(crumb.data.phone).toBe('[REDACTED]');
            expect(crumb.data.status).toBe(200);
            expect(scrubString('4111-2222-3333-4444')).toBe('[REDACTED_CARD]');
        });
    });

    describe('Cashfree return_url, notify_url & HMAC verification', () => {
        it('sets return_url and notify_url to BACKEND_PUBLIC_URL endpoints', async () => {
            process.env.BACKEND_PUBLIC_URL = 'https://api.snearal.com/';
            process.env.FRONTEND_URL = 'https://admin.snearal.com';
            process.env.CASHFREE_CLIENT_ID = 'cf-id';
            process.env.CASHFREE_CLIENT_SECRET = 'cf-secret';

            const mockFetch = jest.fn().mockResolvedValue({
                ok: true,
                json: async () => ({ payment_session_id: 'sess_123' }),
            });
            (global as any).fetch = mockFetch;

            const service = new CashfreeService();
            const res = await service.createOrder(
                'ORDER_123_1765432109876',
                150,
                'user-1',
                '9876543210',
                'Test User',
                'test@example.com'
            );

            expect(res.success).toBe(true);
            const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
            expect(sentBody.order_meta.return_url).toBe(
                'https://api.snearal.com/api/v1/payments/cashfree-return?order_id={order_id}'
            );
            expect(sentBody.order_meta.notify_url).toBe(
                'https://api.snearal.com/api/v1/payments/webhook/cashfree'
            );
        });

        it('verifies Cashfree PG webhook HMAC signatures strictly', () => {
            process.env.CASHFREE_CLIENT_SECRET = 'test_cf_secret_key';
            const service = new CashfreeService();
            const rawBody = JSON.stringify({ data: { order: { order_id: 'ORDER_1', order_status: 'PAID' } } });
            const timestamp = '1765432109';
            const validSig = crypto
                .createHmac('sha256', 'test_cf_secret_key')
                .update(`${timestamp}${rawBody}`)
                .digest('base64');

            expect(service.verifyPGWebhookSignature(rawBody, timestamp, validSig)).toBe(true);
            expect(service.verifyPGWebhookSignature(rawBody, timestamp, 'invalid-sig')).toBe(false);
            expect(service.verifyPGWebhookSignature(rawBody + 'tamper', timestamp, validSig)).toBe(false);
        });

        it('returns HTTP 200 HTML (never 404) from PaymentController.handleCashfreeReturn', async () => {
            const controller = new PaymentController();
            jest
                .spyOn((controller as any).paymentService, 'reconcileCashfreeOrder')
                .mockResolvedValue({
                    status: 'PAID',
                    mode: 'booking',
                    orderId: 'ORDER_1_1765432109876',
                    message: 'Payment verified successfully',
                });

            const req: any = { query: { order_id: 'ORDER_1_1765432109876' } };
            const res: any = {
                status: jest.fn().mockReturnThis(),
                setHeader: jest.fn().mockReturnThis(),
                send: jest.fn().mockReturnThis(),
            };

            await controller.handleCashfreeReturn(req, res);

            expect(res.status).toHaveBeenCalledWith(200);
            const html = res.send.mock.calls[0][0];
            expect(html).toContain('Payment Confirmed');
            expect(html).toContain('client://payment-return');
        });

        it('rejects invalid Cashfree webhook signatures and reconciles valid ones', async () => {
            process.env.CASHFREE_CLIENT_SECRET = 'test_cf_secret_key';
            const service = new PaymentService();
            jest
                .spyOn(service, 'reconcileCashfreeOrder')
                .mockResolvedValue({
                    status: 'PAID',
                    mode: 'booking',
                    orderId: 'ORDER_99',
                    message: 'OK',
                });

            await expect(
                service.handleCashfreeWebhook('{"data":{}}', 'bad', '123', {})
            ).rejects.toThrow('Invalid Cashfree webhook signature');

            const rawBody = JSON.stringify({ data: { order: { order_id: 'ORDER_99' } } });
            const timestamp = '1765432109';
            const validSig = crypto
                .createHmac('sha256', 'test_cf_secret_key')
                .update(`${timestamp}${rawBody}`)
                .digest('base64');

            const ok = await service.handleCashfreeWebhook(
                rawBody,
                validSig,
                timestamp,
                JSON.parse(rawBody)
            );
            expect(ok).toEqual({
                handled: true,
                orderId: 'ORDER_99',
                status: 'PAID',
                mode: 'booking',
            });
        });
    });

    describe('Express 404 Sentry Reporting', () => {
        it('captures /api/v1/* 404 misses in Sentry but ignores bot scanner probes', async () => {
            process.env.SENTRY_DSN = 'https://public@sentry.example.com/1';
            mockCaptureMessage.mockClear();

            const apiRes = await request(app).get('/api/v1/nonexistent-payment-check?token=abc');
            expect(apiRes.status).toBe(404);
            expect(mockCaptureMessage).toHaveBeenCalledWith(
                'HTTP 404 Route Not Found: GET /api/v1/nonexistent-payment-check',
                'warning'
            );

            mockCaptureMessage.mockClear();
            const botRes = await request(app).get('/.env');
            expect(botRes.status).toBe(404);
            expect(mockCaptureMessage).not.toHaveBeenCalled();

            const rootApiProbe = await request(app).get('/api/');
            expect(rootApiProbe.status).toBe(404);
            const usageProbe = await request(app).get('/api/usage/stats');
            expect(usageProbe.status).toBe(404);
            const foreignHostProbe = await request(app).get('/api/v1/nonexistent-foreign-probe').set('Host', 'api.unocoin.com');
            expect(foreignHostProbe.status).toBe(404);
            expect(mockCaptureMessage).not.toHaveBeenCalled();
        });
    });
});
