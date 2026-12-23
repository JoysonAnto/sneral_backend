/**
 * Pure helpers for Partner work-category verification, partial approval, and
 * automatic restoration when reverting to already-approved categories.
 */

export type VerificationState = 'APPROVED' | 'PARTIAL_PENDING' | 'REVERIFICATION_REQUIRED' | 'PENDING_ONBOARDING';

export interface PartnerVerificationSnapshot {
    category_id?: string | null;
    skill_categories?: string[] | null;
    approved_categories?: string[] | null;
    pending_categories?: string[] | null;
    identity_kyc_approved?: boolean | null;
    kyc_status?: string | null;
    availability_status?: string | null;
    availability_before_category_lock?: string | null;
}

export interface CategoryVerificationTransition {
    normalizedSelected: string[];
    approvedCategories: string[];
    activeApprovedCategories: string[];
    pendingCategories: string[];
    primaryCategoryId: string | null;
    nextKycStatus: string;
    nextAvailabilityStatus: string;
    nextAvailabilityBeforeLock: string | null;
    categoryVerificationStatus: VerificationState;
    identityKycApproved: boolean;
    clearRejectionReason: boolean;
    restoredFromAccidentalChange: boolean;
    requiresReverification: boolean;
}

export function dedupeIds(ids: Array<string | null | undefined>): string[] {
    return Array.from(new Set(ids.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)));
}

/**
 * Returns the effective list of approved category IDs for a ServicePartner.
 * Falls back to legacy `category_id` / `skill_categories` ONLY when `approved_categories`
 * has not been backfilled yet and the partner is currently `APPROVED`.
 */
export function getEffectiveApprovedCategories(sp: PartnerVerificationSnapshot | null | undefined): string[] {
    if (!sp) return [];
    const stored = dedupeIds(sp.approved_categories || []);
    if (stored.length > 0) return stored;
    if (sp.kyc_status === 'APPROVED' && !sp.identity_kyc_approved) {
        return dedupeIds([sp.category_id, ...(sp.skill_categories || [])]);
    }
    return [];
}

/**
 * Returns the categories currently active for incoming orders (selected AND approved).
 */
export function getActiveApprovedCategories(sp: PartnerVerificationSnapshot | null | undefined): string[] {
    if (!sp) return [];
    const approved = getEffectiveApprovedCategories(sp);
    const approvedSet = new Set(approved);
    const selected = dedupeIds([sp.category_id, ...(sp.skill_categories || [])]);
    if (selected.length === 0) return approved;
    return selected.filter(id => approvedSet.has(id));
}

export function getCategoryVerificationStatus(sp: PartnerVerificationSnapshot | null | undefined): VerificationState {
    if (!sp) return 'PENDING_ONBOARDING';
    const isIdentityApproved = Boolean(sp.identity_kyc_approved) || sp.kyc_status === 'APPROVED';
    if (!isIdentityApproved) return 'PENDING_ONBOARDING';

    const pending = dedupeIds(sp.pending_categories || []);
    const activeApproved = getActiveApprovedCategories(sp);

    if (pending.length === 0 && sp.kyc_status === 'APPROVED') return 'APPROVED';
    if (activeApproved.length > 0 && pending.length > 0 && sp.kyc_status === 'APPROVED') return 'PARTIAL_PENDING';
    if (activeApproved.length === 0 && pending.length > 0) return 'REVERIFICATION_REQUIRED';
    return sp.kyc_status === 'APPROVED' ? 'APPROVED' : 'REVERIFICATION_REQUIRED';
}

/**
 * Computes the exact state transition when a ServicePartner updates their selected skill categories.
 */
