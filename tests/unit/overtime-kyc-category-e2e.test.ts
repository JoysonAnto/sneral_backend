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
        sendCompletionOTPEmail: jest.fn().mockResolvedValue(true),
        sendBookingConfirmation: jest.fn().mockResolvedValue(true),
    })),
}));

import prisma from '../../src/config/database';
import { AdminService } from '../../src/services/admin.service';
import { BookingService } from '../../src/services/booking.service';
import { KYCService } from '../../src/services/kyc.service';
import { PartnerMatchingService } from '../../src/services/partner-matching.service';
import { PartnerService } from '../../src/services/partner.service';
import { computeCategoryVerificationTransition } from '../../src/utils/category-verification';

describe('Pro-Rata Overtime, KYC 500 Fixes & Category Re-Approval E2E', () => {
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
        jest.spyOn(AdminService.prototype, 'getDashboardStats').mockResolvedValue({} as any);
        jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);
    });

    describe('1. Pro-Rata Natural Overtime (hourlyRate / 60 per minute after 15-min grace)', () => {
        it('exposes exact pro-rata overtime charge for 15 extra minutes at ₹240/hr (= ₹60, NOT static 10%)', async () => {
            // 1 hr booked (60 min) + 15 min grace + 15 min billable overtime = 90 min elapsed
            const ninetyMinsAgo = new Date(Date.now() - 90 * 60 * 1000);
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-ot-1',
                booking_number: 'BKOT1',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'COMPLETED',
                total_amount: 240,
                advance_amount: 72,
                remaining_amount: 0,
                hourly_rate: 240,
                estimated_duration: 60,
                overtime_charge: 0,
                started_at: ninetyMinsAgo,
                updated_at: ninetyMinsAgo,
                items: [{ service: { id: 'svc-1', name: 'AC Care', base_price: 240, duration: 60, category_id: 'cat-1' } }],
                pause_milestones: [],
                payments: [],
                reviews: [],
                status_history: [],
                partner: { id: 'sp-1', user_id: 'u-sp-1', avg_rating: 4.8, user: { full_name: 'Pro' } },
                assigned_partners: [],
            } as any);

            const svc = new BookingService();
            const details = await svc.getBookingById('bk-ot-1', 'cust-1', 'CUSTOMER');

            expect(details.overtimePerMinuteRate).toBe(4);
            expect(details.accruedOvertimeMinutes).toBeGreaterThanOrEqual(15);
            expect(details.accruedOvertimeMinutes).toBeLessThanOrEqual(16);
            // 15 min * (240 / 60) = ₹60 (or ₹64 if 1s rollover ticked to 16th minute)
            expect(details.accruedOvertimeCharge).toBeGreaterThanOrEqual(60);
            expect(details.accruedOvertimeCharge).toBeLessThanOrEqual(64);
        });

        it('reconciles pro-rata overtime into total_amount / remaining_amount BEFORE Completion OTP verification', async () => {
            const ninetyMinsAgo = new Date(Date.now() - 90 * 60 * 1000);
            const bookingState: any = {
                id: 'bk-ot-otp',
                booking_number: 'BKOT2',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'COMPLETED',
                total_amount: 240,
                advance_amount: 72,
                remaining_amount: 0,
                hourly_rate: 240,
                estimated_duration: 60,
                overtime_charge: 0,
                completion_otp: '4321',
                started_at: ninetyMinsAgo,
                updated_at: ninetyMinsAgo,
                before_service_images: ['https://cdn/b.jpg'],
                after_service_images: ['https://cdn/a.jpg'],
                items: [{ service: { id: 'svc-1', name: 'AC Care', base_price: 240, duration: 60, category_id: 'cat-1' } }],
                pause_milestones: [],
                customer: { id: 'cust-1', full_name: 'Cust', email: 'c@test.com' },
                partner: { id: 'sp-1', user_id: 'u-sp-1', user: { full_name: 'Pro' } },
            };

            jest.spyOn(prisma.booking, 'findUnique').mockImplementation((async () => ({ ...bookingState })) as any);
            jest.spyOn(prisma.booking, 'update').mockImplementation((async ({ data }: any) => {
                Object.assign(bookingState, data);
                return { ...bookingState };
            }) as any);
            jest.spyOn(prisma.payment, 'findMany').mockResolvedValue([
                { payment_status: 'COMPLETED', amount: 240, gateway_response: { base_amount: 240 } },
            ] as any);

            const svc = new BookingService();
            await expect(svc.verifyCompletionOTP('bk-ot-otp', 'sp-1', '4321')).rejects.toThrow(
                /Online payment is pending/i
            );

            expect(bookingState.overtime_charge).toBeGreaterThanOrEqual(60);
            expect(bookingState.total_amount).toBeGreaterThanOrEqual(300);
            expect(bookingState.remaining_amount).toBeGreaterThanOrEqual(60);
            expect(bookingState.payment_status).toBe('PARTIAL');
        });
    });

    describe('2. KYC Verification 500 Fixes', () => {
        it('maps VERIFIED to Prisma KycStatus.APPROVED inside verifyPartnerDocument', async () => {
            jest.spyOn(prisma.kycDocument, 'findUnique').mockResolvedValue({
                id: 'doc-1',
                document_type: 'PAN',
                status: 'PENDING_VERIFICATION',
            } as any);
            const updateSpy = jest.spyOn(prisma.kycDocument, 'update').mockResolvedValue({
                id: 'doc-1',
                status: 'APPROVED',
            } as any);

            const partnerSvc = new PartnerService();
            await partnerSvc.verifyPartnerDocument('doc-1', 'VERIFIED', 'Looks good', 'admin-1');

            expect(updateSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 'doc-1' },
                    data: expect.objectContaining({
                        status: 'APPROVED',
                        rejection_reason: null,
                    }),
                })
            );
        });

        it('rejects empty/non-string documents cleanly with 400 in submitKYC instead of throwing 500', async () => {
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({ id: 'sp-1' } as any);
            const kycSvc = new KYCService();

            await expect(
                kycSvc.submitKYC(
                    'u-sp-1',
                    {
                        aadhaarFront: '   ',
                        categoryCertificates: [{ categoryId: 'cat-1', url: '' }],
                    },
                    'SERVICE_PARTNER'
                )
            ).rejects.toThrow(/No valid KYC documents/i);
        });

        it('validates serviceId in PartnerService.createDirectJob instead of Prisma 500', async () => {
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                is_on_hold: false,
                is_blacklisted: false,
                user: { full_name: 'Pro' },
            } as any);

            const partnerSvc = new PartnerService();
            await expect(
                partnerSvc.createDirectJob('u-sp-1', {
                    customerPhone: '9876543210',
                    customerName: 'Test User',
                    serviceId: '',
                })
            ).rejects.toThrow(/serviceId/i);
        });
    });

    describe('3. Category Change, Re-Approval & Revert Flow', () => {
        it('requires re-verification for a brand-new category and instantly restores online status when reverted back to approved category', () => {
            const approvedPartnerSnapshot = {
                category_id: 'cat-cleaning',
                skill_categories: ['cat-cleaning'],
                approved_categories: ['cat-cleaning'],
                pending_categories: [],
                identity_kyc_approved: true,
                kyc_status: 'APPROVED',
                availability_status: 'AVAILABLE',
                availability_before_category_lock: null,
            };

            // Step 1: Partner switches solely to an unapproved category -> locked pending re-verification
            const changed = computeCategoryVerificationTransition(['cat-electrical'], approvedPartnerSnapshot);
            expect(changed.pendingCategories).toEqual(['cat-electrical']);
            expect(changed.nextKycStatus).toBe('PENDING_VERIFICATION');
            expect(changed.nextAvailabilityStatus).toBe('OFFLINE');
            expect(changed.requiresReverification).toBe(true);

            // Step 2: Partner accidentally switched and reverts back to approved category -> instant restore
            const reverted = computeCategoryVerificationTransition(['cat-cleaning'], {
                ...approvedPartnerSnapshot,
                skill_categories: changed.normalizedSelected,
                pending_categories: changed.pendingCategories,
                kyc_status: changed.nextKycStatus,
                availability_status: changed.nextAvailabilityStatus,
                availability_before_category_lock: changed.nextAvailabilityBeforeLock,
            });
            expect(reverted.pendingCategories).toEqual([]);
            expect(reverted.nextKycStatus).toBe('APPROVED');
            expect(reverted.nextAvailabilityStatus).toBe('AVAILABLE');
            expect(reverted.restoredFromAccidentalChange).toBe(true);
        });

        it('strictly filters out partners whose category is only pending (not approved) in PartnerMatchingService', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-match',
                service_latitude: 12.9716,
                service_longitude: 77.5946,
                items: [{ service: { category_id: 'cat-electrical', category: { name: 'Electrical' } } }],
            } as any);
            jest.spyOn(prisma.bookingPartner, 'findMany').mockResolvedValue([]);
            jest.spyOn(prisma.servicePartner, 'findMany').mockResolvedValue([
                {
                    id: 'sp-pending',
                    category_id: 'cat-electrical',
                    skill_categories: ['cat-electrical'],
                    approved_categories: ['cat-cleaning'],
                    pending_categories: ['cat-electrical'],
                    identity_kyc_approved: true,
                    kyc_status: 'APPROVED',
                    current_latitude: 12.972,
                    current_longitude: 77.595,
                    user: { id: 'u-1', full_name: 'Unapproved Elec', phone_number: '9999999999' },
                },
                {
                    id: 'sp-approved',
                    category_id: 'cat-electrical',
                    skill_categories: ['cat-electrical'],
                    approved_categories: ['cat-electrical'],
                    pending_categories: [],
                    identity_kyc_approved: true,
                    kyc_status: 'APPROVED',
                    current_latitude: 12.973,
                    current_longitude: 77.596,
                    user: { id: 'u-2', full_name: 'Approved Elec', phone_number: '8888888888' },
                },
            ] as any);

            const matcher = new PartnerMatchingService();
            const matched = await matcher.findAvailablePartners('bk-match');

            expect(matched.map((p) => p.id)).toEqual(['sp-approved']);
        });
    });
});
