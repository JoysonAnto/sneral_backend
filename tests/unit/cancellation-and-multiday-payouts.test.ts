jest.mock('../../src/socket/socket.server', () => ({
    getIO: () => ({
        of: () => ({
            to: () => ({ emit: jest.fn() }),
            emit: jest.fn(),
        }),
        to: () => ({ emit: jest.fn() }),
        emit: jest.fn(),
    }),
}));

jest.mock('../../src/config/socket', () => ({
    getIO: () => ({
        of: () => ({
            to: () => ({ emit: jest.fn() }),
            emit: jest.fn(),
        }),
    }),
}));

jest.mock('../../src/services/fcm.service', () => ({
    fcmService: {
        notifyCustomerBookingCreated: jest.fn(async () => undefined),
        notifyAdminsNewBooking: jest.fn(async () => undefined),
        notifyCustomerPartnerAccepted: jest.fn(async () => undefined),
        notifyPartnerHoursExtended: jest.fn(async () => undefined),
    },
}));

jest.mock('../../src/services/email.service', () => ({
    EmailService: jest.fn().mockImplementation(() => ({
        sendVerificationEmail: jest.fn().mockResolvedValue(true),
        sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
        sendBookingConfirmation: jest.fn().mockResolvedValue(true),
        sendPauseOTPEmail: jest.fn().mockResolvedValue(true),
        sendResumeOTPEmail: jest.fn().mockResolvedValue(true),
    })),
}));

import prisma from '../../src/config/database';
import { AdminService } from '../../src/services/admin.service';
import { BookingService } from '../../src/services/booking.service';
import { CashfreeService } from '../../src/services/cashfree.service';
import { PartnerMatchingService } from '../../src/services/partner-matching.service';
import { PaymentService } from '../../src/services/payment.service';
import { WalletService } from '../../src/services/wallet.service';

