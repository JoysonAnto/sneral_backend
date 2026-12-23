import request from 'supertest';
import { generateAccessToken } from '../../src/utils/jwt.helper';

const state: {
    wallets: Record<string, any>;
    profiles: Record<string, any>;
    transactions: any[];
    withdrawalRequests: any[];
    bookings: Record<string, any>;
    payments: any[];
    users: Record<string, any>;
    partners: Record<string, any>;
    services: Record<string, any>;
    areas: any[];
    bookingPartners: any[];
    platformSettings: Record<string, any>;
} = {
    wallets: {},
    profiles: {},
    transactions: [],
    withdrawalRequests: [],
    bookings: {},
    payments: [],
    users: {},
    partners: {},
    services: {},
    areas: [],
    bookingPartners: [],
    platformSettings: {},
};

function resetState() {
    state.wallets = {
        'cust-1': { user_id: 'cust-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0, on_hold_balance: 0, pending_payout: 0, type: 'CUSTOMER' },
        'partner-user-1': { user_id: 'partner-user-1', balance: 1000, withdrawable_balance: 1000, promo_balance: 0, locked_balance: 400, on_hold_balance: 0, pending_payout: 400, type: 'SERVICE_PARTNER' },
        'admin-1': { user_id: 'admin-1', balance: 0, withdrawable_balance: 0, promo_balance: 0, locked_balance: 0, on_hold_balance: 0, pending_payout: 0, type: 'CUSTOMER' },
    };
    state.profiles = {};
    state.transactions = [];
    state.withdrawalRequests = [];
    state.payments = [];
    state.bookingPartners = [];
    state.users = {
        'cust-1': {
            id: 'cust-1',
            email: 'cust1@example.com',
            full_name: 'Customer One',
            phone_number: '9999999991',
            role: 'CUSTOMER',
            kyc_status: 'NOT_STARTED',
            kyc_pan_verified: false,
            kyc_aadhaar_verified: false,
            kyc_pan_last4: null,
            kyc_verified_name: null,
            kyc_reference_id: null,
            kyc_verified_at: null,
        },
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
    state.areas = [
        {
            id: 'area-1',
            district_id: 'dist-chennai-1',
            name: 'Anna Nagar',
            pincode: '600040',
            is_active: true,
            latitude: 13.085,
            longitude: 80.2101,
            district: {
                id: 'dist-chennai-1',
                name: 'Chennai',
                state: 'Tamil Nadu',
                is_active: true,
            },
        },
    ];
    state.platformSettings = {
        platform_fee_wallet: '0',
        platform_fee_cashfree: '0',
        booking_advance_percent: '30',
        platform_commission_rate: '0.2',
        gst_enabled: 'false',
        gst_rate: '0',
        wallet_promo_max_usage_percent: '20',
        wallet_customer_kyc_required: 'true',
    };
}

const mockPrisma: any = {
    $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
    user: {
        findUnique: jest.fn(async ({ where }: any) => state.users[where.id] || null),
        findFirst: jest.fn(async ({ where }: any) => {
            return (
                Object.values(state.users).find((u: any) => {
                    if (where?.role && u.role !== where.role) return false;
                    if (where?.email && u.email !== where.email) return false;
                    if (where?.OR && Array.isArray(where.OR)) {
                        const phone = String(u.phone_number || '');
                        return where.OR.some((cond: any) => {
                            if (cond.phone_number && typeof cond.phone_number === 'string') {
                                return phone === cond.phone_number;
                            }
                            if (cond.phone_number?.endsWith) {
                                return phone.endsWith(cond.phone_number.endsWith);
                            }
                            return false;
                        });
                    }
                    return true;
                }) || null
            );
        }),
        create: jest.fn(async ({ data }: any) => {
            const id = data.id || `user-${Object.keys(state.users).length + 1}`;
            const u = { id, is_deleted: false, ...data };
            state.users[id] = u;
            return { ...u };
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const u = state.users[where.id];
            if (!u) throw new Error('User not found');
            Object.assign(u, data);
            return { ...u };
        }),
        count: jest.fn(async () => Object.keys(state.users).length),
    },
    wallet: {
        findUnique: jest.fn(async ({ where }: any) => state.wallets[where.user_id] || null),
        create: jest.fn(async ({ data }: any) => {
            state.wallets[data.user_id] = { withdrawable_balance: 0, promo_balance: 0, ...data };
            return state.wallets[data.user_id];
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const w = state.wallets[where.user_id];
            if (!w) throw new Error('Wallet not found');
            if (data.balance?.increment) w.balance += data.balance.increment;
            if (data.balance?.decrement) w.balance -= data.balance.decrement;
            if (data.withdrawable_balance?.increment) w.withdrawable_balance += data.withdrawable_balance.increment;
            if (data.withdrawable_balance?.decrement) w.withdrawable_balance -= data.withdrawable_balance.decrement;
            if (data.promo_balance?.increment) w.promo_balance += data.promo_balance.increment;
            if (data.promo_balance?.decrement) w.promo_balance -= data.promo_balance.decrement;
            if (data.locked_balance?.increment) w.locked_balance += data.locked_balance.increment;
            if (data.locked_balance?.decrement) w.locked_balance -= data.locked_balance.decrement;
            if (data.pending_payout?.increment) w.pending_payout += data.pending_payout.increment;
            return { ...w };
        }),
    },
    transaction: {
        findMany: jest.fn(async ({ where, take }: any) => {
            return state.transactions
                .filter((t) => (!where?.user_id || t.user_id === where.user_id) && (!where?.type || t.type === where.type))
                .slice(0, take || 50);
        }),
        findUnique: jest.fn(async ({ where }: any) => {
            return state.transactions.find((t) => t.id === where.id) || null;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
            return state.transactions.find((t) => (!where?.booking_id || t.booking_id === where.booking_id) && (!where?.type || t.type === where.type)) || null;
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const idx = state.transactions.findIndex((t) => t.id === where.id);
            if (idx === -1) throw new Error('Transaction not found');
            state.transactions[idx] = { ...state.transactions[idx], ...data };
            return state.transactions[idx];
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
        update: jest.fn(async ({ where, data }: any) => {
            const idx = state.withdrawalRequests.findIndex((wr) => wr.id === where.id);
            if (idx === -1) throw new Error('WithdrawalRequest not found');
            state.withdrawalRequests[idx] = { ...state.withdrawalRequests[idx], ...data };
            return state.withdrawalRequests[idx];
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
            const seq = String(Object.keys(state.bookings).length + 1).padStart(12, '0');
            const id = `22222222-2222-4222-8222-${seq}`;
            const items = (data.items?.create || []).map((item: any, idx: number) => ({
                id: `bi-${idx + 1}`,
                ...item,
                service: state.services[item.service_id],
            }));
            const b = {
                id,
                partner_id: null,
                created_at: new Date(),
                updated_at: new Date(),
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
        findMany: jest.fn(async ({ where }: any = {}) => {
            const matches = (b: any, clause: any): boolean => {
                if (!clause || typeof clause !== 'object') return true;
                if (clause.AND && !clause.AND.every((c: any) => matches(b, c))) return false;
                if (clause.OR && !clause.OR.some((c: any) => matches(b, c))) return false;
                if (clause.customer_id && b.customer_id !== clause.customer_id) return false;
                if (clause.partner_id !== undefined && b.partner_id !== clause.partner_id) return false;
                if (clause.status) {
                    if (typeof clause.status === 'string' && b.status !== clause.status) return false;
                    if (clause.status?.not && b.status === clause.status.not) return false;
                    if (Array.isArray(clause.status?.in) && !clause.status.in.includes(b.status)) return false;
                }
                if (clause.payment_status) {
                    if (typeof clause.payment_status === 'string' && b.payment_status !== clause.payment_status) return false;
                    if (clause.payment_status?.not && b.payment_status === clause.payment_status.not) return false;
                }
                if (clause.items?.some?.service?.category_id) {
                    const catFilter = clause.items.some.service.category_id;
                    const matchesCat = (it: any) => {
                        const cId = it.service?.category_id;
                        if (catFilter && typeof catFilter === 'object' && Array.isArray(catFilter.in)) {
                            return catFilter.in.includes(cId);
                        }
                        return cId === catFilter;
                    };
                    if (!b.items?.some(matchesCat)) return false;
                }
                return true;
            };
            return Object.values(state.bookings)
                .filter((b: any) => matches(b, where))
                .map((b: any) => ({
                    ...b,
                    customer: state.users[b.customer_id],
                    partner: b.partner_id ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) : null,
                    payments: state.payments.filter((p) => p.booking_id === b.id),
                    assigned_partners: state.bookingPartners.filter((bp) => bp.booking_id === b.id),
                }));
        }),
        findUnique: jest.fn(async ({ where }: any) => {
            const b = state.bookings[where.id];
            if (!b) return null;
            return {
                ...b,
                customer: state.users[b.customer_id],
                partner: b.partner_id ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) : null,
                payments: state.payments.filter((p) => p.booking_id === b.id),
                assigned_partners: state.bookingPartners.filter((bp) => bp.booking_id === b.id),
            };
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const b = state.bookings[where.id];
            if (!b) throw new Error('Booking not found');
            for (const [k, v] of Object.entries(data || {})) {
                if (k === 'status_history' || k === 'items' || v === undefined) continue;
                if (typeof v === 'object' && v !== null && 'increment' in (v as any)) {
                    b[k] = (b[k] || 0) + (v as any).increment;
                } else {
                    b[k] = v;
                }
            }
            return {
                ...b,
                customer: state.users[b.customer_id],
                partner: b.partner_id ? Object.values(state.partners).find((p: any) => p.id === b.partner_id) : null,
            };
        }),
        count: jest.fn(async () => Object.keys(state.bookings).length),
        aggregate: jest.fn(async () => ({ _sum: { total_amount: 0 } })),
        updateMany: jest.fn(async ({ where, data }: any) => {
            let count = 0;
            const b = state.bookings[where?.id];
            if (b && (!where?.status || b.status === where.status)) {
                Object.assign(b, data);
                count = 1;
            }
            return { count };
        }),
    },
    area: {
        findFirst: jest.fn(async ({ where }: any) => {
            const targetPin = typeof where?.pincode === 'string' ? where.pincode : where?.pincode?.equals;
            return (
                state.areas.find(
                    (a) =>
                        (!targetPin || a.pincode === targetPin) &&
                        (where?.is_active === undefined || a.is_active === where.is_active)
                ) || null
            );
        }),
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
        findFirst: jest.fn(async ({ where }: any) => {
            const found = state.payments.find(
                (p) =>
                    (!where?.id || p.id === where.id) &&
                    (!where?.booking_id || p.booking_id === where.booking_id) &&
                    (!where?.cashfree_order_id || p.cashfree_order_id === where.cashfree_order_id)
            );
            if (!found) return null;
            return {
                ...found,
                booking: state.bookings[found.booking_id] || null,
            };
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const idx = state.payments.findIndex((p) => p.id === where.id);
            if (idx === -1) throw new Error('Payment not found');
            state.payments[idx] = { ...state.payments[idx], ...data };
            return state.payments[idx];
        }),
        aggregate: jest.fn(async () => ({ _sum: { amount: 0 } })),
    },
    platformSettings: {
        findUnique: jest.fn(async ({ where }: any) => state.platformSettings[where.key] ? { key: where.key, value: state.platformSettings[where.key] } : null),
        findMany: jest.fn(async () => Object.entries(state.platformSettings).map(([key, value]) => ({ key, value }))),
        upsert: jest.fn(async ({ where, update, create }: any) => {
            const val = String(update?.value ?? create?.value ?? '');
            state.platformSettings[where.key] = val;
            return { key: where.key, value: val };
        }),
    },
    partnerAssociation: {
        findFirst: jest.fn(async () => null),
    },
    profile: {
        findUnique: jest.fn(async ({ where }: any) => state.profiles[where.user_id] || null),
        create: jest.fn(async ({ data }: any) => {
            const p = { id: `prof-${Object.keys(state.profiles).length + 1}`, address: null, ...data };
            state.profiles[data.user_id] = p;
            return p;
        }),
        update: jest.fn(async ({ where, data }: any) => {
            const existing = state.profiles[where.user_id];
            if (!existing) throw new Error('Profile not found');
            Object.assign(existing, data);
            return existing;
        }),
    },
    notification: {
        create: jest.fn(async ({ data }: any) => ({ id: 'notif-1', ...data })),
    },
    couponRedemption: {
        findFirst: jest.fn(async () => null),
    },
};

jest.mock('../../src/config/database', () => ({
    __esModule: true,
    default: mockPrisma,
}));

jest.mock('../../src/config/redis', () => ({
    __esModule: true,
    default: {
        get: jest.fn(),
        set: jest.fn(),
        del: jest.fn(),
        ping: jest.fn().mockResolvedValue('PONG'),
        quit: jest.fn().mockResolvedValue('OK'),
    },
    setRedisValue: jest.fn().mockResolvedValue(true),
    getRedisValue: jest.fn().mockResolvedValue(null),
    deleteRedisValue: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/services/email.service', () => ({
    EmailService: jest.fn().mockImplementation(() => ({
        sendLoginOTPEmail: jest.fn().mockResolvedValue(true),
        sendVerificationEmail: jest.fn().mockResolvedValue(true),
        sendPasswordResetEmail: jest.fn().mockResolvedValue(true),
    })),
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

jest.mock('../../src/services/cashfree.service', () => ({
    CashfreeService: jest.fn().mockImplementation(() => ({
        verifyPAN: jest.fn().mockResolvedValue({ success: true, verified: true, data: { registered_name: 'Customer One', valid: true } }),
        aadhaarGenerateOTP: jest.fn().mockResolvedValue({ success: true, ref_id: 'aadhaar-ref-1' }),
        aadhaarVerifyOTP: jest.fn().mockResolvedValue({ success: true, verified: true, data: { name: 'Customer One', status: 'VALID' } }),
        createOrder: jest.fn().mockResolvedValue({ success: true, data: { payment_session_id: 'cf_session_123' } }),
        getOrderStatus: jest.fn().mockResolvedValue({ success: true, status: 'PAID', data: { order_status: 'PAID' } }),
    })),
}));

import app from '../../src/app';
import { WalletService } from '../../src/services/wallet.service';
import { PaymentService } from '../../src/services/payment.service';
import { PartnerService } from '../../src/services/partner.service';

describe('Booking Flow & Wallet Flow Verification Suite', () => {
    const customerToken = generateAccessToken({ userId: 'cust-1', email: 'cust1@example.com', role: 'CUSTOMER' });
    const partnerToken = generateAccessToken({ userId: 'partner-user-1', email: 'partner1@example.com', role: 'SERVICE_PARTNER' });
    const adminToken = generateAccessToken({ userId: 'admin-1', email: 'admin@example.com', role: 'SUPER_ADMIN' });

    beforeEach(() => {
        resetState();
        jest.clearAllMocks();
    });

    describe('Wallet Flow Verification', () => {
        it('rejects unauthenticated requests with 401 and blocks unverified CUSTOMER top-up/withdrawal with 403 until RBI KYC passes', async () => {
            const unauth = await request(app).get('/api/v1/wallet');
            expect(unauth.status).toBe(401);

            const custTopupBlocked = await request(app)
                .post('/api/v1/wallet/topup/initiate')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 500 });
            expect(custTopupBlocked.status).toBe(403);
            expect(custTopupBlocked.body.error.code).toBe('FORBIDDEN');

            const custWithdrawBlocked = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 200, upiId: 'cust@upi' });
            expect(custWithdrawBlocked.status).toBe(403);
            expect(custWithdrawBlocked.body.error.code).toBe('FORBIDDEN');
        });

        it('disables unverified /add-money, runs RBI KYC (PAN + Aadhaar), Cashfree top-up, and zero-min-balance customer withdrawal while keeping promo non-withdrawable', async () => {
            // Direct /add-money simulation is permanently disabled
            const legacyAdd = await request(app)
                .post('/api/v1/wallet/add-money')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 1500, method: 'UPI' });
            expect(legacyAdd.status).toBe(400);

            // Seed promo_balance (e.g. referral/coupon reward)
            state.wallets['cust-1'].promo_balance = 500;
            state.wallets['cust-1'].balance = 500;

            // Complete Customer RBI KYC: Step 1 PAN, Step 2 Aadhaar OTP
            const panRes = await request(app)
                .post('/api/v1/wallet/kyc/verify-pan')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ pan: 'ABCDE1234F', name: 'Customer One' });
            expect(panRes.status).toBe(200);
            expect(panRes.body.data.panVerified).toBe(true);

            const otpGenRes = await request(app)
                .post('/api/v1/wallet/kyc/aadhaar/generate-otp')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ aadhaarNumber: '123456789012' });
            expect(otpGenRes.status).toBe(200);
            expect(otpGenRes.body.data.refId).toBe('aadhaar-ref-1');

            const otpVerifyRes = await request(app)
                .post('/api/v1/wallet/kyc/aadhaar/verify-otp')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ otp: '123456', refId: 'aadhaar-ref-1' });
            expect(otpVerifyRes.status).toBe(200);
            expect(otpVerifyRes.body.data.kycStatus).toBe('APPROVED');

            // Initiate & verify Cashfree top-up of ₹1500
            const initRes = await request(app)
                .post('/api/v1/wallet/topup/initiate')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 1500 });
            expect(initRes.status).toBe(200);
            expect(initRes.body.data.paymentSessionId).toBe('cf_session_123');
            const orderId = initRes.body.data.orderId;

            const verifyRes = await request(app)
                .post('/api/v1/wallet/topup/verify')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ orderId });
            expect(verifyRes.status).toBe(200);
            expect(verifyRes.body.data.newBalance).toBe(2000);
            expect(verifyRes.body.data.withdrawableBalance).toBe(1500);

            // Check segregated balance summary
            const balRes = await request(app)
                .get('/api/v1/wallet/balance')
                .set('Authorization', `Bearer ${customerToken}`);
            expect(balRes.status).toBe(200);
            expect(balRes.body.data.balance).toBe(2000);
            expect(balRes.body.data.withdrawableBalance).toBe(1500);
            expect(balRes.body.data.promoBalance).toBe(500);

            // Attempting to withdraw into promo_balance (1600 > 1500 withdrawable) fails
            const overWithdraw = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 1600, upiId: 'cust@upi' });
            expect(overWithdraw.status).toBe(400);
            expect(overWithdraw.body.error.message).toContain('promo/referral credits can only be used on bookings');

            // Customer withdraws 100% of withdrawable balance (₹1500 -> ₹0 remaining withdrawable, zero min balance)
            const fullWithdraw = await request(app)
                .post('/api/v1/wallet/withdraw')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ amount: 1500, upiId: 'cust@upi' });
            expect(fullWithdraw.status).toBe(200);
            expect(state.withdrawalRequests).toHaveLength(1);
            expect(state.withdrawalRequests[0].status).toBe('PENDING');
            expect(state.withdrawalRequests[0].amount).toBe(1500);
        });

        it('allows unverified customer to spend promo_balance up to admin-configurable % cap on bookings and updates cap via admin settings', async () => {
            state.wallets['cust-1'].promo_balance = 500;
            state.wallets['cust-1'].balance = 500;

            // Default cap is 20% of ₹1000 service = ₹200 max promo discount
            const bookRes = await request(app)
                .post('/api/v1/bookings')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    items: [{ serviceId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
                    scheduledDate: '2026-12-10T10:00:00.000Z',
                    scheduledTime: '10:00',
                    serviceAddress: '123 MG Road, Bengaluru',
                    serviceLatitude: 12.9716,
                    serviceLongitude: 77.5946,
                    paymentMethod: 'UPI',
                    useWalletPromo: true,
                });
            expect(bookRes.status).toBe(201);
            expect(state.wallets['cust-1'].promo_balance).toBe(300);
            expect(bookRes.body.data[0].wallet_promo_discount).toBe(200);

            // Admin updates max promo usage % to 35%
            const adminRes = await request(app)
                .put('/api/v1/admin/settings')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({ wallet_promo_max_usage_percent: '35' });
            expect(adminRes.status).toBe(200);
            expect(state.platformSettings.wallet_promo_max_usage_percent).toBe('35');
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
            state.wallets['cust-1'].withdrawable_balance = 2000;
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
            // Total 1000: default 15% commission = 150, tax/GST disabled (0%) -> Admin +150, Partner +850
            expect(state.wallets['admin-1'].balance).toBe(150);
            expect(state.wallets['partner-user-1'].balance).toBe(1850);
        });
    });

    describe('Saved Address Edit & Legacy Normalization Verification', () => {
        it('assigns deterministic persistent IDs to legacy plain-string addresses and supports both PATCH and PUT updates without 404', async () => {
            // Seed legacy plain-string profile address
            state.profiles['cust-1'] = {
                id: 'prof-cust-1',
                user_id: 'cust-1',
                address: 'Flat 202, Old Legacy Street, Chennai',
            };

            const listRes = await request(app)
                .get('/api/v1/addresses')
                .set('Authorization', `Bearer ${customerToken}`);
            expect(listRes.status).toBe(200);
            expect(listRes.body.data).toHaveLength(1);
            const legacyId = listRes.body.data[0].id;
            expect(typeof legacyId).toBe('string');
            expect(legacyId.length).toBeGreaterThan(10);

            // Editing via PATCH must succeed (200) and keep ID immutable even if body passes a fake id
            const patchRes = await request(app)
                .patch(`/api/v1/addresses/${legacyId}`)
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    id: 'tampered-id',
                    address_line1: 'Flat 202, Updated Street',
                    city: 'Chennai',
                    postal_code: '600040',
                });
            expect(patchRes.status).toBe(200);
            expect(patchRes.body.data.id).toBe(legacyId);
            expect(patchRes.body.data.address_line1).toBe('Flat 202, Updated Street');

            // Editing via PUT must also succeed (200)
            const putRes = await request(app)
                .put(`/api/v1/addresses/${legacyId}`)
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ landmark: 'Near Metro Station' });
            expect(putRes.status).toBe(200);
            expect(putRes.body.data.landmark).toBe('Near Metro Station');

            // Unknown ID returns 404
            const notFoundRes = await request(app)
                .patch('/api/v1/addresses/non-existent-id')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ city: 'Bengaluru' });
            expect(notFoundRes.status).toBe(404);
        });
    });

    describe('Partner Mobile + OTP Login Role Guard Verification', () => {
        it('rejects unregistered mobile numbers when logging in as SERVICE_PARTNER without creating a CUSTOMER user', async () => {
            const beforeUserCount = Object.keys(state.users).length;
            const res = await request(app)
                .post('/api/v1/auth/login')
                .send({
                    phoneNumber: '+919876500001',
                    identifier: '+919876500001',
                    role: 'SERVICE_PARTNER',
                });

            expect(res.status).toBe(401);
            expect(Object.keys(state.users).length).toBe(beforeUserCount);
        });

        it('rejects CUSTOMER mobile numbers when attempting SERVICE_PARTNER OTP login', async () => {
            const res = await request(app)
                .post('/api/v1/auth/login')
                .send({
                    phoneNumber: '+919999999991',
                    identifier: '+919999999991',
                    role: 'SERVICE_PARTNER',
                });

            expect(res.status).toBe(401);
        });

        it('issues OTP for registered SERVICE_PARTNER mobile number and returns partner tokens on verify-otp', async () => {
            const otpReqRes = await request(app)
                .post('/api/v1/auth/login')
                .send({
                    phoneNumber: '+919999999992',
                    identifier: '+919999999992',
                    role: 'SERVICE_PARTNER',
                });

            expect(otpReqRes.status).toBe(200);
            const issuedOtp = otpReqRes.body.data.otp;
            expect(issuedOtp).toMatch(/^\d{6}$/);

            const verifyRes = await request(app)
                .post('/api/v1/auth/verify-otp')
                .send({
                    phoneNumber: '+919999999992',
                    identifier: '+919999999992',
                    otp: issuedOtp,
                });

            expect(verifyRes.status).toBe(200);
            expect(verifyRes.body.data.accessToken).toBeDefined();
            expect(verifyRes.body.data.user.role).toBe('SERVICE_PARTNER');
        });
    });

    describe('Family Location Pincode Check & Deferred Advance Part-Payment Booking Flow', () => {
        it('normalizes pincode whitespace and returns district_id in check-pincode response', async () => {
            const res = await request(app).get('/api/v1/public/locations/check-pincode/600%20040');
            expect(res.status).toBe(200);
            expect(res.body.is_serviceable).toBe(true);
            expect(res.body.pincode).toBe('600040');
            expect(res.body.area.district_id).toBe('dist-chennai-1');
        });

        it('defers partner search on deferred-advance bookings, hides unpaid bookings from partners, and activates partner search after Cashfree or Wallet advance payment', async () => {
            const { PartnerMatchingService: ActualPartnerMatchingService } = jest.requireActual('../../src/services/partner-matching.service');
            const actualMatcher = new ActualPartnerMatchingService();
            state.partners['partner-user-1'].kyc_status = 'APPROVED';

            // 1. Create booking for family member with deferred partner search
            const createRes = await request(app)
                .post('/api/v1/bookings')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    items: [{ serviceId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
                    scheduledDate: '2026-12-10T10:00:00.000Z',
                    scheduledTime: '10:00',
                    serviceAddress: '12 Anna Nagar East, Chennai',
                    serviceLatitude: 13.085,
                    serviceLongitude: 80.2101,
                    contactName: 'Ramesh Parent',
                    contactPhone: '+919876543210',
                    deferPartnerSearch: true,
                    paymentMethod: 'UPI',
                });

            expect(createRes.status).toBe(201);
            const createdBooking = createRes.body.data[0];
            expect(createdBooking.status).toBe('PENDING');
            expect(createdBooking.payment_status).toBe('PENDING');
            expect(createdBooking.advance_amount).toBe(300);
            expect(createdBooking.remaining_amount).toBe(700);
            expect(createdBooking.contact_name).toBe('Ramesh Parent');
            expect(createdBooking.contact_phone).toBe('+919876543210');

            // 2. Partner discovery and matching must hide unpaid PENDING booking
            const partnerFeedBefore = await request(app)
                .get('/api/v1/bookings?status=SEARCHING_PARTNER')
                .set('Authorization', `Bearer ${partnerToken}`);
            expect(partnerFeedBefore.status).toBe(200);
            expect(partnerFeedBefore.body.data).toHaveLength(0);
            expect(await actualMatcher.isBookingAvailable(createdBooking.id)).toBe(false);

            // 3. Initiate & verify Cashfree 30% advance payment
            const payInitRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    bookingId: createdBooking.id,
                    amount: 300,
                    method: 'CASHFREE',
                    type: 'ADVANCE',
                });
            expect(payInitRes.status).toBe(201);
            expect(payInitRes.body.data.paymentSessionId).toBe('cf_session_123');

            const verifyCfRes = await request(app)
                .post('/api/v1/payments/verify-cashfree')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({ orderId: payInitRes.body.data.orderId });
            expect(verifyCfRes.status).toBe(200);

            expect(state.bookings[createdBooking.id].status).toBe('SEARCHING_PARTNER');
            expect(state.bookings[createdBooking.id].payment_status).toBe('PARTIAL');
            expect(await actualMatcher.isBookingAvailable(createdBooking.id)).toBe(true);

            const partnerFeedAfter = await request(app)
                .get('/api/v1/bookings?status=SEARCHING_PARTNER')
                .set('Authorization', `Bearer ${partnerToken}`);
            expect(partnerFeedAfter.status).toBe(200);
            expect(partnerFeedAfter.body.data.some((b: any) => b.id === createdBooking.id)).toBe(true);

            // 4. Verify Wallet advance payment flow immediately transitions to SEARCHING_PARTNER
            state.wallets['cust-1'].balance = 1000;
            state.wallets['cust-1'].withdrawable_balance = 1000;
            const walletBookingRes = await request(app)
                .post('/api/v1/bookings')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    items: [{ serviceId: '11111111-1111-4111-8111-111111111111', quantity: 1 }],
                    scheduledDate: '2026-12-10T11:00:00.000Z',
                    scheduledTime: '11:00',
                    serviceAddress: '12 Anna Nagar East, Chennai',
                    serviceLatitude: 13.085,
                    serviceLongitude: 80.2101,
                    contactName: 'Sita Mother',
                    contactPhone: '+919876543211',
                    deferPartnerSearch: true,
                    paymentMethod: 'WALLET',
                });
            expect(walletBookingRes.status).toBe(201);
            const walletBookingId = walletBookingRes.body.data[0].id;

            const walletPayRes = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${customerToken}`)
                .send({
                    bookingId: walletBookingId,
                    amount: 300,
                    method: 'WALLET',
                    type: 'ADVANCE',
                });
            expect(walletPayRes.status).toBe(201);
            expect(state.bookings[walletBookingId].status).toBe('SEARCHING_PARTNER');
            expect(state.bookings[walletBookingId].payment_status).toBe('PARTIAL');
            expect(state.wallets['cust-1'].balance).toBe(700);
        });
    });
});
