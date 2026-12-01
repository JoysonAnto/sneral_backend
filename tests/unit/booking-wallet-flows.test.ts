import request from 'supertest';
import { generateAccessToken } from '../../src/utils/jwt.helper';

const state: {
    wallets: Record<string, any>;
    transactions: any[];
    withdrawalRequests: any[];
    bookings: Record<string, any>;
    payments: any[];
    users: Record<string, any>;
    partners: Record<string, any>;
    services: Record<string, any>;
    bookingPartners: any[];
    platformSettings: Record<string, any>;
} = {
    wallets: {},
    transactions: [],
    withdrawalRequests: [],
    bookings: {},
    payments: [],
    users: {},
    partners: {},
    services: {},
    bookingPartners: [],
    platformSettings: {},
};

function resetState() {
    state.wallets = {
        'cust-1': { user_id: 'cust-1', balance: 0, locked_balance: 0, on_hold_balance: 0, pending_payout: 0, type: 'CUSTOMER' },
        'partner-user-1': { user_id: 'partner-user-1', balance: 1000, locked_balance: 400, on_hold_balance: 0, pending_payout: 400, type: 'SERVICE_PARTNER' },
        'admin-1': { user_id: 'admin-1', balance: 0, locked_balance: 0, on_hold_balance: 0, pending_payout: 0, type: 'CUSTOMER' },
    };
    state.transactions = [];
    state.withdrawalRequests = [];
    state.payments = [];
    state.bookingPartners = [];
    state.users = {
        'cust-1': { id: 'cust-1', email: 'cust1@example.com', full_name: 'Customer One', phone_number: '9999999991', role: 'CUSTOMER' },
        'partner-user-1': { id: 'partner-user-1', email: 'partner1@example.com', full_name: 'Partner One', phone_number: '9999999992', role: 'SERVICE_PARTNER' },
        'co-partner-user': { id: 'co-partner-user', email: 'copartner@example.com', full_name: 'Co Partner', phone_number: '9999999993', role: 'SERVICE_PARTNER' },
        'admin-1': { id: 'admin-1', email: 'admin@example.com', full_name: 'Super Admin', role: 'SUPER_ADMIN' },
    };
    state.partners = {
        'partner-user-1': {
            id: 'partner-1',
            user_id: 'partner-user-1',
            category_id: 'cat-1',
            minimum_payout_threshold: 500,
            payout_methods: [{ id: 'pm-1', type: 'UPI', upi_id: 'partner@upi', is_default: true }],
            user: state.users['partner-user-1'],
            services: [{ service_id: '11111111-1111-4111-8111-111111111111' }],
        },
        'co-partner-user': {
            id: 'partner-2',
            user_id: 'co-partner-user',
            category_id: 'cat-other',
            minimum_payout_threshold: 500,
            payout_methods: [],
            user: state.users['co-partner-user'],
            services: [{ service_id: '11111111-1111-4111-8111-111111111111' }],
        },
    };
    state.services = {
        '11111111-1111-4111-8111-111111111111': {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Home Deep Cleaning',
            category_id: 'cat-1',
            base_price: 1000,
            duration: 60,
            is_active: true,
            is_deleted: false,
            allows_multiple_partners: true,
            category: { id: 'cat-1', name: 'Cleaning' },
        },
    };
    state.bookings = {};
    state.platformSettings = {
        platform_fee_wallet: '0',
        platform_commission_rate: '0.2',
        gst_enabled: 'true',
        gst_rate: '0.18',
    };
}

