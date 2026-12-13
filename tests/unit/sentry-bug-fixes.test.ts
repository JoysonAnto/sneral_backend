const mockPrisma = {
    servicePartner: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
    },
    booking: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
    },
    partnerRewardRule: {
        findMany: jest.fn(),
    },
    partnerRewardClaim: {
        findMany: jest.fn(),
    },
    notification: {
        findUnique: jest.fn(),
    },
    transaction: {
        findMany: jest.fn(),
        count: jest.fn(),
    },
};

const mockCaptureException = jest.fn();
const mockScope = {
    setContext: jest.fn(),
    setUser: jest.fn(),
    setLevel: jest.fn(),
    setTag: jest.fn(),
};

jest.mock('../../src/config/database', () => ({
    __esModule: true,
    default: mockPrisma,
}));

jest.mock('../../src/config/sentry', () => ({
    Sentry: {
        withScope: (cb: (scope: any) => void) => cb(mockScope),
        captureException: mockCaptureException,
    },
}));

jest.mock('../../src/utils/logger', () => {
    const mockLogger = {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };
    return {
        __esModule: true,
        default: mockLogger,
        logger: mockLogger,
    };
});

import { authorize, checkPermission } from '../../src/middleware/auth.middleware';
import { errorHandler } from '../../src/middleware/error.middleware';
import { PartnerRewardService } from '../../src/services/partner-reward.service';
import { PartnerController } from '../../src/controllers/partner.controller';
import { BookingService } from '../../src/services/booking.service';
import { NotificationService } from '../../src/services/notification.service';
import notificationRouter from '../../src/routes/notification.routes';
import { WalletService } from '../../src/services/wallet.service';
import { ForbiddenError, UnauthorizedError, BadRequestError, NotFoundError, AppError } from '../../src/utils/errors';

