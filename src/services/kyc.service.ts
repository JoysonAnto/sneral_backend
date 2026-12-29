import prisma from '../config/database';
import { NotFoundError, BadRequestError, UnauthorizedError } from '../utils/errors';
import fs from 'fs/promises';
import { AuditLogService } from './auditLog.service';
import { NotificationService } from './notification.service';
import { getIO } from '../socket/socket.server';
import { AdminService } from './admin.service';
import logger from '../utils/logger';
import {
    dedupeIds,
    getActiveApprovedCategories,
    getCategoryVerificationStatus,
    getEffectiveApprovedCategories,
} from '../utils/category-verification';

const broadcastStatsUpdate = async () => {
    try {
        const io = getIO();
        const adminService = new AdminService();
        const stats = await adminService.getDashboardStats();
        io.of('/admin').emit('dashboard:stats_update', stats);
    } catch (error) {
        // Socket not initialized or other error
    }
};

interface CategoryCertificateInput {
    categoryId: string;
    url: string;
    title?: string;
}

interface KYCDocuments {
    aadhaarFront?: string;
    aadhaarBack?: string;
    panCard?: string;
    photo?: string;
    bankProof?: string;
    businessLicense?: string;
    gstCertificate?: string;
    categoryCertificate?: string;
    categoryId?: string;
    categoryName?: string;
    categoryCertificates?: CategoryCertificateInput[];
}

