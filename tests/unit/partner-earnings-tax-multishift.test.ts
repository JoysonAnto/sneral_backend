import prisma from '../../src/config/database';
import { PlatformSettingsService } from '../../src/services/platform-settings.service';
import { ServiceService } from '../../src/services/service.service';
import { BookingService } from '../../src/services/booking.service';
import { WalletService } from '../../src/services/wallet.service';
import {
    buildNormalizedBookingFinancials,
    calculateEarningsSplit,
    DEFAULT_EARNINGS_CONFIG,
} from '../../src/utils/financials';

describe('Partner Earnings Pamphlet, Multi-Shift 85%/15% Split, Tax/TDS & 100% Online Settlement', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    describe('1. Financial Split & Default Zero-Tax Rules', () => {
        it('calculates exact 85% partner share (₹2,210) on 2 shifts × 8h (₹2,600) with default OFF tax/TDS', () => {
            const split = calculateEarningsSplit({
                totalAmount: 2600,
                materialCost: 0,
                customerGstAmount: 0,
                config: DEFAULT_EARNINGS_CONFIG,
            });

            expect(split.customerPaid).toBe(2600);
            expect(split.customerGstAmount).toBe(0);
            expect(split.platformCommissionRate).toBe(0.15);
            expect(split.platformCommission).toBe(390);
            expect(split.gstOnCommission).toBe(0);
            expect(split.tdsAmount).toBe(0);
            expect(split.partnerShareRate).toBe(0.85);
            expect(split.partnerNetEarning).toBe(2210);
        });

        it('eliminates ₹249/₹50/₹299 fallbacks on ₹424 Nursing booking normalization', () => {
            const financials = buildNormalizedBookingFinancials(
                {
                    total_amount: 424,
                    advance_amount: 127.2,
                    remaining_amount: 296.8,
                    estimated_duration: 60,
                    actual_duration: 58,
                    extra_hours: 0,
                    extra_hours_amount: 0,
                    material_cost: 0,
                    overtime_charge: 0,
                    customer_gst_amount: 0,
                    status: 'COMPLETED',
                },
                DEFAULT_EARNINGS_CONFIG
            );

            expect(financials.basePrice).toBe(424);
            expect(financials.tax).toBe(0);
            expect(financials.taxAmount).toBe(0);
            expect(financials.totalAmount).toBe(424);
            expect(financials.platformCommissionAmount).toBe(63.6);
            expect(financials.partnerNetEarning).toBe(360.4);
            expect(financials.actualDurationMinutes).toBe(58);
            expect(financials.actualHoursFormatted).toBe('58 mins');
        });

        it('handles Admin-enabled Customer GST, Commission GST (PLATFORM vs PARTNER), and Partner TDS cleanly', () => {
            const config = {
                ...DEFAULT_EARNINGS_CONFIG,
                customerGstEnabled: true,
                customerGstRate: 0.18,
                gstEnabled: true,
                gstRate: 0.18,
                gstBorneBy: 'PLATFORM' as const,
                tdsEnabled: true,
                tdsRate: 0.01,
                tdsThreshold: 0,
            };

            // Subtotal ₹1,000 + 18% Customer GST ₹180 = ₹1,180 customer payment
            const split = calculateEarningsSplit({
                totalAmount: 1180,
                customerGstAmount: 180,
                config,
            });

            expect(split.preTaxOrderValue).toBe(1000);
            expect(split.platformCommission).toBe(150);
            expect(split.gstOnCommission).toBe(27);
            // Snearal absorbs commission GST from 15% when gstBorneBy === 'PLATFORM'
            expect(split.partnerPool).toBe(850);
            // 1% TDS on ₹850 = ₹8.50 -> ₹841.50 net
            expect(split.tdsAmount).toBe(8.5);
            expect(split.partnerNetEarning).toBe(841.5);
        });
    });

    describe('2. PlatformSettings Default Migration & GetConfig', () => {
        it('returns OFF (0%) GST and TDS when no human admin enabled them', async () => {
            jest.spyOn(prisma.platformSettings, 'findMany').mockResolvedValue([]);
            const settingsService = new PlatformSettingsService();
            const cfg = await settingsService.getEarningsConfig();

            expect(cfg.commissionRate).toBe(0.15);
            expect(cfg.partnerShareRate).toBe(0.85);
            expect(cfg.gstEnabled).toBe(false);
            expect(cfg.gstRate).toBe(0);
            expect(cfg.customerGstEnabled).toBe(false);
            expect(cfg.tdsEnabled).toBe(false);
            expect(cfg.bookingAdvancePercent).toBe(30);
        });

        it('migrates system-seeded legacy gst_enabled=true to false without overwriting human edits', async () => {
            jest.spyOn(prisma.platformSettings, 'findMany').mockResolvedValue([
                { key: 'gst_enabled', value: 'true', updated_by: 'system' },
                { key: 'gst_rate', value: '0.18', updated_by: 'system' },
                { key: 'commission_rate', value: '0.15', updated_by: 'admin-1' },
            ] as any);
            jest.spyOn(prisma.platformSettings, 'createMany').mockResolvedValue({ count: 1 } as any);
            const upsertSpy = jest.spyOn(prisma.platformSettings, 'upsert').mockResolvedValue({} as any);

            const settingsService = new PlatformSettingsService();
            await settingsService.seedDefaults();

            expect(upsertSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { key: 'gst_enabled' },
                    update: expect.objectContaining({ value: 'false' }),
                })
            );
            expect(upsertSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { key: 'gst_rate' },
                    update: expect.objectContaining({ value: '0' }),
                })
            );
        });
    });

    describe('3. Partner Earnings Pamphlet & Multi-Shift Calculation', () => {
        it('returns 85% partner payouts and 2-shift example (8h × 2 = 16h -> ₹2,210) for category services', async () => {
            jest.spyOn(PlatformSettingsService.prototype, 'getEarningsConfig').mockResolvedValue(DEFAULT_EARNINGS_CONFIG);
            jest.spyOn(prisma.category, 'findMany').mockResolvedValue([
                { id: 'cat-clean', name: 'Home Cleaning', description: 'Deep & Shift Cleaning', icon_url: null },
            ] as any);
            jest.spyOn(prisma.service, 'findMany').mockResolvedValue([
                {
                    id: 'svc-clean',
                    name: 'Home Cleaning Shift',
                    description: 'Full shift',
                    category_id: 'cat-clean',
                    category: { id: 'cat-clean', name: 'Home Cleaning', description: '', icon_url: null },
                    base_price: 250,
                    duration: 60,
                    pricing_model: 'TIME_BASED',
                    unit_label: 'hour',
                    image_url: null,
                    packages: [
                        { id: 'pkg-8h', service_id: 'svc-clean', hours: 8, price: 1300, is_active: true, title: '8 Hours Shift' },
                    ],
                },
            ] as any);

            const pamphlet = await new ServiceService().getEarningsPamphlet({ categoryId: 'cat-clean' });
            expect(pamphlet.commissionConfig.partnerSharePercent).toBe(85);
            const svc = pamphlet.categories[0].services[0];
            expect(svc.tiers[0].customerPrice).toBe(1300);
            expect(svc.tiers[0].platformCommission).toBe(195);
            expect(svc.tiers[0].partnerNetEarning).toBe(1105);
            expect(svc.multiShiftExample.totalHours).toBe(16);
            expect(svc.multiShiftExample.customerPaid).toBe(2600);
            expect(svc.multiShiftExample.partnerNetEarning).toBe(2210);
        });
    });

    describe('4. Cash Rejection & Multi-Shift Extend in PAUSED State', () => {
        it('rejects CASH payment on createBooking and setFinalPaymentMethod', async () => {
            const bookingService = new BookingService();

            await expect(
                bookingService.createBooking('cust-1', {
                    items: [{ serviceId: 'svc-1', quantity: 1 }],
                    scheduledDate: new Date().toISOString(),
                    scheduledTime: '10:00',
                    serviceAddress: 'Chennai',
                    serviceLatitude: 13.08,
                    serviceLongitude: 80.27,
                    paymentMethod: 'CASH',
                } as any)
            ).rejects.toThrow(/Cash payment is disabled/i);

            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-cash',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'PARTIAL',
                partner: { user_id: 'u-sp-1' },
            } as any);

            await expect(
                bookingService.setFinalPaymentMethod('bk-cash', 'cust-1', 'CASH')
            ).rejects.toThrow(/Cash payment is disabled/i);
        });

        it('extends PAUSED 8h shift by another 8h using exact ₹1,300 package -> 16h total & ₹2,600 customer total', async () => {
            jest.spyOn(PlatformSettingsService.prototype, 'getEarningsConfig').mockResolvedValue(DEFAULT_EARNINGS_CONFIG);
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-2shift',
                booking_number: 'BK2SHIFT',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'PAUSED',
                is_paused: true,
                estimated_duration: 480,
                extra_hours: 0,
                extra_hours_amount: 0,
                total_amount: 1300,
                remaining_amount: 910,
                customer_gst_amount: 0,
                payment_status: 'COMPLETED',
                hourly_rate: 162.5,
                items: [{ service: { id: 'svc-clean', duration: 60, base_price: 250 }, package: { id: 'pkg-8h', hours: 8, price: 1300 } }],
                partner: { user_id: 'u-sp-1' },
                assigned_partners: [],
                customer: { id: 'cust-1', full_name: 'Test Customer' },
            } as any);
            jest.spyOn(prisma.servicePackage, 'findFirst').mockResolvedValue({
                id: 'pkg-8h',
                hours: 8,
                price: 1300,
            } as any);

            const updateBookingMock = jest.fn(async ({ data }: any) => ({
                id: 'bk-2shift',
                booking_number: 'BK2SHIFT',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                started_at: new Date(),
                ...data,
                customer: { id: 'cust-1', full_name: 'Test Customer', phone_number: '9999999999' },
                partner: { user_id: 'u-sp-1', user: { id: 'u-sp-1', full_name: 'Test Partner' } },
                items: [],
            }));
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    booking: { update: updateBookingMock },
                    bookingActivityLog: { create: jest.fn(async () => ({})) },
                })
            );

            const bookingService = new BookingService();
            jest.spyOn(bookingService as any, 'broadcastBookingUpdate').mockImplementation(() => undefined);

            const res = await bookingService.extendBookingHours('bk-2shift', 'cust-1', 'CUSTOMER', 8);

            expect(res.extraCharge).toBe(1300);
            expect(res.extraHours).toBe(8);
            expect(res.estimatedDuration).toBe(960);
            expect(res.totalAmount).toBe(2600);
        });
    });

    describe('5. Wallet Distribute Earnings Metadata', () => {
        it('credits ₹2,210 (85%) with full itemized breakdown metadata on ₹2,600 16h booking', async () => {
            jest.spyOn(PlatformSettingsService.prototype, 'getEarningsConfig').mockResolvedValue(DEFAULT_EARNINGS_CONFIG);
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-done',
                booking_number: 'BKDONE16',
                status: 'COMPLETED',
                total_amount: 2600,
                material_cost: 0,
                customer_gst_amount: 0,
                extra_hours: 8,
                extra_hours_amount: 1300,
                estimated_duration: 960,
                actual_duration: 955,
                overtime_charge: 0,
                discount_amount: 0,
                wallet_promo_discount: 0,
                business_partner_id: null,
                customer_id: 'cust-1',
                items: [{ service: { name: 'Home Cleaning' } }],
                partner: { id: 'sp-1', user: { id: 'u-sp-1', full_name: 'Partner One' } },
                customer: { id: 'cust-1', full_name: 'Cust One' },
            } as any);
            jest.spyOn(prisma.transaction, 'findFirst').mockResolvedValue(null);
            jest.spyOn(prisma.user, 'findFirst').mockResolvedValue({ id: 'admin-1', role: 'SUPER_ADMIN' } as any);

            const createdTx: any[] = [];
            const bookingUpdates: any[] = [];
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    wallet: {
                        findUnique: jest.fn(async () => ({ user_id: 'u-sp-1', balance: 100 })),
                        create: jest.fn(async ({ data }: any) => data),
                        update: jest.fn(async ({ where, data }: any) => ({
                            user_id: where.user_id,
                            balance: 100 + (data.balance?.increment || 0),
                        })),
                    },
                    transaction: {
                        create: jest.fn(async ({ data }: any) => {
                            createdTx.push(data);
                            return data;
                        }),
                    },
                    booking: {
                        update: jest.fn(async ({ data }: any) => {
                            bookingUpdates.push(data);
                            return data;
                        }),
                    },
                })
            );

            await new WalletService().distributeEarnings('bk-done');

            const partnerPayoutTx = createdTx.find(t => t.user_id === 'u-sp-1');
            expect(partnerPayoutTx).toBeDefined();
            expect(partnerPayoutTx.amount).toBe(2210);
            expect(partnerPayoutTx.metadata).toEqual(
                expect.objectContaining({
                    bookingNumber: 'BKDONE16',
                    serviceName: 'Home Cleaning',
                    bookedHours: 8,
                    extraHours: 8,
                    totalHours: 16,
                    actualDurationMinutes: 955,
                    customerPaid: 2600,
                    platformCommission: 390,
                    gstOnCommission: 0,
                    tdsAmount: 0,
                    partnerNetEarning: 2210,
                })
            );
            expect(bookingUpdates[0]).toEqual(
                expect.objectContaining({
                    commission_amount: 2210,
                    platform_fee: 390,
                    gst_amount: 0,
                    tds_amount: 0,
                })
            );
        });
    });
});