describe('Cancellation Upgrade, Cashfree/Wallet Refunds & Configurable Multi-Day Payouts', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.spyOn(prisma.platformSettings, 'findMany').mockResolvedValue([
            { key: 'commission_rate', value: '0.15' },
            { key: 'gst_enabled', value: 'false' },
            { key: 'gst_rate', value: '0' },
            { key: 'customer_gst_enabled', value: 'false' },
            { key: 'customer_gst_rate', value: '0' },
            { key: 'tds_enabled', value: 'false' },
            { key: 'tds_rate', value: '0' },
            { key: 'partner_cancel_block_distance_km', value: '1' },
        ] as any);
        jest.spyOn(prisma.platformSettings, 'findUnique').mockResolvedValue(null);
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
        jest.spyOn(prisma.couponRedemption, 'findFirst').mockResolvedValue(null);
        jest.spyOn(AdminService.prototype, 'getDashboardStats').mockResolvedValue({} as any);
        jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);
    });

    describe('1. Configurable 85% Multi-Day Paused Job Payout (16h / ₹2000 / ₹600 advance)', () => {
        const runTwoDaySettlement = async (commissionRateStr: string) => {
            jest.spyOn(prisma.platformSettings, 'findMany').mockResolvedValue([
                { key: 'commission_rate', value: commissionRateStr },
                { key: 'gst_enabled', value: 'false' },
                { key: 'gst_rate', value: '0' },
                { key: 'customer_gst_enabled', value: 'false' },
                { key: 'customer_gst_rate', value: '0' },
                { key: 'tds_enabled', value: 'false' },
                { key: 'tds_rate', value: '0' },
            ] as any);

            const eightHoursAgo = new Date(Date.now() - 8 * 60 * 60 * 1000);
            const state: any = {
                booking: {
                    id: 'bk-16h',
                    booking_number: 'BK16H',
                    customer_id: 'cust-1',
                    partner_id: 'sp-1',
                    status: 'IN_PROGRESS',
                    payment_status: 'PARTIAL',
                    total_amount: 2000, // 16h * ₹125/hr
                    advance_amount: 600, // 30% upfront advance held for Day 2 end
                    remaining_amount: 1400,
                    estimated_duration: 960, // 16 hours
                    hourly_rate: 125,
                    started_at: eightHoursAgo,
                    updated_at: eightHoursAgo,
                    pause_otp: null,
                    resume_otp: null,
                    is_paused: false,
                    before_service_images: ['https://cdn/before.jpg'],
                    after_service_images: [],
                    commission_amount: 0,
                    platform_fee: 0,
                    items: [{ service: { id: 'svc-1', name: 'Full Home Care', base_price: 125, duration: 60, category_id: 'cat-1' } }],
                    customer: { id: 'cust-1', email: 'c@test.com', full_name: 'Customer' },
                    partner: { id: 'sp-1', user_id: 'u-sp-1', user: { id: 'u-sp-1', full_name: 'Partner' } },
                    pause_milestones: [],
                },
                payments: [
                    {
                        id: 'pay-adv',
                        booking_id: 'bk-16h',
                        payment_status: 'COMPLETED',
                        amount: 600,
                        payment_method: 'CASHFREE',
                        gateway_response: { base_amount: 600, type: 'ADVANCE' },
                    },
                ],
                milestones: [] as any[],
                wallets: {
                    'cust-1': { user_id: 'cust-1', balance: 5000, withdrawable_balance: 5000, promo_balance: 0, locked_balance: 0 },
                    'u-sp-1': { user_id: 'u-sp-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0 },
                    'admin-1': { user_id: 'admin-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0 },
                } as Record<string, any>,
                transactions: [] as any[],
                partner: {
                    id: 'sp-1',
                    user_id: 'u-sp-1',
                    kyc_status: 'APPROVED',
                    identity_kyc_approved: true,
                    category_id: 'cat-1',
                    approved_categories: ['cat-1'],
                    skill_categories: ['cat-1'],
                    availability_status: 'BUSY',
                    is_on_hold: false,
                    is_blacklisted: false,
                },
            };

            jest.spyOn(prisma.user, 'findFirst').mockImplementation((async ({ where }: any) => {
                if (where?.role === 'SUPER_ADMIN') return { id: 'admin-1', role: 'SUPER_ADMIN' };
                return null;
            }) as any);

            jest.spyOn(prisma.booking, 'findUnique').mockImplementation((async () => ({
                ...state.booking,
                pause_milestones: [...state.milestones],
            })) as any);
            jest.spyOn(prisma.booking, 'count').mockResolvedValue(0);
            jest.spyOn(prisma.booking, 'findFirst').mockResolvedValue(null);
            jest.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);
            jest.spyOn(prisma.invoice, 'findUnique').mockResolvedValue(null);
            jest.spyOn(prisma.invoice, 'create').mockResolvedValue({ id: 'inv-1' } as any);
            jest.spyOn(prisma.referralTracking, 'findFirst').mockResolvedValue(null);
            jest.spyOn(prisma.booking, 'update').mockImplementation((async ({ data }: any) => {
                state.booking = { ...state.booking, ...data };
                return { ...state.booking, pause_milestones: [...state.milestones] };
            }) as any);

            jest.spyOn(prisma.bookingPartner, 'updateMany').mockResolvedValue({ count: 1 } as any);
            jest.spyOn(prisma.bookingStatusHistory, 'create').mockResolvedValue({} as any);
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);

            jest.spyOn(prisma.payment, 'findMany').mockImplementation((async () =>
                state.payments.filter((p: any) => p.payment_status === 'COMPLETED')
            ) as any);
            jest.spyOn(prisma.payment, 'create').mockImplementation((async ({ data }: any) => {
                const p = { id: `pay-${state.payments.length + 1}`, ...data };
                state.payments.push(p);
                return p;
            }) as any);

            const msModel = (prisma as any).bookingPauseMilestone;
            jest.spyOn(msModel, 'create').mockImplementation(async ({ data }: any) => {
                const ms = {
                    id: `ms-${state.milestones.length + 1}`,
                    created_at: new Date(),
                    partner_payout_distributed: false,
                    paid_amount: 0,
                    ...data,
                };
                state.milestones.unshift(ms);
                return ms;
            });
            jest.spyOn(msModel, 'findUnique').mockImplementation(async ({ where }: any) => {
                const found = state.milestones.find((m: any) => m.id === where.id);
                return found ? { ...found, booking: state.booking } : null;
            });
            jest.spyOn(msModel, 'findMany').mockImplementation(async () => [...state.milestones]);
            jest.spyOn(msModel, 'findFirst').mockImplementation(async () => {
                const found = state.milestones.find((m: any) => !m.resumed_at);
                return found ? { ...found } : null;
            });
            jest.spyOn(msModel, 'update').mockImplementation(async ({ where, data }: any) => {
                const idx = state.milestones.findIndex((m: any) => m.id === where.id);
                state.milestones[idx] = { ...state.milestones[idx], ...data };
                return state.milestones[idx];
            });
            jest.spyOn(msModel, 'updateMany').mockImplementation(async ({ where, data }: any) => {
                let count = 0;
                state.milestones = state.milestones.map((m: any) => {
                    const matchId = !where.id || m.id === where.id;
                    const matchDist =
                        where.partner_payout_distributed === undefined ||
                        m.partner_payout_distributed === where.partner_payout_distributed;
                    if (matchId && matchDist) {
                        count++;
                        return { ...m, ...data };
                    }
                    return m;
                });
                return { count };
            });

            jest.spyOn(prisma.servicePartner, 'findUnique').mockImplementation((async () => state.partner) as any);
            jest.spyOn(prisma.servicePartner, 'update').mockImplementation((async ({ data }: any) => {
                state.partner = { ...state.partner, ...data };
                return state.partner;
            }) as any);

            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    wallet: {
                        findUnique: async ({ where }: any) => state.wallets[where.user_id],
                        create: async ({ data }: any) => {
                            state.wallets[data.user_id] = data;
                            return data;
                        },
                        update: async ({ where, data }: any) => {
                            const w = state.wallets[where.user_id];
                            if (data.balance?.decrement) w.balance -= data.balance.decrement;
                            if (data.balance?.increment) w.balance += data.balance.increment;
                            if (data.withdrawable_balance?.decrement) w.withdrawable_balance -= data.withdrawable_balance.decrement;
                            if (data.withdrawable_balance?.increment) w.withdrawable_balance += data.withdrawable_balance.increment;
                            return w;
                        },
                    },
                    transaction: {
                        create: async ({ data }: any) => {
                            const t = { id: `tx-${state.transactions.length + 1}`, ...data };
                            state.transactions.push(t);
                            return t;
                        },
                    },
                    payment: {
                        findMany: async () => state.payments.filter((p: any) => p.payment_status === 'COMPLETED'),
                        create: async ({ data }: any) => {
                            const p = { id: `pay-${state.payments.length + 1}`, ...data };
                            state.payments.push(p);
                            return p;
                        },
                    },
                    booking: {
                        findUnique: async () => state.booking,
                        update: async ({ data }: any) => {
                            state.booking = { ...state.booking, ...data };
                            return state.booking;
                        },
                    },
                    bookingPauseMilestone: msModel,
                })
            );
            jest.spyOn(prisma.transaction, 'findFirst').mockImplementation((async ({ where }: any) =>
                state.transactions.find((t: any) => t.booking_id === where.booking_id && t.type === where.type) || null
            ) as any);

            const bookingSvc = new BookingService();
            const paymentSvc = new PaymentService();

            // Day 1 pause after 8h worked -> Customer pays ₹1,000 (30% advance ₹600 held, remaining becomes ₹400)
            const preview = await bookingSvc.getPausePreview('bk-16h', 'sp-1');
            const pauseGen = await bookingSvc.generatePauseOTP(
                'bk-16h',
                'sp-1',
                'Multi-day Day 1 done',
                'MULTI_DAY_WORK',
                ['https://cdn/day1.jpg']
            );

            await paymentSvc.createPayment('cust-1', {
                bookingId: 'bk-16h',
                amount: pauseGen.summary.sessionAmount,
                method: 'WALLET',
                type: 'MILESTONE',
                milestoneId: pauseGen.milestone.id,
            });

            const day1PartnerWallet = state.wallets['u-sp-1'].balance;

            // Day 2 resume & final remaining balance ₹400 payment
            await bookingSvc.verifyPauseJob('bk-16h', 'sp-1', pauseGen.otp, ['https://cdn/day1.jpg'], 'Multi-day Day 1 done');
            state.booking.status = 'IN_PROGRESS';
            state.booking.is_paused = false;
            state.booking.after_service_images = ['https://cdn/after.jpg'];

            await paymentSvc.createPayment('cust-1', {
                bookingId: 'bk-16h',
                amount: state.booking.remaining_amount, // ₹400 remaining balance
                method: 'WALLET',
                type: 'FINAL',
            });

            // Day 2 final completion -> Partner gets remaining share out of ₹600 advance + ₹400 balance (= ₹1,000)
            state.booking.completion_otp = '123456';
            await bookingSvc.verifyCompletionOTP('bk-16h', 'sp-1', '123456');

            return {
                preview,
                pauseGen,
                day1PartnerWallet,
                totalPartnerWallet: state.wallets['u-sp-1'].balance,
                finalRemainingPaidOnDay2: state.booking.remaining_amount,
                day2Increment: Number((state.wallets['u-sp-1'].balance - day1PartnerWallet).toFixed(2)),
            };
        };

        it('matches exact ₹2,000 (16h) -> ₹600 adv -> Day 1 8h ₹1,000 (₹850 payout) -> Day 2 ₹400 balance (₹850 payout = ₹1,700 total @ 85%)', async () => {
            const res = await runTwoDaySettlement('0.15');
            expect(res.preview.partnerShareRate).toBeCloseTo(0.85, 4);
            expect(res.pauseGen.summary.sessionAmount).toBe(1000);
            expect(res.pauseGen.summary.remainingAfterHold).toBe(400);
            expect(res.pauseGen.summary.estimatedPartnerShare).toBe(850);
            expect(res.day1PartnerWallet).toBe(850);
            expect(res.day2Increment).toBe(850);
            expect(res.totalPartnerWallet).toBe(1700);
        });

        it('respects configurable non-85% Admin commission rate (commission_rate = 0.20 => 80% partner share)', async () => {
            const res = await runTwoDaySettlement('0.20');
            expect(res.preview.partnerShareRate).toBeCloseTo(0.8, 4);
            expect(res.day1PartnerWallet).toBe(800);
            expect(res.day2Increment).toBe(800);
            expect(res.totalPartnerWallet).toBe(1600);
        });
    });

    describe('2. Customer Cancellation Policy & Cashfree/Wallet Advance Refunds', () => {
        it('refunds 100% of advance back to original Cashfree payment source before partner acceptance', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-cf-cancel',
                booking_number: 'BKCF1',
                customer_id: 'cust-1',
                partner_id: null,
                partner_accepted_at: null,
                status: 'SEARCHING_PARTNER',
                payment_status: 'PARTIAL',
                advance_amount: 600,
                total_amount: 2000,
                payments: [
                    {
                        id: 'pay-cf-1',
                        amount: 600,
                        refund_amount: 0,
                        payment_method: 'CASHFREE',
                        payment_status: 'COMPLETED',
                        cashfree_order_id: 'ORDER_CF_ABC',
                    },
                ],
                customer: { id: 'cust-1' },
            } as any);
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue(null);
            jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
                {
                    id: 'pay-cf-1',
                    amount: 600,
                    payment_method: 'CASHFREE',
                    payment_status: 'COMPLETED',
                    cashfree_order_id: 'ORDER_CF_ABC',
                    gateway_response: { base_amount: 600 },
                },
            ] as any);
            jest.spyOn(prisma.payment, 'update').mockResolvedValue({} as any);
            jest.spyOn(prisma.payment, 'create').mockResolvedValue({ id: 'pay-ref-1', refund_id: 'REF_BKCF1' } as any);
            jest.spyOn(prisma.booking, 'update').mockResolvedValue({ id: 'bk-cf-cancel', status: 'CANCELLED', customer: {}, items: [] } as any);
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
            jest.spyOn(BookingService.prototype, 'updateBookingStatus').mockResolvedValue({ id: 'bk-cf-cancel', status: 'CANCELLED' } as any);

            const cfRefundSpy = jest.spyOn(CashfreeService.prototype, 'createRefund').mockResolvedValue({
                success: true,
                refundId: 'REF_CF_OK',
                cfRefundId: '123456',
                status: 'SUCCESS',
                data: { refund_id: 'REF_CF_OK' },
                message: 'ok',
            });
            const walletRefundSpy = jest.spyOn(WalletService.prototype, 'creditCustomerRefund').mockResolvedValue({} as any);

            const svc = new BookingService();
            await svc.cancelBooking('bk-cf-cancel', 'cust-1', 'CUSTOMER', 'Changed plans before accept');

            expect(cfRefundSpy).toHaveBeenCalledTimes(1);
            expect(cfRefundSpy).toHaveBeenCalledWith('ORDER_CF_ABC', 600, expect.stringContaining('REF_'), expect.any(String));
            expect(walletRefundSpy).not.toHaveBeenCalled();
        });

        it('refunds 100% of advance back to Snearal Wallet when paid via Wallet before partner acceptance', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-w-cancel',
                booking_number: 'BKW1',
                customer_id: 'cust-1',
                partner_id: null,
                partner_accepted_at: null,
                status: 'SEARCHING_PARTNER',
                payment_status: 'PARTIAL',
                advance_amount: 600,
                total_amount: 2000,
                payments: [
                    {
                        id: 'pay-w-1',
                        amount: 600,
                        refund_amount: 0,
                        payment_method: 'WALLET',
                        payment_status: 'COMPLETED',
                        cashfree_order_id: null,
                    },
                ],
                customer: { id: 'cust-1' },
            } as any);
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue(null);
            jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
                {
                    id: 'pay-w-1',
                    amount: 600,
                    payment_method: 'WALLET',
                    payment_status: 'COMPLETED',
                    gateway_response: { base_amount: 600 },
                },
            ] as any);
            jest.spyOn(prisma.payment, 'update').mockResolvedValue({} as any);
            jest.spyOn(prisma.payment, 'create').mockResolvedValue({ id: 'pay-ref-w', refund_id: 'REF_BKW1' } as any);
            jest.spyOn(prisma.booking, 'update').mockResolvedValue({ id: 'bk-w-cancel', status: 'CANCELLED', customer: {}, items: [] } as any);
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
            jest.spyOn(BookingService.prototype, 'updateBookingStatus').mockResolvedValue({ id: 'bk-w-cancel', status: 'CANCELLED' } as any);

            const walletRefundSpy = jest.spyOn(WalletService.prototype, 'creditCustomerRefund').mockResolvedValue({} as any);
            const cfRefundSpy = jest.spyOn(CashfreeService.prototype, 'createRefund');

            const svc = new BookingService();
            await svc.cancelBooking('bk-w-cancel', 'cust-1', 'CUSTOMER', 'Changed mind before accept');

            expect(walletRefundSpy).toHaveBeenCalledWith('cust-1', 'bk-w-cancel', 600, expect.any(String));
            expect(cfRefundSpy).not.toHaveBeenCalled();
        });

        it('blocks customer cancellation and issues NO refund once partner has accepted', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-accepted',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                partner_accepted_at: new Date(),
                status: 'PARTNER_ACCEPTED',
            } as any);
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue(null);
            const refundSpy = jest.spyOn(PaymentService.prototype, 'processRefund');

            const svc = new BookingService();
            await expect(
                svc.cancelBooking('bk-accepted', 'cust-1', 'CUSTOMER', 'Want to cancel after accept')
            ).rejects.toThrow(/accepted/i);
            expect(refundSpy).not.toHaveBeenCalled();
        });
    });

    describe('3. Partner Cancellation Geofence (Admin-Configurable), Mandatory Photo Proof & Failover', () => {
        const mockPartnerContext = () => {
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                user_id: 'u-sp-1',
                current_latitude: 12.9716,
                current_longitude: 77.5946,
                user: { full_name: 'Partner One' },
            } as any);
            jest.spyOn(prisma.bookingPartner, 'findFirst').mockResolvedValue({
                id: 'bp-1',
                booking_id: 'bk-p-cancel',
                partner_id: 'sp-1',
                status: 'ACCEPTED',
            } as any);
        };

        it('blocks partner cancellation at ANY distance when photo proof is missing', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-p-cancel',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'PARTNER_ACCEPTED',
                service_latitude: 13.05, // ~9 km away
                service_longitude: 77.65,
            } as any);
            mockPartnerContext();

            const svc = new BookingService();
            await expect(
                svc.cancelBooking('bk-p-cancel', 'u-sp-1', 'SERVICE_PARTNER', 'Vehicle breakdown', {
                    isEmergency: true,
                    proofImages: [],
                    latitude: 12.9716,
                    longitude: 77.5946,
                })
            ).rejects.toThrow(/proof photo/i);
        });

        it('blocks non-emergency partner cancellation inside Admin-configured geofence (e.g. 2.5 km)', async () => {
            jest.spyOn(prisma.platformSettings, 'findUnique').mockResolvedValue({
                key: 'partner_cancel_block_distance_km',
                value: '2.5',
            } as any);
            // ~1.8 km away: allowed under 1 km default, BLOCKED under Admin 2.5 km setting!
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-p-cancel',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'PARTNER_ACCEPTED',
                service_latitude: 12.9878,
                service_longitude: 77.5946,
            } as any);
            mockPartnerContext();

            const svc = new BookingService();
            await expect(
                svc.cancelBooking('bk-p-cancel', 'u-sp-1', 'SERVICE_PARTNER', 'Traffic delay', {
                    isEmergency: false,
                    proofImages: ['https://cdn/proof1.jpg'],
                    latitude: 12.9716,
                    longitude: 77.5946,
                })
            ).rejects.toThrow(/within 2\.5 km/i);
        });

        it('permits emergency partner cancellation with photo proof inside geofence, saves proof, frees partner, and triggers next partner search', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-p-cancel',
                booking_number: 'BKFAILOVER',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'PARTNER_ACCEPTED',
                required_partners_count: 1,
                service_latitude: 12.9730, // ~0.16 km away (< 1 km)
                service_longitude: 77.5946,
            } as any);
            mockPartnerContext();

            const bpUpdateSpy = jest.spyOn(prisma.bookingPartner, 'updateMany').mockResolvedValue({ count: 1 } as any);
            const spUpdateSpy = jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({ id: 'sp-1' } as any);
            jest.spyOn(prisma.bookingPartner, 'findMany').mockResolvedValue([]);
            const bookingUpdateSpy = jest.spyOn(prisma.booking, 'update').mockResolvedValue({
                id: 'bk-p-cancel',
                booking_number: 'BKFAILOVER',
                customer_id: 'cust-1',
                status: 'SEARCHING_PARTNER',
                partner_id: null,
                customer: {},
                items: [],
                assigned_partners: [],
            } as any);
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
            const dispatchSpy = jest
                .spyOn(BookingService.prototype, 'findAndNotifyPartners')
                .mockResolvedValue([] as any);

            const svc = new BookingService();
            const updated = await svc.cancelBooking(
                'bk-p-cancel',
                'u-sp-1',
                'SERVICE_PARTNER',
                'Flat tyre on bridge',
                {
                    isEmergency: true,
                    proofImages: ['https://cdn/tyre-proof.jpg'],
                    latitude: 12.9716,
                    longitude: 77.5946,
                }
            );

            expect(bpUpdateSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        status: 'CANCELLED_BY_PARTNER',
                        cancellation_proof_images: ['https://cdn/tyre-proof.jpg'],
                        is_emergency_cancellation: true,
                    }),
                })
            );
            expect(spUpdateSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 'sp-1' },
                    data: { availability_status: 'AVAILABLE' },
                })
            );
            expect(bookingUpdateSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        partner_id: null,
                        status: 'SEARCHING_PARTNER',
                        retry_count: 0,
                        current_search_radius: 2.0,
                    }),
                })
            );
            expect(updated.status).toBe('SEARCHING_PARTNER');
            expect(dispatchSpy).toHaveBeenCalledWith('bk-p-cancel');
        });

        it('excludes partners who already cancelled this booking in findAvailablePartners', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-p-cancel',
                service_latitude: 12.9716,
                service_longitude: 77.5946,
                items: [{ service: { category_id: 'cat-1', category: { name: 'Cleaning' } } }],
            } as any);
            jest.spyOn(prisma.bookingPartner, 'findMany').mockResolvedValue([
                { partner_id: 'sp-cancelled' },
            ] as any);
            const spFindManySpy = jest.spyOn(prisma.servicePartner, 'findMany').mockResolvedValue([]);

            const matcher = new PartnerMatchingService();
            await matcher.findAvailablePartners('bk-p-cancel');

            expect(spFindManySpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        id: { notIn: ['sp-cancelled'] },
                    }),
                })
            );
        });
    });
});