export class KYCService {
    async submitKYC(userId: string, documents: KYCDocuments, userRole: string) {
        // Get partner record based on role
        let partnerId: string;
        let partnerType: 'SERVICE_PARTNER' | 'BUSINESS_PARTNER';

        if (userRole === 'SERVICE_PARTNER') {
            const partner = await prisma.servicePartner.findUnique({
                where: { user_id: userId },
            });

            if (!partner) {
                throw new NotFoundError('Service partner profile not found');
            }

            partnerId = partner.id;
            partnerType = 'SERVICE_PARTNER';
        } else if (userRole === 'BUSINESS_PARTNER') {
            const partner = await prisma.businessPartner.findUnique({
                where: { user_id: userId },
            });

            if (!partner) {
                throw new NotFoundError('Business partner profile not found');
            }

            partnerId = partner.id;
            partnerType = 'BUSINESS_PARTNER';
        } else {
            throw new BadRequestError('Only partners can submit KYC documents');
        }

        // Create KYC documents in database
        const kycDocs: any[] = [];
        const partner_field = partnerType === 'SERVICE_PARTNER' ? 'service_partner_id' : 'business_partner_id';

        const addDoc = (type: string, filename: string) => {
            if (typeof filename !== 'string' || !filename.trim()) return;
            const trimmed = filename.trim();
            const docUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/uploads/')
                ? trimmed
                : `/uploads/kyc/${trimmed}`;
            kycDocs.push({
                [partner_field]: partnerId,
                document_type: type,
                document_url: docUrl,
                status: 'PENDING_VERIFICATION',
            });
        };

        if (documents.aadhaarFront) addDoc('AADHAAR_FRONT', documents.aadhaarFront);
        if (documents.aadhaarBack) addDoc('AADHAAR_BACK', documents.aadhaarBack);
        if (documents.panCard) addDoc('PAN', documents.panCard);
        if (documents.photo) addDoc('PHOTO', documents.photo);
        if (documents.bankProof) addDoc('BANK_STATEMENT', documents.bankProof);
        if (documents.businessLicense && partnerType === 'BUSINESS_PARTNER') addDoc('BUSINESS_LICENSE', documents.businessLicense);
        if (documents.gstCertificate && partnerType === 'BUSINESS_PARTNER') addDoc('GST_CERTIFICATE', documents.gstCertificate);

        // Optional work-category certifications (keeps Aadhaar/PAN/Bank verified and untouched)
        const categoryCertDocs: any[] = [];
        const pushCategoryCert = (rawUrl: string, categoryId?: string, label?: string) => {
            if (typeof rawUrl !== 'string' || !rawUrl.trim()) return;
            const trimmed = rawUrl.trim();
            const docUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/uploads/')
                ? trimmed
                : `/uploads/kyc/${trimmed}`;
            categoryCertDocs.push({
                [partner_field]: partnerId,
                category_id: categoryId && typeof categoryId === 'string' && categoryId.trim() ? categoryId.trim() : null,
                document_type: 'CATEGORY_CERTIFICATE',
                document_url: docUrl,
                remarks: typeof label === 'string' && label.trim() ? label.trim() : null,
                status: 'PENDING_VERIFICATION',
            });
        };

        if (documents.categoryCertificate) {
            pushCategoryCert(documents.categoryCertificate, documents.categoryId, documents.categoryName);
        }
        if (Array.isArray(documents.categoryCertificates)) {
            for (const cert of documents.categoryCertificates) {
                if (cert?.url) {
                    pushCategoryCert(cert.url, cert.categoryId, cert.title);
                }
            }
        }

        const allNewDocs = [...kycDocs, ...categoryCertDocs];
        if (allNewDocs.length === 0) {
            throw new BadRequestError('No valid KYC documents provided');
        }

        const isCategoryCertOnly = kycDocs.length === 0 && categoryCertDocs.length > 0;
        let resultingStatus = 'PENDING_VERIFICATION';

        // Create documents and update partner KYC status without wiping approved identity docs
        await prisma.$transaction(async (tx) => {
            if (kycDocs.length > 0) {
                const docTypesToUpdate = kycDocs.map(d => d.document_type);
                const whereDoc: any = {
                    document_type: { in: docTypesToUpdate }
                };
                whereDoc[partner_field] = partnerId;

                await tx.kycDocument.deleteMany({ where: whereDoc });
                await tx.kycDocument.createMany({ data: kycDocs });
            }

            if (categoryCertDocs.length > 0) {
                for (const cert of categoryCertDocs) {
                    const whereCert: any = {
                        document_type: 'CATEGORY_CERTIFICATE',
                        category_id: cert.category_id,
                    };
                    whereCert[partner_field] = partnerId;
                    await tx.kycDocument.deleteMany({ where: whereCert });
                    await tx.kycDocument.create({ data: cert });
                }
            }

            // Update partner status intelligently
            if (partnerType === 'SERVICE_PARTNER') {
                const sp = await tx.servicePartner.findUnique({ where: { id: partnerId } });
                if (sp && isCategoryCertOnly) {
                    const activeApproved = getActiveApprovedCategories(sp as any);
                    if (sp.kyc_status === 'APPROVED' && activeApproved.length > 0) {
                        // Partial pending: keep active approved categories online!
                        resultingStatus = 'APPROVED';
                    } else {
                        await tx.servicePartner.update({
                            where: { id: partnerId },
                            data: { kyc_status: 'PENDING_VERIFICATION' },
                        });
                        resultingStatus = 'PENDING_VERIFICATION';
                    }
                } else {
                    await tx.servicePartner.update({
                        where: { id: partnerId },
                        data: { kyc_status: 'PENDING_VERIFICATION' },
                    });
                }
            } else if (!isCategoryCertOnly) {
                await tx.businessPartner.update({
                    where: { id: partnerId },
                    data: { kyc_status: 'PENDING_VERIFICATION' },
                });
            }
        });

        broadcastStatsUpdate();

        return {
            message: isCategoryCertOnly
                ? 'Category certification uploaded for Admin verification'
                : 'KYC documents submitted successfully',
            status: resultingStatus,
            documentsSubmitted: allNewDocs.length,
        };
    }

