/**
 * Shared financial, tax (GST/TDS), commission (15%/85%), and multi-shift duration helpers
 * used across BookingService, WalletService, ServiceService, and PartnerService.
 */

export interface EarningsConfig {
    commissionRate: number;        // e.g. 0.15 (15% platform share)
    partnerShareRate: number;      // e.g. 0.85 (85% partner share)
    gstRate: number;               // GST on platform commission (0 when disabled)
    gstEnabled: boolean;
    gstBorneBy: 'PLATFORM' | 'PARTNER';
    customerGstEnabled: boolean;
    customerGstRate: number;       // Customer-facing GST on booking subtotal (0 when disabled)
    tdsEnabled: boolean;
    tdsRate: number;               // TDS on partner payout (0 when disabled)
    tdsThreshold: number;
    bookingAdvancePercent: number; // e.g. 30 (30% advance, 70% remaining)
}

export const DEFAULT_EARNINGS_CONFIG: EarningsConfig = {
    commissionRate: 0.15,
    partnerShareRate: 0.85,
    gstRate: 0,
    gstEnabled: false,
    gstBorneBy: 'PLATFORM',
    customerGstEnabled: false,
    customerGstRate: 0,
    tdsEnabled: false,
    tdsRate: 0,
    tdsThreshold: 0,
    bookingAdvancePercent: 30,
};

export const round2 = (n: number): number => parseFloat((Number(n) || 0).toFixed(2));

export interface SplitCalculationInput {
    totalAmount: number;
    materialCost?: number;
    customerGstAmount?: number;
    commissionRateOverride?: number;
    businessPartnerSplitRate?: number;
    config: EarningsConfig;
}

export interface SplitCalculationResult {
    customerPaid: number;
    customerGstAmount: number;
    preTaxOrderValue: number;
    materialCost: number;
    commissionableAmount: number;
    platformCommissionRate: number;
    platformCommission: number;
    gstOnCommission: number;
    gstBorneBy: 'PLATFORM' | 'PARTNER';
    totalPlatformDeduction: number;
    partnerPool: number;
    businessPartnerShare: number;
    servicePartnerGross: number;
    tdsRate: number;
    tdsAmount: number;
    partnerShareRate: number;
    partnerNetEarning: number;
}

/**
 * Computes exact settlement split between Platform, Agency (if any), and Service Partner.
 */
export function calculateEarningsSplit(input: SplitCalculationInput): SplitCalculationResult {
    const { config } = input;
    const customerPaid = round2(Math.max(0, Number(input.totalAmount || 0)));
    const customerGstAmount = round2(Math.max(0, Number(input.customerGstAmount || 0)));
    const preTaxOrderValue = round2(Math.max(0, customerPaid - customerGstAmount));
    const materialCost = round2(Math.max(0, Number(input.materialCost || 0)));
    const commissionableAmount = round2(Math.max(0, preTaxOrderValue - materialCost));

    const platformCommissionRate =
        input.commissionRateOverride !== undefined && Number.isFinite(input.commissionRateOverride)
            ? Math.min(1, Math.max(0, input.commissionRateOverride))
            : config.commissionRate;

    const platformCommission = round2(commissionableAmount * platformCommissionRate);
    const gstOnCommission = config.gstEnabled
        ? round2(platformCommission * config.gstRate)
        : 0;

    const gstDeductionFromPool = config.gstBorneBy === 'PARTNER' ? gstOnCommission : 0;
    const totalPlatformDeduction = round2(platformCommission + gstDeductionFromPool);
    const partnerPool = round2(Math.max(0, preTaxOrderValue - totalPlatformDeduction));

    const bpSplit =
        input.businessPartnerSplitRate !== undefined && Number.isFinite(input.businessPartnerSplitRate)
            ? Math.min(1, Math.max(0, input.businessPartnerSplitRate))
            : 0;
    const businessPartnerShare = bpSplit > 0 ? round2(partnerPool * bpSplit) : 0;
    const servicePartnerGross = round2(Math.max(0, partnerPool - businessPartnerShare));

    const tdsApplies = config.tdsEnabled && config.tdsRate > 0 && servicePartnerGross >= config.tdsThreshold;
    const tdsRate = tdsApplies ? config.tdsRate : 0;
    const tdsAmount = tdsApplies ? round2(servicePartnerGross * tdsRate) : 0;
    const partnerNetEarning = round2(Math.max(0, servicePartnerGross - tdsAmount));

    return {
        customerPaid,
        customerGstAmount,
        preTaxOrderValue,
        materialCost,
        commissionableAmount,
        platformCommissionRate,
        platformCommission,
        gstOnCommission,
        gstBorneBy: config.gstBorneBy,
        totalPlatformDeduction,
        partnerPool,
        businessPartnerShare,
        servicePartnerGross,
        tdsRate,
        tdsAmount,
        partnerShareRate: round2(1 - platformCommissionRate),
        partnerNetEarning,
    };
}