const mockPrisma: any = {
    $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
    user: {
        findUnique: jest.fn(async ({ where }: any) => state.users[where.id] || null),
        findFirst: jest.fn(async ({ where }: any) => {
            return Object.values(state.users).find((u: any) => !where?.role || u.role === where.role) || null;
        }),
        count: jest.fn(async () => Object.keys(state.users).length),
    },
    wallet: {
        findUnique: jest.fn(async ({ where }: any) => state.wallets[where.user_id] || null),
        create: jest.fn(async ({ data }: any) => {
            state.wallets[data.user_id] = { ...data };
            return state.wallets[data.user_id];
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const w = state.wallets[where.user_id];
            if (!w) throw new Error('Wallet not found');
            if (data.balance?.increment) w.balance += data.balance.increment;
            if (data.balance?.decrement) w.balance -= data.balance.decrement;
            if (data.locked_balance?.increment) w.locked_balance += data.locked_balance.increment;
            if (data.pending_payout?.increment) w.pending_payout += data.pending_payout.increment;
            return { ...w };
        }),
    },
    transaction: {
        findMany: jest.fn(async ({ where, take }: any) => {
            return state.transactions.filter((t) => (!where?.user_id || t.user_id === where.user_id)).slice(0, take || 50);
        }),
        findFirst: jest.fn(async ({ where }: any) => {
            return state.transactions.find((t) => (!where?.booking_id || t.booking_id === where.booking_id) && (!where?.type || t.type === where.type)) || null;
        }),
        count: jest.fn(async ({ where }: any) => {
            return state.transactions.filter((t) => (!where?.user_id || t.user_id === where.user_id)).length;
        }),
        aggregate: jest.fn(async ({ where }: any) => {
            const total = state.transactions
                .filter((t) => t.user_id === where.user_id && t.category === where.category)
                .reduce((acc, t) => acc + t.amount, 0);
            return { _sum: { amount: total } };
        }),
        create: jest.fn(async ({ data }: any) => {
            const tx = { id: `tx-${state.transactions.length + 1}`, created_at: new Date(), ...data };
            state.transactions.unshift(tx);
            return tx;
        }),
    },
    withdrawalRequest: {
        create: jest.fn(async ({ data }: any) => {
            const wr = { id: `wr-${state.withdrawalRequests.length + 1}`, ...data };
            state.withdrawalRequests.push(wr);
            return wr;
        }),
    },
    servicePartner: {
        findUnique: jest.fn(async ({ where }: any) => {
            if (where.user_id) return state.partners[where.user_id] || null;
            return Object.values(state.partners).find((p: any) => p.id === where.id) || null;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
            const orList = where?.OR || [];
            for (const cond of orList) {
                if (cond.user_id && state.partners[cond.user_id]) return state.partners[cond.user_id];
                const byId = Object.values(state.partners).find((p: any) => p.id === cond.id);
                if (byId) return byId;
            }
            return null;
        }),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
        count: jest.fn(async () => Object.keys(state.partners).length),
    },
    service: {
        findMany: jest.fn(async ({ where }: any) => {
            const ids = where?.id?.in || [];
            return ids.map((id: string) => state.services[id]).filter(Boolean);
        }),
        count: jest.fn(async () => Object.keys(state.services).length),
    },
    businessPartner: {
        count: jest.fn(async () => 0),
        findUnique: jest.fn(async () => null),
    },
    servicePackage: {
        findMany: jest.fn(async () => []),
    },
    bookingItem: {
        groupBy: jest.fn(async () => []),
    },
    booking: {
        create: jest.fn(async ({ data }: any) => {
            const id = `booking-${Object.keys(state.bookings).length + 1}`;
            const items = (data.items?.create || []).map((item: any, idx: number) => ({
                id: `bi-${idx + 1}`,
                ...item,
                service: state.services[item.service_id],
            }));
            const b = {
                id,
                ...data,
                items,
                customer: state.users[data.customer_id],
                partner: null,
                assigned_partners: [],
                payments: [],
                reviews: [],
                status_history: [],
                pause_milestones: [],
            };
            state.bookings[id] = b;
            return b;
        }),
        findUnique: jest.fn(async ({ where }: any) => {
            const b = state.bookings[where.id];
            if (!b) return null;
            return {
                ...b,
                partner: b.partner_id ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) : null,
                payments: state.payments.filter((p) => p.booking_id === b.id),
                assigned_partners: state.bookingPartners.filter((bp) => bp.booking_id === b.id),
            };
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const b = state.bookings[where.id];
            if (!b) throw new Error('Booking not found');
            if (data.status) b.status = data.status;
            if (data.payment_status) b.payment_status = data.payment_status;
            if (data.refund_amount?.increment) b.refund_amount = (b.refund_amount || 0) + data.refund_amount.increment;
            if (data.current_search_radius !== undefined) b.current_search_radius = data.current_search_radius;
            if (data.platform_fee !== undefined) b.platform_fee = data.platform_fee;
            if (data.commission_amount !== undefined) b.commission_amount = data.commission_amount;
            if (data.gst_amount !== undefined) b.gst_amount = data.gst_amount;
            return {
                ...b,
                customer: state.users[b.customer_id],
                partner: b.partner_id ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) : null,
            };
        }),
        count: jest.fn(async () => Object.keys(state.bookings).length),
        aggregate: jest.fn(async () => ({ _sum: { total_amount: 0 } })),
    },
    bookingPartner: {
        findMany: jest.fn(async ({ where }: any) => state.bookingPartners.filter((bp) => bp.booking_id === where.booking_id)),
        upsert: jest.fn(async ({ where, create }: any) => {
            const bp = {
                id: `bp-${state.bookingPartners.length + 1}`,
                ...create,
                partner: Object.values(state.partners).find((p: any) => p.id === where.booking_id_partner_id.partner_id),
            };
            state.bookingPartners.push(bp);
            return bp;
        }),
    },
    payment: {
        create: jest.fn(async ({ data }: any) => {
            const p = { id: `pay-${state.payments.length + 1}`, ...data };
            state.payments.push(p);
            return p;
        }),
        findMany: jest.fn(async ({ where }: any) => state.payments.filter((p) => p.booking_id === where.booking_id)),
        aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })),
    },
    platformSettings: {
        findUnique: jest.fn(async ({ where }: any) => state.platformSettings[where.key] ? { key: where.key, value: state.platformSettings[where.key] } : null),
        findMany: jest.fn(async () => Object.entries(state.platformSettings).map(([key, value]) => ({ key, value }))),
    },
    partnerAssociation: {
        findFirst: jest.fn(async () => null),
    },
    notification: {
        create: jest.fn(async ({ data }: any) => ({ id: 'notif-1', ...data })),
    },
};