    async getKYCStatus(partnerId: string, requesterId: string, requesterRole: string) {
        console.log(`🔍 [DEBUG] Checking KYC status for PartnerID/UserID: ${partnerId}`);

        // Try both partner types by ID first
        let [servicePartner, businessPartner] = await Promise.all([
            prisma.servicePartner.findUnique({
                where: { id: partnerId },
                include: { user: true, kyc_documents: true },
            }),
            prisma.businessPartner.findUnique({
                where: { id: partnerId },
                include: { user: true, kyc_documents: true },
            }),
        ]);

        // If not found by ID, try searching by user_id (common frontend mistake)
        if (!servicePartner && !businessPartner) {
            console.log(`🔍 [DEBUG] Not found by ID, searching by UserID: ${partnerId}`);
            [servicePartner, businessPartner] = await Promise.all([
                prisma.servicePartner.findUnique({
                    where: { user_id: partnerId },
                    include: { user: true, kyc_documents: true },
                }),
                prisma.businessPartner.findUnique({
                    where: { user_id: partnerId },
                    include: { user: true, kyc_documents: true },
                }),
            ]);
        }

        const partner = servicePartner || businessPartner;

        if (!partner) {
            throw new NotFoundError('Partner profile not found');
        }

        // Check permissions
        const isOwnProfile = partner.user_id === requesterId;
        const isAdmin = ['ADMIN', 'SUPER_ADMIN'].includes(requesterRole);

        if (!isOwnProfile && !isAdmin) {
            throw new UnauthorizedError('Access denied');
        }

        // Get KYC documents
        const whereDoc: any = {};
        whereDoc[servicePartner ? 'service_partner_id' : 'business_partner_id'] = partner.id;

        const documents = await prisma.kycDocument.findMany({
            where: whereDoc,
            include: { category: { select: { id: true, name: true } } },
            orderBy: { created_at: 'desc' },
        });

        const spAny = partner as any;
        const approvedCategories = servicePartner ? getEffectiveApprovedCategories(spAny) : [];
        const activeApprovedCategories = servicePartner ? getActiveApprovedCategories(spAny) : [];
        const pendingCategories = servicePartner ? dedupeIds(spAny.pending_categories || []) : [];

        return {
            status: partner.kyc_status,
            verifiedAt: partner.kyc_verified_at,
            rejectionReason: spAny.kyc_rejection_reason,
            identityKycApproved: servicePartner ? (Boolean(spAny.identity_kyc_approved) || partner.kyc_status === 'APPROVED') : partner.kyc_status === 'APPROVED',
            approvedCategories,
            activeApprovedCategories,
            pendingCategories,
            categoryVerificationStatus: servicePartner ? getCategoryVerificationStatus(spAny) : partner.kyc_status,
            documents: documents.map((doc: any) => ({
                id: doc.id,
                type: doc.document_type,
                categoryId: doc.category_id || null,
                categoryName: doc.category?.name || doc.remarks || null,
                url: doc.document_url,
                status: doc.status,
                uploadedAt: doc.created_at,
                verifiedAt: doc.verified_at,
            })),
        };
    }

