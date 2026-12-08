const mockState: any = {
    booking: null,
    payments: [],
    createdPayments: [],
    createdTransactions: [],
    invoices: [],
    partnerUpdates: [],
    statusHistory: [],
};

jest.mock('../../src/config/database', () => {
    const mockPrisma = {
        booking: {
            findUnique: jest.fn(async ({ where }: any) => {
                if (mockState.booking && mockState.booking.id === where.id) {
                    return { ...mockState.booking };
                }
                return null;
            }),
            update: jest.fn(async ({ where, data }: any) => {
                if (!mockState.booking || mockState.booking.id !== where.id) {
                    throw new Error('Booking not found');
                }
                const { status_history, ...fields } = data;
                if (status_history?.create) {
                    mockState.statusHistory.push(status_history.create);
                }
                mockState.booking = {
                    ...mockState.booking,
                    ...fields,
                };
                return { ...mockState.booking };
            }),
        },
        payment: {
            findMany: jest.fn(async () => mockState.payments),
            create: jest.fn(async ({ data }: any) => {
                mockState.createdPayments.push(data);
                mockState.payments.push(data);
                return { id: `pay-${mockState.payments.length}`, ...data };
            }),
        },
        transaction: {
            create: jest.fn(async ({ data }: any) => {
                mockState.createdTransactions.push(data);
                return { id: `txn-${mockState.createdTransactions.length}`, ...data };
            }),
        },
        invoice: {
            create: jest.fn(async ({ data }: any) => {
                mockState.invoices.push(data);
                return { id: `inv-${mockState.invoices.length}`, ...data };
            }),
        },
        servicePartner: {
            update: jest.fn(async ({ where, data }: any) => {
                mockState.partnerUpdates.push({ where, data });
                return { id: where.id };
            }),
        },
        bookingStatusHistory: {
            create: jest.fn(async ({ data }: any) => {
                mockState.statusHistory.push(data);
                return data;
            }),
        },
    };
    return {
        __esModule: true,
        default: mockPrisma,
    };
});

jest.mock('../../src/socket/socket.server', () => ({
    getIO: () => ({
        of: () => ({
            to: () => ({ emit: jest.fn() }),
            emit: jest.fn(),
        }),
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

jest.mock('../../src/services/wallet.service', () => ({
    WalletService: jest.fn().mockImplementation(() => ({
        distributeEarnings: jest.fn(async () => undefined),
    })),
}));

jest.mock('../../src/services/partner-reward.service', () => ({
    partnerRewardService: { evaluateMilestones: jest.fn(async () => undefined) },
}));

jest.mock('../../src/services/referral.service', () => ({
    referralService: {
        checkAndRewardPartnerCompletion: jest.fn(async () => undefined),
        checkAndRewardCustomerBooking: jest.fn(async () => undefined),
    },
}));

import { BookingService } from '../../src/services/booking.service';

describe('Completion OTP & Remaining Balance Payment Flow', () => {
    let bookingService: BookingService;

    beforeEach(() => {
        bookingService = new BookingService();
        jest.spyOn(bookingService as any, 'sendBookingNotifications').mockImplementation(() => undefined);
        mockState.booking = {
            id: 'bk-1',
            booking_number: 'BK1001',
            customer_id: 'cust-1',
            partner_id: 'partner-1',
            status: 'IN_PROGRESS',
            payment_method: 'UPI',
            payment_status: 'PARTIAL',
            total_amount: 1000,
            advance_amount: 300,
            remaining_amount: 700,
            estimated_duration: 60,
            started_at: new Date(),
            updated_at: new Date(),
            start_otp: '1111',
            completion_otp: null,
            before_service_images: ['https://example.com/before.jpg'],
            after_service_images: ['https://example.com/after.jpg'],
            customer: { id: 'cust-1', email: 'cust@example.com', full_name: 'Customer' },
            partner: { id: 'partner-1', user_id: 'partner-user-1', user: { full_name: 'Partner' } },
            items: [{ service: { base_price: 1000 } }],
        };
        mockState.payments = [
            { payment_status: 'COMPLETED', amount: 300, gateway_response: { base_amount: 300 } },
        ];
        mockState.createdPayments = [];
        mockState.createdTransactions = [];
        mockState.invoices = [];
        mockState.partnerUpdates = [];
        mockState.statusHistory = [];
    });

    it('idempotently preserves existing completion OTP unless regenerate=true and tolerates email errors', async () => {
        (bookingService as any).emailService = {
            sendCompletionOTPEmail: jest.fn().mockRejectedValue(
                new Error('SMTP temporarily unavailable')
            ),
        };

        const firstOtp = await bookingService.generateCompletionOTP('bk-1');
        expect(firstOtp).toMatch(/^\d{4}$/);

        const secondOtp = await bookingService.generateCompletionOTP('bk-1');
        expect(secondOtp).toBe(firstOtp);

        const regeneratedOtp = await bookingService.generateCompletionOTP('bk-1', true);
        expect(regeneratedOtp).toMatch(/^\d{4}$/);
        expect(mockState.booking.completion_otp).toBe(regeneratedOtp);
    });

    it('rejects verifyCompletionOTP when non-cash remaining balance is unpaid (including WALLET)', async () => {
        mockState.booking.completion_otp = '4321';
        mockState.booking.payment_method = 'WALLET';
        mockState.booking.payment_status = 'PARTIAL';

        await expect(
            bookingService.verifyCompletionOTP('bk-1', 'partner-1', '4321', 'Done')
        ).rejects.toThrow('Online payment is pending');
    });

    it('allows verifyCompletionOTP when completed payments settle total_amount within 0.50 rounding tolerance and clears OTPs', async () => {
        mockState.booking.completion_otp = '4321';
        mockState.booking.payment_method = 'UPI';
        mockState.booking.payment_status = 'PARTIAL';
        mockState.payments.push({
            payment_status: 'COMPLETED',
            amount: 699.6,
            gateway_response: { base_amount: 699.6 },
        });

        await bookingService.verifyCompletionOTP('bk-1', 'partner-1', '4321', 'Completed cleanly');

        expect(mockState.booking.status).toBe('COMPLETED');
        expect(mockState.booking.payment_status).toBe('COMPLETED');
        expect(mockState.booking.remaining_amount).toBe(0);
        expect(mockState.booking.completion_otp).toBeNull();
        expect(mockState.booking.start_otp).toBeNull();
        expect(mockState.invoices).toHaveLength(1);
    });

    it('completes cleanly when customer paid remaining balance online and status is COMPLETED', async () => {
        mockState.booking.completion_otp = '9876';
        mockState.booking.payment_method = 'UPI';
        mockState.booking.payment_status = 'COMPLETED';
        mockState.booking.remaining_amount = 0;
        mockState.payments.push({
            payment_status: 'COMPLETED',
            amount: 700,
            gateway_response: { base_amount: 700 },
        });

        await bookingService.verifyCompletionOTP('bk-1', 'partner-1', '9876', 'All good');

        expect(mockState.booking.status).toBe('COMPLETED');
        expect(mockState.booking.remaining_amount).toBe(0);
        expect(mockState.booking.completion_otp).toBeNull();
        expect(mockState.createdPayments).toHaveLength(0);
    });
});
