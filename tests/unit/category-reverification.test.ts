import prisma from '../../src/config/database';
import {
    computeCategoryVerificationTransition,
    getActiveApprovedCategories,
} from '../../src/utils/category-verification';
import { PartnerService } from '../../src/services/partner.service';
import { BookingService } from '../../src/services/booking.service';
import { KYCService } from '../../src/services/kyc.service';

describe('Partner Work-Category Change Re-Verification & Accidental Revert Auto-Restore', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    describe('1. Pure Category Transition Engine', () => {
        const baseApprovedPartner = {
            category_id: 'cat-plumber',
            skill_categories: ['cat-plumber'],
            approved_categories: ['cat-plumber'],
            pending_categories: [],
            identity_kyc_approved: true,
            kyc_status: 'APPROVED',
            availability_status: 'AVAILABLE',
            availability_before_category_lock: null,
        };

        it('locks partner offline and queues re-verification when replacing approved category with an unapproved one', () => {
            const tr = computeCategoryVerificationTransition(['cat-electrician'], baseApprovedPartner);

            expect(tr.categoryVerificationStatus).toBe('REVERIFICATION_REQUIRED');
            expect(tr.nextKycStatus).toBe('PENDING_VERIFICATION');
            expect(tr.nextAvailabilityStatus).toBe('OFFLINE');
            expect(tr.nextAvailabilityBeforeLock).toBe('AVAILABLE');
            expect(tr.activeApprovedCategories).toEqual([]);
            expect(tr.pendingCategories).toEqual(['cat-electrician']);
            expect(tr.requiresReverification).toBe(true);
        });

        it('auto-restores APPROVED and AVAILABLE immediately when partner accidentally switched and reverts back to approved category', () => {
            const lockedPartner = {
                ...baseApprovedPartner,
                category_id: 'cat-electrician',
                skill_categories: ['cat-electrician'],
                pending_categories: ['cat-electrician'],
                kyc_status: 'PENDING_VERIFICATION',
                availability_status: 'OFFLINE',
                availability_before_category_lock: 'AVAILABLE',
            };

            const tr = computeCategoryVerificationTransition(['cat-plumber'], lockedPartner);

            expect(tr.categoryVerificationStatus).toBe('APPROVED');
            expect(tr.nextKycStatus).toBe('APPROVED');
            expect(tr.nextAvailabilityStatus).toBe('AVAILABLE');
            expect(tr.nextAvailabilityBeforeLock).toBeNull();
            expect(tr.pendingCategories).toEqual([]);
            expect(tr.activeApprovedCategories).toEqual(['cat-plumber']);
            expect(tr.restoredFromAccidentalChange).toBe(true);
            expect(tr.requiresReverification).toBe(false);
        });

        it('keeps previously approved category active when adding a new unapproved category (partial pending)', () => {
            const tr = computeCategoryVerificationTransition(['cat-plumber', 'cat-electrician'], baseApprovedPartner);

            expect(tr.categoryVerificationStatus).toBe('PARTIAL_PENDING');
            expect(tr.nextKycStatus).toBe('APPROVED');
            expect(tr.nextAvailabilityStatus).toBe('AVAILABLE');
            expect(tr.activeApprovedCategories).toEqual(['cat-plumber']);
            expect(tr.pendingCategories).toEqual(['cat-electrician']);
            expect(tr.primaryCategoryId).toBe('cat-plumber');
            expect(tr.requiresReverification).toBe(true);
        });

        it('clears partial pending immediately when partner removes accidentally added unapproved category', () => {
            const partialPartner = {
                ...baseApprovedPartner,
                skill_categories: ['cat-plumber', 'cat-electrician'],
                pending_categories: ['cat-electrician'],
            };

            const tr = computeCategoryVerificationTransition(['cat-plumber'], partialPartner);

            expect(tr.categoryVerificationStatus).toBe('APPROVED');
            expect(tr.nextKycStatus).toBe('APPROVED');
            expect(tr.pendingCategories).toEqual([]);
            expect(tr.restoredFromAccidentalChange).toBe(true);
        });

        it('returns active approved intersection strictly', () => {
            expect(
                getActiveApprovedCategories({
                    category_id: 'cat-plumber',
                    skill_categories: ['cat-plumber', 'cat-electrician'],
                    approved_categories: ['cat-plumber'],
                    identity_kyc_approved: true,
                    kyc_status: 'APPROVED',
                })
            ).toEqual(['cat-plumber']);
        });
    });

    describe('2. Availability & Booking Accept Guards', () => {
        it('blocks going AVAILABLE when partner is locked pending category re-verification', async () => {
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                kyc_status: 'PENDING_VERIFICATION',
                approved_categories: ['cat-plumber'],
                skill_categories: ['cat-electrician'],
                identity_kyc_approved: true,
            } as any);

            await expect(
                new PartnerService().updateAvailability('sp-1', { availability_status: 'AVAILABLE' })
            ).rejects.toThrow(/pending Admin verification/i);
        });

        it('blocks acceptBooking for a booking in an unapproved pending category even if partner is active for another category', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-elec',
                partner_id: null,
                required_partners_count: 1,
                items: [{ service: { category_id: 'cat-electrician' } }],
            } as any);
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                kyc_status: 'APPROVED',
                identity_kyc_approved: true,
                category_id: 'cat-plumber',
                skill_categories: ['cat-plumber', 'cat-electrician'],
                approved_categories: ['cat-plumber'],
                pending_categories: ['cat-electrician'],
            } as any);

            await expect(
                new BookingService().acceptBooking('bk-elec', 'sp-1')
            ).rejects.toThrow(/work category is pending Admin verification/i);
        });
    });

    describe('3. Optional Category Certificate Upload & Admin Per-Category Verification', () => {
        it('preserves APPROVED status and does not delete identity docs when uploading a category certificate on partial pending', async () => {
            const deleteManyMock = jest.fn(async () => ({ count: 0 }));
            const createDocMock = jest.fn(async ({ data }: any) => data);
            const spUpdateMock = jest.fn(async () => ({}));

            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                user_id: 'u-sp-1',
            } as any);
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    kycDocument: { deleteMany: deleteManyMock, createMany: jest.fn(), create: createDocMock },
                    servicePartner: {
                        findUnique: jest.fn(async () => ({
                            id: 'sp-1',
                            kyc_status: 'APPROVED',
                            identity_kyc_approved: true,
                            category_id: 'cat-plumber',
                            skill_categories: ['cat-plumber', 'cat-electrician'],
                            approved_categories: ['cat-plumber'],
                            pending_categories: ['cat-electrician'],
                        })),
                        update: spUpdateMock,
                    },
                })
            );

            const res = await new KYCService().submitKYC(
                'u-sp-1',
                {
                    categoryCertificate: 'https://res.cloudinary.com/demo/cert.jpg',
                    categoryId: 'cat-electrician',
                    categoryName: 'Electrician',
                },
                'SERVICE_PARTNER'
            );

            expect(res.status).toBe('APPROVED');
            expect(spUpdateMock).not.toHaveBeenCalled();
            expect(createDocMock).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    document_type: 'CATEGORY_CERTIFICATE',
                    category_id: 'cat-electrician',
                }),
            });
        });

        it('approves pending category, merges into approved_categories, and restores AVAILABLE status', async () => {
            let savedSp: any = null;
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                user_id: 'u-sp-1',
                kyc_status: 'PENDING_VERIFICATION',
                identity_kyc_approved: true,
                category_id: 'cat-electrician',
                skill_categories: ['cat-electrician'],
                approved_categories: ['cat-plumber'],
                pending_categories: ['cat-electrician'],
                availability_status: 'OFFLINE',
                availability_before_category_lock: 'AVAILABLE',
                user: { id: 'u-sp-1', full_name: 'Partner' },
            } as any);
            jest.spyOn(prisma.category, 'findMany').mockResolvedValue([
                { id: 'cat-electrician', name: 'Electrician' },
            ] as any);
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    servicePartner: {
                        update: jest.fn(async ({ data }: any) => {
                            savedSp = data;
                            return data;
                        }),
                    },
                    kycDocument: { updateMany: jest.fn(async () => ({ count: 1 })) },
                    partnerService: { updateMany: jest.fn(async () => ({ count: 0 })), upsert: jest.fn(async () => ({})) },
                    service: { findMany: jest.fn(async () => [{ id: 'svc-e1' }]) },
                })
            );
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
            jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

            const res = await new KYCService().verifyPartnerCategory(
                'sp-1',
                'APPROVED',
                'cat-electrician',
                undefined,
                'admin-1'
            );

            expect(res.status).toBe('APPROVED');
            expect(savedSp.approved_categories).toEqual(expect.arrayContaining(['cat-plumber', 'cat-electrician']));
            expect(savedSp.pending_categories).toEqual([]);
            expect(savedSp.availability_status).toBe('AVAILABLE');
            expect(savedSp.availability_before_category_lock).toBeNull();
        });

        it('declining a newly added category removes only the pending category and preserves already-approved category', async () => {
            let savedSp: any = null;
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                user_id: 'u-sp-1',
                kyc_status: 'APPROVED',
                identity_kyc_approved: true,
                category_id: 'cat-plumber',
                skill_categories: ['cat-plumber', 'cat-electrician'],
                approved_categories: ['cat-plumber'],
                pending_categories: ['cat-electrician'],
                availability_status: 'AVAILABLE',
                availability_before_category_lock: null,
                user: { id: 'u-sp-1', full_name: 'Partner' },
            } as any);
            jest.spyOn(prisma.category, 'findMany').mockResolvedValue([
                { id: 'cat-electrician', name: 'Electrician' },
            ] as any);
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    servicePartner: {
                        update: jest.fn(async ({ data }: any) => {
                            savedSp = data;
                            return data;
                        }),
                    },
                    kycDocument: { updateMany: jest.fn(async () => ({ count: 1 })) },
                    partnerService: { updateMany: jest.fn(async () => ({ count: 0 })), upsert: jest.fn(async () => ({})) },
                    service: { findMany: jest.fn(async () => [{ id: 'svc-p1' }]) },
                })
            );
            jest.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
            jest.spyOn(prisma.auditLog, 'create').mockResolvedValue({} as any);

            const res = await new KYCService().verifyPartnerCategory(
                'sp-1',
                'REJECTED',
                'cat-electrician',
                'Missing license',
                'admin-1'
            );

            expect(res.status).toBe('APPROVED');
            expect(savedSp.approved_categories).toEqual(['cat-plumber']);
            expect(savedSp.pending_categories).toEqual([]);
            expect(savedSp.skill_categories).toEqual(['cat-plumber']);
        });
    });
});