    async getPendingKYCs(page = 1, limit = 20) {
        const skip = (page - 1) * limit;

        logger.info(`[KYC] Fetching pending KYCs (page ${page}, limit ${limit})`);

        // 1. Fetch Service Partners in PENDING_VERIFICATION OR with pending category upgrades
        const servicePartners = await prisma.servicePartner.findMany({
            where: {
                OR: [
                    { kyc_status: 'PENDING_VERIFICATION' },
                    { pending_categories: { isEmpty: false }, identity_kyc_approved: true },
                ],
            },
            include: {
                user: true,
                kyc_documents: { include: { category: { select: { id: true, name: true } } } },
            },
            orderBy: { updated_at: 'desc' }
        });

        // 2. Fetch Business Partners in PENDING_VERIFICATION
        const businessPartners = await prisma.businessPartner.findMany({
            where: { kyc_status: 'PENDING_VERIFICATION' },
            include: {
                user: true,
                kyc_documents: { include: { category: { select: { id: true, name: true } } } },
            },
            orderBy: { updated_at: 'desc' }
        });

        // Resolve category names for pending category upgrades
        const allPendingCatIds = dedupeIds(
            servicePartners.flatMap((p: any) => [
                ...(p.pending_categories || []),
                ...(p.approved_categories || []),
            ])
        );
        const catRows = allPendingCatIds.length > 0
            ? await prisma.category.findMany({
                where: { id: { in: allPendingCatIds } },
                select: { id: true, name: true },
            })
            : [];
        const catNameMap = new Map(catRows.map(c => [c.id, c.name]));

        // 3. Map to flattened document-like structures for the frontend
        const flattenedDocs: any[] = [];

        const processPartner = (p: any, type: 'SERVICE_PARTNER' | 'BUSINESS_PARTNER') => {
            const partnerRole = type === 'SERVICE_PARTNER' ? 'SERVICE' : 'BUSINESS';
            const pendingCats = dedupeIds(p.pending_categories || []);
            const isCategoryUpgrade = type === 'SERVICE_PARTNER' && Boolean(p.identity_kyc_approved) && pendingCats.length > 0;
            const pendingDocs = (p.kyc_documents || []).filter((doc: any) => doc.status === 'PENDING_VERIFICATION');

            if (pendingDocs.length > 0) {
                pendingDocs.forEach((doc: any) => {
                    flattenedDocs.push({
                        id: doc.id,
                        doc_type: doc.document_type,
                        category_id: doc.category_id || null,
                        category_name: doc.category?.name || (doc.category_id ? catNameMap.get(doc.category_id) : null) || doc.remarks || null,
                        verification_type: doc.document_type === 'CATEGORY_CERTIFICATE' || isCategoryUpgrade ? 'CATEGORY_UPGRADE' : 'INITIAL_KYC',
                        doc_number: doc.document_number || (doc.category_id ? `CAT-${String(doc.category_id).slice(0, 6).toUpperCase()}` : 'PENDING'),
                        file_url: doc.document_url,
                        status: doc.status,
                        created_at: doc.created_at,
                        partner: {
                            id: p.id,
                            full_name: p.user?.full_name,
                            email: p.user?.email,
                            phone: p.user?.phone_number,
                            type: partnerRole,
                            pending_categories: pendingCats.map(id => ({ id, name: catNameMap.get(id) || id })),
                        }
                    });
                });
            } else if (isCategoryUpgrade) {
                // Partner requested a new category without uploading an optional certificate yet
                pendingCats.forEach((catId) => {
                    flattenedDocs.push({
                        id: `catreq-${p.id}-${catId}`,
                        doc_type: 'CATEGORY_CHANGE_REQUEST',
                        category_id: catId,
                        category_name: catNameMap.get(catId) || catId,
                        verification_type: 'CATEGORY_UPGRADE',
                        doc_number: 'NO CERTIFICATE ATTACHED (OPTIONAL)',
                        file_url: '',
                        status: 'PENDING_VERIFICATION',
                        created_at: p.updated_at,
                        partner: {
                            id: p.id,
                            full_name: p.user?.full_name,
                            email: p.user?.email,
                            phone: p.user?.phone_number,
                            type: partnerRole,
                            pending_categories: pendingCats.map(id => ({ id, name: catNameMap.get(id) || id })),
                        }
                    });
                });
            } else if (p.kyc_status === 'PENDING_VERIFICATION') {
                // Return a placeholder for partners with no documents but pending status
                flattenedDocs.push({
                    id: `placeholder-${p.id}`,
                    doc_type: 'MISSING_DOCUMENTS',
                    doc_number: 'N/A',
                    file_url: '',
                    status: 'PENDING_VERIFICATION',
                    created_at: p.updated_at,
                    partner: {
                        id: p.id,
                        full_name: p.user?.full_name,
                        email: p.user?.email,
                        phone: p.user?.phone_number,
                        type: partnerRole
                    }
                });
            }
        };

        servicePartners.forEach(p => processPartner(p, 'SERVICE_PARTNER'));
        businessPartners.forEach(p => processPartner(p, 'BUSINESS_PARTNER'));

        // Sort by created_at desc
        flattenedDocs.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

        // Apply pagination
        const paginatedDocs = flattenedDocs.slice(skip, skip + limit);

        return {
            documents: paginatedDocs,
            total: flattenedDocs.length,
            page,
            limit
        };
    }