jest.mock('../../src/config/database', () => ({
    __esModule: true,
    default: mockPrisma,
}));

jest.mock('../../src/socket/socket.server', () => ({
    getIO: jest.fn(() => ({
        of: jest.fn(() => ({
            to: jest.fn(() => ({ emit: jest.fn() })),
            emit: jest.fn(),
        })),
        to: jest.fn(() => ({ emit: jest.fn() })),
    })),
}));

jest.mock('../../src/services/partner-matching.service', () => ({
    PartnerMatchingService: jest.fn().mockImplementation(() => ({
        findAvailablePartners: jest.fn().mockResolvedValue([]),
    })),
}));

jest.mock('../../src/services/fcm.service', () => ({
    fcmService: {
        notifyPartnerNewJob: jest.fn().mockResolvedValue(true),
        notifyCustomerBookingUpdate: jest.fn().mockResolvedValue(true),
        notifyCustomerBookingCreated: jest.fn().mockResolvedValue(true),
        notifyAdminsNewBooking: jest.fn().mockResolvedValue(true),
    },
}));

jest.mock('../../src/services/notification.service', () => ({
    NotificationService: jest.fn().mockImplementation(() => ({
        createNotification: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    })),
}));

import app from '../../src/app';
import { WalletService } from '../../src/services/wallet.service';
import { PaymentService } from '../../src/services/payment.service';
import { PartnerService } from '../../src/services/partner.service';