export function computeCategoryVerificationTransition(
    selectedRaw: Array<string | null | undefined>,
    sp: PartnerVerificationSnapshot
): CategoryVerificationTransition {
    const normalizedSelected = dedupeIds(selectedRaw);
    const currentStatus = String(sp.kyc_status || 'PENDING').toUpperCase();
    const currentAvailability = String(sp.availability_status || 'OFFLINE').toUpperCase();
    const previousLockAvailability = sp.availability_before_category_lock
        ? String(sp.availability_before_category_lock).toUpperCase()
        : null;

    // Treat already-approved partners without the new column backfilled yet as identity-approved
    const identityKycApproved = Boolean(sp.identity_kyc_approved) || currentStatus === 'APPROVED';
    const approvedCategories = identityKycApproved ? getEffectiveApprovedCategories(sp) : [];
    const approvedSet = new Set(approvedCategories);

    const activeApprovedCategories = normalizedSelected.filter(id => approvedSet.has(id));
    const pendingCategories = normalizedSelected.filter(id => !approvedSet.has(id));

    // Case 1: Initial onboarding KYC has not been approved yet
    if (!identityKycApproved) {
        return {
            normalizedSelected,
            approvedCategories: [],
            activeApprovedCategories: [],
            pendingCategories: normalizedSelected,
            primaryCategoryId: normalizedSelected[0] || sp.category_id || null,
            nextKycStatus: currentStatus,
            nextAvailabilityStatus: currentAvailability,
            nextAvailabilityBeforeLock: null,
            categoryVerificationStatus: 'PENDING_ONBOARDING',
            identityKycApproved: false,
            clearRejectionReason: false,
            restoredFromAccidentalChange: false,
            requiresReverification: normalizedSelected.length > 0,
        };
    }

    const hadPendingBefore = dedupeIds(sp.pending_categories || []).length > 0 || currentStatus === 'PENDING_VERIFICATION' || currentStatus === 'ACTION_REQUIRED';

    // Case 2: All selected categories are already approved (or partner reverted accidental change back to approved category)
    if (pendingCategories.length === 0 && activeApprovedCategories.length > 0) {
        const shouldRestoreOnline = previousLockAvailability === 'AVAILABLE';
        const nextAvailabilityStatus = shouldRestoreOnline ? 'AVAILABLE' : currentAvailability;
        const restoredFromAccidentalChange =
            hadPendingBefore && (currentStatus !== 'APPROVED' || Boolean(previousLockAvailability) || dedupeIds(sp.pending_categories || []).length > 0);

        return {
            normalizedSelected,
            approvedCategories,
            activeApprovedCategories,
            pendingCategories: [],
            primaryCategoryId: activeApprovedCategories[0],
            nextKycStatus: 'APPROVED',
            nextAvailabilityStatus,
            nextAvailabilityBeforeLock: null,
            categoryVerificationStatus: 'APPROVED',
            identityKycApproved: true,
            clearRejectionReason: true,
            restoredFromAccidentalChange,
            requiresReverification: false,
        };
    }

    // Case 3: Partial pending — keeps existing approved category active, isolates only the newly added category
    if (activeApprovedCategories.length > 0 && pendingCategories.length > 0) {
        const shouldRestoreOnline = previousLockAvailability === 'AVAILABLE';
        return {
            normalizedSelected,
            approvedCategories,
            activeApprovedCategories,
            pendingCategories,
            primaryCategoryId: activeApprovedCategories[0],
            nextKycStatus: 'APPROVED',
            nextAvailabilityStatus: shouldRestoreOnline ? 'AVAILABLE' : currentAvailability,
            nextAvailabilityBeforeLock: null,
            categoryVerificationStatus: 'PARTIAL_PENDING',
            identityKycApproved: true,
            clearRejectionReason: false,
            restoredFromAccidentalChange: hadPendingBefore && currentStatus !== 'APPROVED',
            requiresReverification: true,
        };
    }

    // Case 4: Full re-verification lock — zero approved categories remain selected
    const savedBeforeLock =
        previousLockAvailability ||
        (currentAvailability === 'AVAILABLE' || currentAvailability === 'BUSY' ? currentAvailability : 'OFFLINE');

    return {
        normalizedSelected,
        approvedCategories,
        activeApprovedCategories: [],
        pendingCategories,
        primaryCategoryId: normalizedSelected[0] || sp.category_id || null,
        nextKycStatus: 'PENDING_VERIFICATION',
        nextAvailabilityStatus: 'OFFLINE',
        nextAvailabilityBeforeLock: savedBeforeLock,
        categoryVerificationStatus: 'REVERIFICATION_REQUIRED',
        identityKycApproved: true,
        clearRejectionReason: false,
        restoredFromAccidentalChange: false,
        requiresReverification: true,
    };
}