    async getKYCStats() {
        const [
            spPending, bpPending,
            spPendingVerif, bpPendingVerif,
            spApproved, bpApproved,
            spRejected, bpRejected
        ] = await Promise.all([
            prisma.servicePartner.count({ where: { kyc_status: 'PENDING' } }),
            prisma.businessPartner.count({ where: { kyc_status: 'PENDING' } }),
            prisma.servicePartner.count({ where: { kyc_status: 'PENDING_VERIFICATION' } }),
            prisma.businessPartner.count({ where: { kyc_status: 'PENDING_VERIFICATION' } }),
            prisma.servicePartner.count({ where: { kyc_status: 'APPROVED' } }),
            prisma.businessPartner.count({ where: { kyc_status: 'APPROVED' } }),
            prisma.servicePartner.count({ where: { kyc_status: 'REJECTED' } }),
            prisma.businessPartner.count({ where: { kyc_status: 'REJECTED' } }),
        ]);

        const pendingDocs = await prisma.kycDocument.count({
            where: { status: 'PENDING_VERIFICATION' },
        });

        return {
            pending: spPending + bpPending,
            pending_verification: spPendingVerif + bpPendingVerif,
            approved: spApproved + bpApproved,
            rejected: spRejected + bpRejected,
            total: spPending + bpPending + spPendingVerif + bpPendingVerif + spApproved + bpApproved + spRejected + bpRejected,
            pendingDocuments: pendingDocs,
        };
    }

    async verifyKYCDocument(documentId: string, status: 'APPROVED' | 'REJECTED' | 'ACTION_REQUIRED', reason?: string, adminId?: string) {
        if (documentId.startsWith('catreq-')) {
            const [, partnerId, categoryId] = documentId.split('catreq-')[1]
                ? ['', ...documentId.replace('catreq-', '').match(/^([0-9a-f-]{36})-(.+)$/)?.slice(1) || []]
                : ['', '', ''];
            if (partnerId && categoryId) {
                return await this.verifyPartnerCategory(partnerId, status, categoryId, reason, adminId);
            }
        }
        if (documentId.startsWith('placeholder-')) {
            const partnerId = documentId.replace('placeholder-', '');
            return await this.verifyKYC(partnerId, status, reason, adminId);
        }

        const document = await prisma.kycDocument.findUnique({
            where: { id: documentId },
            include: {
                service_partner: true,
                business_partner: true
            }
        });

        if (!document) {
            throw new NotFoundError('KYC Document not found');
        }

        const partnerId = document.service_partner_id || document.business_partner_id;
        if (!partnerId) {
            throw new BadRequestError('Document is not associated with any partner');
        }

        // If this is a category certificate on an already-verified ServicePartner, use per-category approval/rejection
        if (document.document_type === 'CATEGORY_CERTIFICATE' && document.service_partner_id) {
            await prisma.kycDocument.update({
                where: { id: documentId },
                data: {
                    status: status as any,
                    verified_at: new Date(),
                    verified_by: adminId,
                    rejection_reason: reason || null,
                },
            });
            if (document.category_id && document.service_partner?.identity_kyc_approved) {
                return await this.verifyPartnerCategory(document.service_partner_id, status, document.category_id, reason, adminId);
            }
        }

        // Update the document directly
        await prisma.kycDocument.update({
            where: { id: documentId },
            data: {
                status: status as any,
                verified_at: new Date(),
                verified_by: adminId,
                rejection_reason: reason || null,
            }
        });

        return await this.verifyKYC(partnerId, status, reason, adminId);
    }