export function formatDurationHoursAndMinutes(totalMinutes: number | null | undefined): {
    minutes: number;
    hours: number;
    formatted: string;
} {
    const mins = Math.max(0, Math.round(Number(totalMinutes || 0)));
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    const formatted =
        hrs > 0
            ? remMins > 0
                ? `${hrs} hr${hrs > 1 ? 's' : ''} ${remMins} min${remMins > 1 ? 's' : ''}`
                : `${hrs} hr${hrs > 1 ? 's' : ''}`
            : `${remMins} min${remMins === 1 ? '' : 's'}`;
    return {
        minutes: mins,
        hours: round2(mins / 60),
        formatted,
    };
}

/**
 * Produces normalized Customer & Partner financial fields for Booking responses and Invoices.
 */
export function buildNormalizedBookingFinancials(booking: any, config: EarningsConfig) {
    const totalAmount = round2(booking?.total_amount ?? booking?.totalAmount ?? 0);
    const extraHours = round2(booking?.extra_hours ?? booking?.extraHours ?? 0);
    const extraHoursAmount = round2(booking?.extra_hours_amount ?? booking?.extraHoursAmount ?? 0);
    const materialCost = round2(booking?.material_cost ?? booking?.materialCost ?? 0);
    const overtimeCharge = round2(booking?.overtime_charge ?? booking?.overtimeCharge ?? 0);
    const discountAmount = round2(
        Number(booking?.discount_amount ?? booking?.discountAmount ?? 0) +
        Number(booking?.wallet_promo_discount ?? booking?.walletPromoDiscount ?? 0)
    );
    const customerGstAmount = round2(booking?.customer_gst_amount ?? booking?.customerGstAmount ?? 0);

    // Base service charge before add-on hours, materials, overtime, and customer tax (reversing discounts for pre-discount display)
    const preDiscountTotal = round2(totalAmount + discountAmount);
    const baseServiceAmount = round2(
        Math.max(0, preDiscountTotal - extraHoursAmount - materialCost - overtimeCharge - customerGstAmount)
    );

    const estimatedDurationMinutes = Math.max(0, Math.round(Number(booking?.estimated_duration ?? booking?.estimatedDuration ?? 60)));
    const bookedMinutes = Math.max(0, Math.round(estimatedDurationMinutes - extraHours * 60));
    const bookedHours = round2(bookedMinutes / 60);
    const totalHours = round2(estimatedDurationMinutes / 60);
    const actualDurationMinutes =
        booking?.actual_duration !== null && booking?.actual_duration !== undefined
            ? Math.max(0, Math.round(Number(booking.actual_duration)))
            : null;
    const actualDurationInfo = formatDurationHoursAndMinutes(actualDurationMinutes ?? estimatedDurationMinutes);

    const isSettled = booking?.status === 'COMPLETED' || booking?.status === 'RATED';
    const hasSettledCommission = isSettled && Number(booking?.commission_amount || 0) > 0;

    let split: SplitCalculationResult;
    if (hasSettledCommission) {
        const settledPartnerNet = round2(Number(booking.commission_amount));
        const settledTds = round2(Number(booking.tds_amount || 0));
        const settledCommissionGst = round2(Number(booking.gst_amount || 0));
        const rateUsed =
            booking?.commission_rate_applied !== null && booking?.commission_rate_applied !== undefined
                ? Number(booking.commission_rate_applied)
                : config.commissionRate;
        const settledPlatformFee = round2(Number(booking.platform_fee || 0));
        const commissionable = round2(Math.max(0, totalAmount - customerGstAmount - materialCost));
        split = {
            customerPaid: totalAmount,
            customerGstAmount,
            preTaxOrderValue: round2(Math.max(0, totalAmount - customerGstAmount)),
            materialCost,
            commissionableAmount: commissionable,
            platformCommissionRate: rateUsed,
            platformCommission: round2(Math.max(0, settledPlatformFee - (config.gstBorneBy === 'PARTNER' ? settledCommissionGst : 0))),
            gstOnCommission: settledCommissionGst,
            gstBorneBy: config.gstBorneBy,
            totalPlatformDeduction: settledPlatformFee,
            partnerPool: round2(settledPartnerNet + settledTds),
            businessPartnerShare: 0,
            servicePartnerGross: round2(settledPartnerNet + settledTds),
            tdsRate: settledPartnerNet + settledTds > 0 ? round2(settledTds / (settledPartnerNet + settledTds)) : 0,
            tdsAmount: settledTds,
            partnerShareRate: round2(1 - rateUsed),
            partnerNetEarning: settledPartnerNet,
        };
    } else {
        split = calculateEarningsSplit({
            totalAmount,
            materialCost,
            customerGstAmount,
            commissionRateOverride: booking?.business_partner?.commission_rate,
            config,
        });
    }

    return {
        // Customer-facing summary (snake & camelCase parity, eliminating frontend ₹249/₹50/₹299 fallbacks)
        basePrice: baseServiceAmount,
        baseServiceAmount,
        tax: customerGstAmount,
        taxAmount: customerGstAmount,
        gstAmount: customerGstAmount,
        customerGstAmount,
        totalAmount,
        advanceAmount: round2(booking?.advance_amount ?? booking?.advanceAmount ?? 0),
        remainingAmount: round2(booking?.remaining_amount ?? booking?.remainingAmount ?? 0),
        discountAmount,
        materialCost,
        overtimeCharge,

        // Multi-shift & duration transparency
        bookedHours,
        extraHours,
        extraHoursAmount,
        totalHours,
        estimatedDuration: estimatedDurationMinutes,
        actualDuration: actualDurationMinutes,
        actualDurationMinutes,
        actualHoursFormatted: actualDurationMinutes !== null ? actualDurationInfo.formatted : null,

        // Partner earnings & settlement split (85% Partner / 15% Platform)
        platformCommissionRate: split.platformCommissionRate,
        platformCommissionAmount: split.platformCommission,
        platformFee: split.totalPlatformDeduction,
        gstOnCommission: split.gstOnCommission,
        gstBorneBy: split.gstBorneBy,
        businessPartnerShare: split.businessPartnerShare,
        partnerShareRate: split.partnerShareRate,
        tdsAmount: split.tdsAmount,
        tdsRate: split.tdsRate,
        partnerNetEarning: split.partnerNetEarning,
        partnerEarning: split.partnerNetEarning,
        commissionAmount: split.partnerNetEarning,
        deductions: [
            ...(split.platformCommission > 0
                ? [{ label: `Platform Commission (${round2(split.platformCommissionRate * 100)}%)`, rate: split.platformCommissionRate, amount: split.platformCommission }]
                : []),
            ...(split.gstBorneBy === 'PARTNER' && split.gstOnCommission > 0
                ? [{ label: 'GST on Commission', rate: config.gstRate, amount: split.gstOnCommission }]
                : []),
            ...(split.businessPartnerShare > 0
                ? [{ label: 'Agency Split', amount: split.businessPartnerShare }]
                : []),
            ...(split.tdsAmount > 0
                ? [{ label: `TDS Deduction (${round2(split.tdsRate * 100)}%)`, rate: split.tdsRate, amount: split.tdsAmount }]
                : []),
        ],
    };
}