describe('Booking Flow & Wallet Flow Verification Suite', () => {
    const customerToken = generateAccessToken({ userId: 'cust-1', email: 'cust1@example.com', role: 'CUSTOMER' });
    const partnerToken = generateAccessToken({ userId: 'partner-user-1', email: 'partner1@example.com', role: 'SERVICE_PARTNER' });

    beforeEach(() => {
        resetState();
        jest.clearAllMocks();
    });

    describe('Wallet Flow Verification', () => {
        it('rejects unauthenticated requests with 401 and blocks CUSTOMER withdrawal immediately with 403', async () => {
            const unauth = await request(app).get('/api/v1/wallet');
            expect(unauth.status).toBe(401);

            const custWithdraw = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 200 });
            expect(custWithdraw.status).toBe(403);
            expect(custWithdraw.body.error.code).toBe('FORBIDDEN');
        });

        it('handles customer top-up, balance summary, and transaction history', async () => {
            const addRes = await request(app)
                .post('/api/v1/wallet/add-money')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 1500, method: 'UPI' });
            expect(addRes.status).toBe(200);
            expect(addRes.body.data.newBalance).toBe(1500);

            const balRes = await request(app)
                .get('/api/v1/wallet/balance')
                .set('Authorization', `Bearer ${customerToken}`);
            expect(balRes.status).toBe(200);
            expect(balRes.body.data.balance).toBe(1500);
            expect(balRes.body.data.availableBalance).toBe(1500);

            const txRes = await request(app)
                .get('/api/v1/wallet/transactions')
                .set('Authorization', `Bearer ${customerToken}`);
            expect(txRes.status).toBe(200);
            expect(txRes.body.data).toHaveLength(1);
            expect(txRes.body.data[0].type).toBe('WALLET_TOPUP');
        });

        it('enforces availableBalance (excluding locked_balance) on partner withdrawals and instant payouts', async () => {
            // Partner has balance=1000, locked_balance=400 -> availableBalance=600
            const tooHigh = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${partnerToken}`)
                .send({ amount: 700 });
            expect(tooHigh.status).toBe(400);
            expect(tooHigh.body.error.message).toContain('Available: ₹600');

            // Partner instant payout also enforces availableBalance (600) instead of gross balance (1000)
            const partnerService = new PartnerService();
            await expect(partnerService.requestInstantPayout('partner-user-1', 700)).rejects.toThrow(/exceeds available balance ₹600/);

            // Valid withdrawal of 500 succeeds and locks balance
            const validWithdraw = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${partnerToken}`)
                .send({ amount: 500 });
            expect(validWithdraw.status).toBe(200);
            expect(state.wallets['partner-user-1'].locked_balance).toBe(900);
        });
    });

    describe('Booking Flow & Payment/Refund Integration Verification', () => {
        it('enforces role checks cleanly on booking routes and creates, inspects, pays, distributes, and refunds bookings', async () => {
            // Partner cannot create a customer booking (returns 403 instead of hanging!)
            const partnerCreate = await request(app)
                .post('/api/v1/bookings')
                .set('Authorization', `Bearer ${partnerToken}`)
                .send({
                    items: [{ serviceId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
                    scheduledDate: '2026-12-10T10:00:00.000Z',
                    scheduledTime: '10:00',
                    serviceAddress: '123 MG Road, Bengaluru',
                    serviceLatitude: 12.9716,
                    serviceLongitude: 77.5946,
                });
            expect(partnerCreate.status).toBe(403);

            // Customer creates booking
            const createRes = await request(app)
                .post('/api/v1/bookings')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    items: [{ serviceId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
                    scheduledDate: '2026-12-10T10:00:00.000Z',
                    scheduledTime: '10:00',
                    serviceAddress: '123 MG Road, Bengaluru',
                    serviceLatitude: 12.9716,
                    serviceLongitude: 77.5946,
                    paymentMethod: 'WALLET',
                });
            expect(createRes.status).toBe(201);
            expect(Array.isArray(createRes.body.data)).toBe(true);
            const bookingId = createRes.body.data[0].id;
            expect(bookingId).toBeDefined();

            // Customer funds wallet and pays for booking
            state.wallets['cust-1'].balance = 2000;
            const walletService = new WalletService();
            await walletService.processBookingPayment('cust-1', bookingId, 1000);
            expect(state.wallets['cust-1'].balance).toBe(1000);
            state.payments.push({
                id: 'pay-completed-1',
                booking_id: bookingId,
                user_id: 'cust-1',
                amount: 1000,
                payment_status: 'COMPLETED',
            });

            // Eligible Partner via PartnerService can view booking details
            const coPartnerToken = generateAccessToken({ userId: 'co-partner-user', email: 'copartner@example.com', role: 'SERVICE_PARTNER' });
            const getBookingRes = await request(app)
                .get(`/api/v1/bookings/${bookingId}`)
                .set('Authorization', `Bearer ${coPartnerToken}`);
            expect(getBookingRes.status).toBe(200);
            expect(getBookingRes.body.data.id).toBe(bookingId);

            // Refund credits customer wallet properly (regression check for processRefund bug)
            const paymentService = new PaymentService();
            const refundRes = await paymentService.processRefund(bookingId, 500, 'Customer partial cancellation', 'admin-1');
            expect(refundRes.status).toBe('COMPLETED');
            expect(state.wallets['cust-1'].balance).toBe(1500);
            expect(state.transactions.find((t) => t.type === 'REFUND' && t.category === 'CREDIT')?.amount).toBe(500);

            // Distribute earnings on COMPLETED booking
            state.bookings[bookingId].status = 'COMPLETED';
            state.bookings[bookingId].partner_id = 'partner-1';
            await walletService.distributeEarnings(bookingId);
            // Total 1000: default 15% commission = 150, 18% GST on commission = 27 -> Admin +177, Partner +823
            expect(state.wallets['admin-1'].balance).toBe(177);
            expect(state.wallets['partner-user-1'].balance).toBe(1823);
        });
    });
});
