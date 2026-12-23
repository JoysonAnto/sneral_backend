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
import { PaymentService } from '../../src/services/payment.service';
import { WalletService } from '../../src/services/wallet.service';
import { LocationTrackingService } from '../../src/services/location-tracking.service';

describe('Hold Order, Completed-Hours Milestone Billing & Next Job Availability', () => {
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
        ] as any);
        jest.spyOn(prisma.platformSettings, 'findUnique').mockResolvedValue(null);
        jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(null);
        jest.spyOn(prisma.couponRedemption, 'findFirst').mockResolvedValue(null);
        jest.spyOn(AdminService.prototype, 'getDashboardStats').mockResolvedValue({} as any);
    });

    it('treats <15 min early pause as ₹0 (no payment required) and allows direct Pause PIN verify', async () => {
        const startedAt = new Date(Date.now() - 8 * 60 * 1000); // 8 mins elapsed
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: 'bk-grace',
            booking_number: 'BKGRACE',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            status: 'IN_PROGRESS',
            total_amount: 2000,
            advance_amount: 600,
            remaining_amount: 1400,
            estimated_duration: 600,
            started_at: startedAt,
            updated_at: startedAt,
            pause_otp: null,
            pause_milestones: [],
            items: [{ service: { base_price: 200, duration: 60, category_id: 'cat-1' } }],
            customer: { id: 'cust-1', email: 'c@test.com', full_name: 'Cust' },
            partner: { user_id: 'u-sp-1' },
        } as any);
        jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
            { payment_status: 'COMPLETED', amount: 600, gateway_response: { base_amount: 600, type: 'ADVANCE' } },
        ] as any);
        const createdMilestones: any[] = [];
        jest.spyOn((prisma as any).bookingPauseMilestone, 'create').mockImplementation((async ({ data }: any) => {
            const row = { id: 'ms-grace', ...data };
            createdMilestones.push(row);
            return row;
        }) as any);
        jest.spyOn(prisma.booking, 'update').mockResolvedValue({} as any);
        jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);

        const svc = new BookingService();
        const res = await svc.generatePauseOTP('bk-grace', 'sp-1', 'Missing specialized drill', 'MISSING_TOOLS', ['https://cdn/1.jpg']);

        expect(res.summary.graceApplied).toBe(true);
        expect(res.summary.sessionAmount).toBe(0);
        expect(res.summary.requiresPayment).toBe(false);
        expect(createdMilestones[0].payment_status).toBe('NOT_REQUIRED');
        expect(createdMilestones[0].paused_at).toBeNull();
    });

    it('bills full completed hours strictly from remaining 70% pool (without deducting 30% advance), locks Pause PIN until paid, credits Partner 85% immediately, and reconciles final 30% delta on completion', async () => {
        const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
        const state: any = {
            booking: {
                id: 'bk-multiday',
                booking_number: 'BKMD100',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'PARTIAL',
                total_amount: 2000, // 10h @ 200/hr
                advance_amount: 600, // 30% upfront
                remaining_amount: 1400, // 70% remaining
                estimated_duration: 600,
                started_at: fourHoursAgo,
                updated_at: fourHoursAgo,
                pause_otp: null,
                resume_otp: null,
                is_paused: false,
                before_service_images: ['https://cdn/b1.jpg'],
                after_service_images: [],
                commission_amount: 0,
                platform_fee: 0,
                items: [{ service: { id: 'svc-1', name: 'Deep Cleaning', base_price: 200, duration: 60, category_id: 'cat-1' } }],
                customer: { id: 'cust-1', email: 'c@test.com', full_name: 'Alice' },
                partner: { id: 'sp-1', user_id: 'u-sp-1', user: { id: 'u-sp-1', full_name: 'Bob Pro' } },
                pause_milestones: [],
            },
            payments: [
                { id: 'pay-adv', booking_id: 'bk-multiday', payment_status: 'COMPLETED', amount: 600, gateway_response: { base_amount: 600, type: 'ADVANCE' } },
            ],
            milestones: [] as any[],
            wallets: {
                'cust-1': { user_id: 'cust-1', balance: 5000, withdrawable_balance: 5000, promo_balance: 0, locked_balance: 0 },
                'u-sp-1': { user_id: 'u-sp-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0 },
                'admin-1': { user_id: 'admin-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0 },
            } as Record<string, any>,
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
            transactions: [] as any[],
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
                const matchDist = where.partner_payout_distributed === undefined || m.partner_payout_distributed === where.partner_payout_distributed;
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
        const walletSvc = new WalletService();

        // 1. Partner requests hold after 4 hours worked -> ₹800 due from 70% pool (₹1400 remaining); 30% ₹600 stays reserved!
        const pauseReq = await bookingSvc.generatePauseOTP('bk-multiday', 'sp-1', 'Waiting for tiles', 'MISSING_MATERIALS', ['https://cdn/p1.jpg']);
        expect(pauseReq.summary.sessionAmount).toBe(800);
        expect(pauseReq.summary.advanceAmountHeldForEnd).toBe(600);
        expect(pauseReq.summary.requiresPayment).toBe(true);
        const msId = pauseReq.milestone.id;

        // 2. Customer view hides Pause OTP while milestone payment is PENDING; Partner view NEVER sees Pause OTP
        const lockedCustomerView = await bookingSvc.getBookingById('bk-multiday', 'cust-1', 'CUSTOMER');
        expect(lockedCustomerView.pauseOtp).toBeNull();
        const partnerView = await bookingSvc.getBookingById('bk-multiday', 'u-sp-1', 'SERVICE_PARTNER');
        expect(partnerView.pauseOtp).toBeNull();

        // 3. Partner cannot bypass payment by trying Pause PIN directly
        await expect(
            bookingSvc.verifyPauseJob('bk-multiday', 'sp-1', pauseReq.otp, [], 'Waiting for tiles')
        ).rejects.toThrow(/Online payment of ₹800 for completed hours is pending/i);

        // 4. Customer pays ₹800 milestone from remaining 70% pool via Wallet -> credits Partner 85% (₹680) immediately
        const payRes = await paymentSvc.createPayment('cust-1', {
            bookingId: 'bk-multiday',
            amount: 800,
            method: 'WALLET',
            type: 'MILESTONE',
            milestoneId: msId,
        });
        expect(payRes.status).toBe('COMPLETED');
        expect(state.booking.remaining_amount).toBe(600); // 1400 - 800 = 600 remaining (untouched 30% + unworked delta)
        expect(state.booking.payment_status).toBe('PARTIAL');
        expect(state.wallets['u-sp-1'].balance).toBe(680); // 85% of 800 credited immediately
        expect(state.wallets['admin-1'].balance).toBe(120); // 15% of 800

        // 5. Customer view now unlocks Pause PIN
        const unlockedCustomerView = await bookingSvc.getBookingById('bk-multiday', 'cust-1', 'CUSTOMER');
        expect(unlockedCustomerView.pauseOtp).toBe(pauseReq.otp);

        // 6. Partner verifies Pause PIN -> job transitions to PAUSED
        const pausedRes = await bookingSvc.verifyPauseJob('bk-multiday', 'sp-1', pauseReq.otp, [], 'Waiting for tiles');
        expect(pausedRes.booking.status).toBe('PAUSED');
        expect(state.milestones[0].paused_at).toBeTruthy();

        // 7. Partner selects "Go for Next Order" -> partner becomes AVAILABLE to receive flash jobs
        const nextAction = await bookingSvc.setPostHoldAction('bk-multiday', 'sp-1', 'NEXT_JOB');
        expect(nextAction.availabilityStatus).toBe('AVAILABLE');
        expect(state.partner.availability_status).toBe('AVAILABLE');

        // 8. Final Day 2 Settlement: Customer pays remaining ₹600 -> distributeEarnings credits remaining delta (₹1020 Partner, ₹180 Admin)
        state.payments.push({
            id: 'pay-final',
            booking_id: 'bk-multiday',
            payment_status: 'COMPLETED',
            amount: 600,
            gateway_response: { base_amount: 600, type: 'FULL' },
        });
        state.booking.payment_status = 'COMPLETED';
        state.booking.remaining_amount = 0;
        state.booking.status = 'COMPLETED';

        await walletSvc.distributeEarnings('bk-multiday');
        expect(state.wallets['u-sp-1'].balance).toBe(1700); // 680 + 1020 = exactly 85% of ₹2000
        expect(state.wallets['admin-1'].balance).toBe(300);  // 120 + 180 = exactly 15% of ₹2000
        expect(state.booking.commission_amount).toBe(1700);
    });

    it('lets partner with a PAUSED held order accept a flash job, and blocks resuming held order while flash job is active', async () => {
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: 'bk-flash',
            booking_number: 'BKFLASH1',
            partner_id: null,
            status: 'SEARCHING_PARTNER',
            required_partners_count: 1,
            items: [{ service: { category_id: 'cat-1' } }],
        } as any);
        jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
            id: 'sp-1',
            user_id: 'u-sp-1',
            kyc_status: 'APPROVED',
            identity_kyc_approved: true,
            approved_categories: ['cat-1'],
        } as any);
        // No active non-paused job (bk-held is PAUSED so findFirst for PARTNER_ACCEPTED/ARRIVED/IN_PROGRESS returns null)
        const findFirstSpy = jest.spyOn(prisma.booking, 'findFirst').mockResolvedValue(null);
        jest.spyOn(prisma.bookingPartner, 'findMany').mockResolvedValue([]);
        jest.spyOn(prisma.bookingPartner, 'upsert').mockResolvedValue({} as any);
        jest.spyOn(prisma.booking, 'update').mockResolvedValue({
            id: 'bk-flash',
            booking_number: 'BKFLASH1',
            customer_id: 'cust-2',
            partner_id: 'sp-1',
            status: 'PARTNER_ACCEPTED',
            items: [{ service: { category_id: 'cat-1' } }],
            customer: { full_name: 'Flash Cust' },
            partner: { user_id: 'u-sp-1', user: { full_name: 'Bob' } },
        } as any);
        const spUpdateSpy = jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({} as any);

        const svc = new BookingService();
        jest.spyOn(svc as any, 'sendBookingNotifications').mockImplementation(async () => undefined);
        const accepted = await svc.acceptBooking('bk-flash', 'sp-1');
        expect(accepted.status).toBe('PARTNER_ACCEPTED');
        expect(findFirstSpy).toHaveBeenCalled();
        expect(spUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ availability_status: 'BUSY' }),
        }));

        // Now try to resume held order while bk-flash is IN_PROGRESS -> must reject cleanly
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: 'bk-held',
            partner_id: 'sp-1',
            status: 'PAUSED',
            customer: { email: 'c@test.com', full_name: 'Cust' },
        } as any);
        jest.spyOn(prisma.booking, 'findFirst').mockResolvedValue({
            id: 'bk-flash',
            booking_number: 'BKFLASH1',
        } as any);

        await expect(svc.generateResumeOTP('bk-held', 'sp-1')).rejects.toThrow(
            /finish or hold your current active order/i
        );
    });

    it('preserves partner OFFLINE/BUSY availability during background location pings and blocks customer self-cancel on PAUSED orders', async () => {
        jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
            availability_status: 'OFFLINE',
        } as any);
        const spUpdateSpy = jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({} as any);
        const histCreateSpy = jest.spyOn(prisma.partnerLocationHistory, 'create').mockResolvedValue({ recorded_at: new Date() } as any);
        jest.spyOn(prisma.booking, 'findMany').mockResolvedValue([]);

        await new LocationTrackingService().recordPartnerLocation('sp-1', 13.08, 80.27, 10);
        const updateArg = spUpdateSpy.mock.calls[0][0] as any;
        expect(updateArg.data.availability_status).toBeUndefined();
        expect(histCreateSpy.mock.calls[0][0].data.is_online).toBe(false);

        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: 'bk-held',
            customer_id: 'cust-1',
            partner_id: 'sp-1',
            status: 'PAUSED',
        } as any);
        jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue(null);

        await expect(
            new BookingService().cancelBooking('bk-held', 'cust-1', 'CUSTOMER', 'Changed mind')
        ).rejects.toThrow(/Cannot cancel the booking once it has been accepted by a partner/i);
    });
});