    /**
     * Per-category Admin verification (Approve / Reject / Request Certificate)
     * without disrupting already-approved categories or identity KYC.
     */
    async verifyPartnerCategory(
        partnerId: string,
        status: 'APPROVED' | 'REJECTED' | 'ACTION_REQUIRED',
        categoryId?: string,
        reason?: string,
        adminId?: string
    ) {
        const sp = await prisma.servicePartner.findUnique({
            where: { id: partnerId },
            include: { user: true },
        }) as any;

        if (!sp) {
            throw new NotFoundError('Service partner not found');
        }

        const existingApproved = getEffectiveApprovedCategories(sp);
        const existingPending = dedupeIds(sp.pending_categories || []);
        const targetCategoryIds = categoryId ? [categoryId] : existingPending;

        if (targetCategoryIds.length === 0) {
            return await this.verifyKYC(partnerId, status, reason, adminId);
        }

        const targetCats = await prisma.category.findMany({
            where: { id: { in: targetCategoryIds } },
            select: { id: true, name: true },
        });
        const catNames = targetCats.map(c => c.name).join(', ') || 'Selected Category';

        let nextApproved = existingApproved;
        let nextPending = existingPending;
        let nextSelected = dedupeIds([sp.category_id, ...(sp.skill_categories || [])]);
        let nextKycStatus = sp.kyc_status;
        let nextAvailability = sp.availability_status;
        let nextBeforeLock = sp.availability_before_category_lock;

        if (status === 'APPROVED') {
            nextApproved = dedupeIds([...existingApproved, ...targetCategoryIds]);
            nextPending = existingPending.filter(id => !targetCategoryIds.includes(id));
            nextSelected = dedupeIds([...nextSelected, ...targetCategoryIds]);
            nextKycStatus = 'APPROVED';
            if (sp.availability_before_category_lock === 'AVAILABLE') {
                nextAvailability = 'AVAILABLE';
            }
            nextBeforeLock = null;
        } else if (status === 'REJECTED') {
            nextPending = existingPending.filter(id => !targetCategoryIds.includes(id));
            nextSelected = nextSelected.filter(id => !targetCategoryIds.includes(id));
            const remainingActiveApproved = nextSelected.filter(id => nextApproved.includes(id));
            if (remainingActiveApproved.length > 0) {
                nextKycStatus = 'APPROVED';
                if (sp.availability_before_category_lock === 'AVAILABLE') {
                    nextAvailability = 'AVAILABLE';
                }
                nextBeforeLock = null;
            } else {
                nextKycStatus = existingApproved.length > 0 ? 'ACTION_REQUIRED' : 'REJECTED';
                nextAvailability = 'OFFLINE';
            }
        } else {
            // ACTION_REQUIRED: request certificate for the target category
            const remainingActiveApproved = nextSelected.filter(id => nextApproved.includes(id));
            if (remainingActiveApproved.length > 0) {
                nextKycStatus = 'APPROVED';
            } else {
                nextKycStatus = 'ACTION_REQUIRED';
                nextAvailability = 'OFFLINE';
            }
        }

        const activeAfter = nextSelected.filter(id => nextApproved.includes(id));
        const primaryCatId = activeAfter[0] || nextSelected[0] || nextApproved[0] || sp.category_id;

        await prisma.$transaction(async (tx) => {
            await tx.servicePartner.update({
                where: { id: partnerId },
                data: {
                    approved_categories: nextApproved,
                    pending_categories: nextPending,
                    skill_categories: nextSelected,
                    category_id: primaryCatId,
                    kyc_status: nextKycStatus as any,
                    identity_kyc_approved: status === 'APPROVED' ? true : Boolean(sp.identity_kyc_approved),
                    availability_status: nextAvailability as any,
                    availability_before_category_lock: nextBeforeLock as any,
                    kyc_rejection_reason: status === 'APPROVED' ? null : (reason || null),
                    ...(status === 'APPROVED' ? { kyc_verified_at: new Date(), kyc_verified_by: adminId } : {}),
                } as any,
            });

            await tx.kycDocument.updateMany({
                where: {
                    service_partner_id: partnerId,
                    document_type: 'CATEGORY_CERTIFICATE',
                    category_id: { in: targetCategoryIds },
                } as any,
                data: {
                    status: status as any,
                    verified_at: new Date(),
                    verified_by: adminId,
                    rejection_reason: status === 'APPROVED' ? null : (reason || null),
                },
            });

            // Sync PartnerService availability strictly to active approved categories
            if (activeAfter.length === 0) {
                await tx.partnerService.updateMany({
                    where: { partner_id: partnerId },
                    data: { is_available: false },
                });
            } else {
                await tx.partnerService.updateMany({
                    where: {
                        partner_id: partnerId,
                        service: { category_id: { notIn: activeAfter } },
                    },
                    data: { is_available: false },
                });
                const catServices = await tx.service.findMany({
                    where: { category_id: { in: activeAfter }, is_active: true },
                    select: { id: true },
                });
                for (const s of catServices) {
                    await tx.partnerService.upsert({
                        where: {
                            service_id_partner_id: { service_id: s.id, partner_id: partnerId },
                        },
                        update: { is_available: true },
                        create: { service_id: s.id, partner_id: partnerId, is_available: true },
                    });
                }
            }
        });

        try {
            const notificationService = new NotificationService();
            const msg = status === 'APPROVED'
                ? `Your work category (${catNames}) has been verified! You can now receive orders in this category.`
                : status === 'REJECTED'
                    ? `Verification for category (${catNames}) was declined.${reason ? ` Reason: ${reason}` : ''} Your previously approved categories remain active.`
                    : `Please upload certification proof for (${catNames}).${reason ? ` Note: ${reason}` : ''}`;

            await notificationService.createNotification(
                sp.user_id,
                (status === 'APPROVED' ? 'KYC_APPROVED' : status === 'REJECTED' ? 'KYC_REJECTED' : 'KYC_ACTION_REQUIRED') as any,
                status === 'APPROVED' ? 'Category Verified' : status === 'REJECTED' ? 'Category Verification Declined' : 'Category Certificate Requested',
                msg,
                { partnerId, status, categoryIds: targetCategoryIds, reason }
            );
        } catch (err) {
            console.error('Failed sending category verification notification:', err);
        }

        if (adminId) {
            await AuditLogService.logAdminAction(
                'VERIFY_PARTNER_CATEGORY',
                adminId,
                'SERVICE_PARTNER',
                partnerId,
                undefined,
                { status, categoryIds: targetCategoryIds, reason }
            );
        }

        broadcastStatsUpdate();

        return {
            message: `Category verification updated (${status})`,
            status: nextKycStatus,
            approvedCategories: nextApproved,
            pendingCategories: nextPending,
            partnerId,
        };
    }

