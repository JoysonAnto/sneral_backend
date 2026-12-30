import prisma from '../../src/config/database';
import { calculateEarningsSplit, buildNormalizedBookingFinancials, DEFAULT_EARNINGS_CONFIG } from '../../src/utils/financials';
import { UserService } from '../../src/services/user.service';

describe('Payout Deduction Transparency (₹1883 -> ₹1600.55 / ₹1280.44) & Admin Users Bookings Count', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    it('computes ₹1600.55 (85%) with 15% commission and TDS OFF, with transparent deductions array', () => {
        const result = buildNormalizedBookingFinancials(
            {
                total_amount: 1883,
                estimated_duration: 60,
                status: 'PARTNER_ACCEPTED',
            },
            { ...DEFAULT_EARNINGS_CONFIG, commissionRate: 0.15, partnerShareRate: 0.85, tdsEnabled: false, tdsRate: 0 }
        );

        expect(result.partnerNetEarning).toBe(1600.55);
        expect(result.platformCommissionAmount).toBe(282.45);
        expect(result.tdsAmount).toBe(0);
        expect(result.deductions).toEqual([
            { label: 'Platform Commission (15%)', rate: 0.15, amount: 282.45 },
        ]);
    });

    it('reproduces exact ₹1280.44 payout when 20% TDS is enabled after 15% commission and surfaces both deductions explicitly', () => {
        const split = calculateEarningsSplit({
            totalAmount: 1883,
            config: {
                ...DEFAULT_EARNINGS_CONFIG,
                commissionRate: 0.15,
                partnerShareRate: 0.85,
                tdsEnabled: true,
                tdsRate: 0.2,
                tdsThreshold: 0,
            },
        });

        expect(split.platformCommission).toBe(282.45);
        expect(split.servicePartnerGross).toBe(1600.55);
        expect(split.tdsAmount).toBe(320.11);
        expect(split.partnerNetEarning).toBe(1280.44);

        const normalized = buildNormalizedBookingFinancials(
            { total_amount: 1883, estimated_duration: 60, status: 'PARTNER_ACCEPTED' },
            {
                ...DEFAULT_EARNINGS_CONFIG,
                commissionRate: 0.15,
                partnerShareRate: 0.85,
                tdsEnabled: true,
                tdsRate: 0.2,
                tdsThreshold: 0,
            }
        );

        expect(normalized.partnerNetEarning).toBe(1280.44);
        expect(normalized.deductions).toEqual([
            { label: 'Platform Commission (15%)', rate: 0.15, amount: 282.45 },
            { label: 'TDS Deduction (20%)', rate: 0.2, amount: 320.11 },
        ]);
    });

    it('returns both bookingsCount and _count.bookings in UserService.getAllUsers', async () => {
        jest.spyOn(prisma.user, 'findMany').mockResolvedValue([
            {
                id: 'u-vikram',
                email: 'vikram@test.com',
                full_name: 'Vikram Singh',
                phone_number: '9999999999',
                role: 'CUSTOMER',
                role_id: null,
                is_active: true,
                email_verified: true,
                created_at: new Date(),
                custom_role: null,
                _count: { bookings: 52 },
            },
        ] as any);
        jest.spyOn(prisma.user, 'count').mockResolvedValue(1);

        const svc = new UserService();
        const res = await svc.getAllUsers({ type: 'customers', page: 1, limit: 10 });

        expect(res.users[0].bookingsCount).toBe(52);
        expect((res.users[0] as any)._count.bookings).toBe(52);
    });
});