describe('Sentry Issue Bug Fixes Regression Suite', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.SENTRY_DSN;
    });

    describe('SNEARAL-BACKEND-S: authorize & checkPermission Express 4 error forwarding', () => {
        it('forwards ForbiddenError via next() synchronously without returning a rejected promise', () => {
            const middleware = authorize('SERVICE_PARTNER', 'BUSINESS_PARTNER');
            const req: any = { user: { userId: 'user-1', role: 'CUSTOMER', email: 'c@example.com' } };
            const res: any = {};
            const next = jest.fn();

            const result = middleware(req, res, next);
            expect(result).toBeUndefined();
            expect(next).toHaveBeenCalledTimes(1);
            const passedErr = next.mock.calls[0][0];
            expect(passedErr).toBeInstanceOf(ForbiddenError);
            expect(passedErr.statusCode).toBe(403);
        });

        it('forwards UnauthorizedError and ForbiddenError cleanly from checkPermission()', () => {
            const middleware = checkPermission('manage_payouts');
            const nextNoUser = jest.fn();
            const r1 = middleware({} as any, {} as any, nextNoUser);
            expect(r1).toBeUndefined();
            expect(nextNoUser.mock.calls[0][0]).toBeInstanceOf(UnauthorizedError);

            const nextDenied = jest.fn();
            const r2 = middleware(
                { user: { userId: 'u-2', role: 'CUSTOMER', email: 'c2@example.com', permissions: [] } } as any,
                {} as any,
                nextDenied
            );
            expect(r2).toBeUndefined();
            expect(nextDenied.mock.calls[0][0]).toBeInstanceOf(ForbiddenError);
        });
    });

    describe('SNEARAL-BACKEND-J: PartnerController.getTodayRewards & PartnerRewardService', () => {
        it('passes req.user.userId to getPartnerDailyRewards and resolves partner daily rewards', async () => {
            mockPrisma.servicePartner.findFirst.mockResolvedValue({
                id: 'partner-profile-id',
                user_id: 'partner-user-id',
            });
            mockPrisma.booking.findMany.mockResolvedValue([]);
            mockPrisma.partnerRewardRule.findMany.mockResolvedValue([]);
            mockPrisma.partnerRewardClaim.findMany.mockResolvedValue([]);

            const controller = new PartnerController();
            const req: any = { user: { userId: 'partner-user-id', role: 'SERVICE_PARTNER', email: 'p@example.com' } };
            const res: any = { json: jest.fn(), status: jest.fn().mockReturnThis() };
            const next = jest.fn();

            await controller.getTodayRewards(req, res, next);

            expect(next).not.toHaveBeenCalled();
            expect(mockPrisma.servicePartner.findFirst).toHaveBeenCalledWith({
                where: {
                    OR: [{ user_id: 'partner-user-id' }, { id: 'partner-user-id' }],
                },
            });
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    data: expect.objectContaining({
                        todayStats: expect.objectContaining({ completedJobs: 0 }),
                    }),
                })
            );
        });

        it('also resolves when partner.id is passed directly to getPartnerDailyRewards', async () => {
            mockPrisma.servicePartner.findFirst.mockResolvedValue({
                id: 'partner-profile-id',
                user_id: 'partner-user-id',
            });
            mockPrisma.booking.findMany.mockResolvedValue([]);
            mockPrisma.partnerRewardRule.findMany.mockResolvedValue([]);
            mockPrisma.partnerRewardClaim.findMany.mockResolvedValue([]);

            const service = new PartnerRewardService();
            const result = await service.getPartnerDailyRewards('partner-profile-id');
            expect(result.totalBonusEarnedToday).toBe(0);
        });
    });

    describe('SNEARAL-BACKEND-V: BookingService.getBookingById co-partner & service-mapping access', () => {
        it('allows assigned co-partners via assigned_partners and eligible partners via PartnerService', async () => {
            const service = new BookingService();

            mockPrisma.booking.findUnique.mockResolvedValueOnce({
                id: 'booking-1',
                customer_id: 'cust-1',
                status: 'IN_PROGRESS',
                partner_id: 'lead-partner-id',
                partner: { user_id: 'lead-user-id' },
                assigned_partners: [
                    { status: 'ACCEPTED', partner: { id: 'co-partner-id', user_id: 'co-user-id' } },
                ],
                items: [{ service_id: 'svc-1', service: { category_id: 'cat-1' } }],
            });

            const coPartnerView = await service.getBookingById('booking-1', 'co-user-id', 'SERVICE_PARTNER');
            expect(coPartnerView.id).toBe('booking-1');

            mockPrisma.booking.findUnique.mockResolvedValueOnce({
                id: 'booking-2',
                customer_id: 'cust-1',
                status: 'SEARCHING_PARTNER',
                partner_id: null,
                partner: null,
                assigned_partners: [],
                items: [{ service_id: 'svc-2', service: { category_id: 'cat-2' } }],
            });
            mockPrisma.servicePartner.findUnique.mockResolvedValueOnce({
                id: 'eligible-partner-id',
                category_id: 'cat-other',
                services: [{ service_id: 'svc-2' }],
            });

            const eligibleView = await service.getBookingById('booking-2', 'eligible-user-id', 'SERVICE_PARTNER');
            expect(eligibleView.id).toBe('booking-2');
        });
    });

    describe('Error middleware Sentry filtering', () => {
        it('does not send expected 4xx AppErrors to Sentry, but captures 5xx / unexpected errors', () => {
            process.env.SENTRY_DSN = 'https://example@sentry.io/1';
            const req: any = { method: 'GET', url: '/test', ip: '127.0.0.1', headers: {}, get: jest.fn() };
            const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            errorHandler(new UnauthorizedError('Invalid or expired token'), req, res, next);
            expect(res.status).toHaveBeenCalledWith(401);
            expect(mockCaptureException).not.toHaveBeenCalled();

            errorHandler(new AppError('Upstream failure', 502, 'BAD_GATEWAY'), req, res, next);
            expect(res.status).toHaveBeenCalledWith(502);
            expect(mockCaptureException).toHaveBeenCalledTimes(1);

            errorHandler(new Error('Unexpected crash'), req, res, next);
            expect(res.status).toHaveBeenCalledWith(500);
            expect(mockCaptureException).toHaveBeenCalledTimes(2);
        });
    });

    describe('SNEARAL-BACKEND-Y: notification unregister-device route order & NotFoundError', () => {
        it('registers DELETE /unregister-device before DELETE /:id so logout does not hit deleteNotification', () => {
            const deleteLayers = (notificationRouter as any).stack.filter(
                (layer: any) => layer.route && layer.route.methods?.delete
            );
            const paths = deleteLayers.map((layer: any) => layer.route.path);
            const unregisterIdx = paths.indexOf('/unregister-device');
            const paramIdx = paths.indexOf('/:id');

            expect(unregisterIdx).toBeGreaterThanOrEqual(0);
            expect(paramIdx).toBeGreaterThan(unregisterIdx);
        });

        it('throws NotFoundError (404) instead of raw Error (500) when notification is missing', async () => {
            mockPrisma.notification.findUnique.mockResolvedValueOnce(null);
            const notificationService = new NotificationService();
            await expect(notificationService.deleteNotification('missing-id', 'user-1')).rejects.toBeInstanceOf(
                NotFoundError
            );
        });
    });

    describe('SNEARAL-BACKEND-11: WalletService.getTransactions category fallback & enum validation', () => {
        it('routes ?type=DEBIT to where.category instead of crashing Prisma TransactionType', async () => {
            mockPrisma.transaction.findMany.mockResolvedValueOnce([]);
            mockPrisma.transaction.count.mockResolvedValueOnce(0);

            const walletService = new WalletService();
            await walletService.getTransactions('user-1', { page: '1', limit: '20', type: 'DEBIT' });

            expect(mockPrisma.transaction.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        user_id: 'user-1',
                        category: 'DEBIT',
                    }),
                })
            );
            const passedWhere = mockPrisma.transaction.findMany.mock.calls[0][0].where;
            expect(passedWhere.type).toBeUndefined();
        });

        it('rejects invalid transaction type with BadRequestError instead of Prisma validation 500', async () => {
            const walletService = new WalletService();
            await expect(walletService.getTransactions('user-1', { type: 'NONEXISTENT_ENUM' })).rejects.toBeInstanceOf(
                BadRequestError
            );
        });
    });

    describe('SNEARAL-BACKEND-10: Malformed JSON SyntaxError handling', () => {
        it('returns 400 BAD_JSON without capturing in Sentry', () => {
            process.env.SENTRY_DSN = 'https://example@sentry.io/1';
            const syntaxErr: any = new SyntaxError('Unexpected token t in JSON at position 0');
            syntaxErr.status = 400;
            syntaxErr.type = 'entity.parse.failed';
            syntaxErr.body = 'test';

            const req: any = { method: 'POST', url: '/', ip: '127.0.0.1', headers: {}, get: jest.fn() };
            const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();

            errorHandler(syntaxErr, req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: false,
                    error: expect.objectContaining({ code: 'BAD_JSON' }),
                })
            );
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
    });
});