    async verifyKYC(partnerId: string, status: 'APPROVED' | 'REJECTED' | 'ACTION_REQUIRED', reason?: string, adminId?: string) {
        const notificationService = new NotificationService();
        // Try both partner types
        const [servicePartner, businessPartner] = await Promise.all([
            prisma.servicePartner.findUnique({
                where: { id: partnerId },
            }),
            prisma.businessPartner.findUnique({
                where: { id: partnerId },
            }),
        ]);

        const partner = servicePartner || businessPartner;
        const partnerType = servicePartner ? 'SERVICE_PARTNER' : 'BUSINESS_PARTNER';

        if (!partner) {
            throw new NotFoundError('Partner not found');
        }

        // Update partner and documents
        await prisma.$transaction(async (tx) => {
            const updateBody: any = {
                kyc_status: status as any,
                kyc_rejection_reason: (status === 'REJECTED' || status === 'ACTION_REQUIRED') ? reason : null,
            };

            if (status === 'APPROVED') {
                updateBody.kyc_verified_at = new Date();
                updateBody.kyc_verified_by = adminId;

                if (partnerType === 'SERVICE_PARTNER') {
                    const spAny = servicePartner as any;
                    const mergedApproved = dedupeIds([
                        ...(spAny.approved_categories || []),
                        ...(spAny.pending_categories || []),
                        ...(spAny.skill_categories || []),
                        spAny.category_id,
                    ]);
                    updateBody.identity_kyc_approved = true;
                    updateBody.approved_categories = mergedApproved;
                    updateBody.pending_categories = [];
                    if (spAny.availability_before_category_lock === 'AVAILABLE') {
                        updateBody.availability_status = 'AVAILABLE';
                    }
                    updateBody.availability_before_category_lock = null;
                }
            }

            // Update partner KYC status
            if (partnerType === 'SERVICE_PARTNER') {
                await tx.servicePartner.update({
                    where: { id: partnerId },
                    data: updateBody,
                });

                if (status === 'APPROVED' && Array.isArray(updateBody.approved_categories) && updateBody.approved_categories.length > 0) {
                    const catServices = await tx.service.findMany({
                        where: { category_id: { in: updateBody.approved_categories }, is_active: true },
                        select: { id: true },
                    });
                    for (const s of catServices) {
                        await tx.partnerService.upsert({
                            where: {
                                service_id_partner_id: { service_id: s.id, partner_id: partnerId },
                            },
                            update: { is_available: true },
                            create: { service_id: s.id, partner_id: partnerId, is_available: true },
                        });
                    }
                }
            } else {
                await tx.businessPartner.update({
                    where: { id: partnerId },
                    data: updateBody,
                });
            }

            // Update all documents
            const whereDoc: any = {};
            whereDoc[servicePartner ? 'service_partner_id' : 'business_partner_id'] = partnerId;

            await tx.kycDocument.updateMany({
                where: whereDoc,
                data: {
                    status: status as any,
                    verified_at: new Date(),
                    verified_by: adminId,
                },
            });
        });

        // Send notification to partner
        try {
            let notificationType = 'GENERAL';
            let title = 'KYC Update';
            let message = '';

            if (status === 'APPROVED') {
                notificationType = 'KYC_APPROVED';
                title = 'KYC Approved';
                message = 'Congratulations! Your KYC has been approved. You can now start accepting jobs.';
            } else if (status === 'REJECTED') {
                notificationType = 'KYC_REJECTED';
                title = 'KYC Rejected';
                message = `Your KYC has been rejected. Reason: ${reason}`;
            } else if (status === 'ACTION_REQUIRED') {
                notificationType = 'KYC_ACTION_REQUIRED';
                title = 'KYC Action Required';
                message = `Your KYC requires additional action. Please check your documents. Reason: ${reason}`;
            }

            await notificationService.createNotification(
                partner.user_id,
                notificationType as any,
                title,
                message,
                { partnerId, status, reason }
            );
        } catch (error) {
            console.error('Failed to send KYC notification:', error);
        }

        // Log admin action
        if (adminId) {
            await AuditLogService.logAdminAction(
                'VERIFY_KYC',
                adminId,
                partnerType,
                partnerId,
                undefined,
                { status, reason }
            );
        }

        // Broadcast stats update to admins
        broadcastStatsUpdate();

        return {
            message: `KYC ${status.toLowerCase().replace('_', ' ')} successfully`,
            status,
            partnerId,
        };
    }

    // Helper method to delete file
    async deleteDocument(documentId: string, partnerId: string, partnerType: 'SERVICE_PARTNER' | 'BUSINESS_PARTNER') {
        const where: any = { id: documentId };
        where[partnerType === 'SERVICE_PARTNER' ? 'service_partner_id' : 'business_partner_id'] = partnerId;

        const document = await prisma.kycDocument.findUnique({
            where,
        });

        if (!document) {
            throw new NotFoundError('Document not found');
        }

        // Delete file from filesystem
        try {
            const filePath = document.document_url.replace('/uploads/kyc/', '');
            await fs.unlink(`uploads/kyc/${filePath}`);
        } catch (error) {
            // File might not exist, continue
        }

        // Delete from database
        await prisma.kycDocument.delete({
            where: { id: documentId },
        });

        return { message: 'Document deleted successfully' };
    }

    async verifyEkoPan(userId: string, panNumber: string, fullName: string) {
        if (!panNumber || !fullName) {
            throw new BadRequestError('PAN number and full name are required');
        }

        // TODO: Integrate with Eko API
        // For now, mock a successful verification
        logger.info(`[Eko Integration] Verifying PAN: ${panNumber} for user ${userId}`);

        return {
            success: true,
            message: 'PAN verified successfully',
            data: {
                pan_number: panNumber,
                full_name: fullName,
                verification_id: `eko_pan_${Date.now()}`
            }
        };
    }

    async verifyEkoBank(userId: string, accountNumber: string, ifscCode: string) {
        if (!accountNumber || !ifscCode) {
            throw new BadRequestError('Account number and IFSC code are required');
        }

        // TODO: Integrate with Eko API (Penny Drop)
        // For now, mock a successful verification
        logger.info(`[Eko Integration] Verifying Bank: ${accountNumber} (IFSC: ${ifscCode}) for user ${userId}`);

        return {
            success: true,
            message: 'Bank verification successful (Penny Drop)',
            data: {
                account_number: accountNumber,
                ifsc_code: ifscCode,
                verification_id: `eko_bank_${Date.now()}`
            }
        };
    }
}
