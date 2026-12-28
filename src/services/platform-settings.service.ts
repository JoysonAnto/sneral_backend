import prisma from '../config/database';
import logger from '../utils/logger';

/**
 * Keys stored in platform_settings table
 */
export const SETTINGS_KEYS = {
    COMMISSION_RATE: 'commission_rate',       // e.g. "0.15" = 15%
    GST_RATE: 'gst_rate',                     // e.g. "0" = 0% (GST on platform commission)
    GST_ENABLED: 'gst_enabled',              // "true" | "false"
    GST_BORNE_BY: 'gst_borne_by',            // "PLATFORM" | "PARTNER"
    CUSTOMER_GST_ENABLED: 'customer_gst_enabled', // "true" | "false"
    CUSTOMER_GST_RATE: 'customer_gst_rate',       // e.g. "0" = 0% (Customer order GST)
    TDS_ENABLED: 'tds_enabled',                   // "true" | "false"
    TDS_RATE: 'tds_rate',                         // e.g. "0" = 0% (Partner payout TDS)
    TDS_THRESHOLD: 'tds_threshold',               // e.g. "0" = minimum partner payout before TDS applies
    COMMISSION_LABEL: 'commission_label',     // Display label, e.g. "Platform Commission"
    GST_LABEL: 'gst_label',                  // Display label, e.g. "GST (0% - Not Configured)"
    PLATFORM_FEE_CASHFREE: 'platform_fee_cashfree',
    PLATFORM_FEE_RAZORPAY: 'platform_fee_razorpay',
    PLATFORM_FEE_STRIPE: 'platform_fee_stripe',
    PLATFORM_FEE_WALLET: 'platform_fee_wallet',
    WALLET_PROMO_MAX_USAGE_PERCENT: 'wallet_promo_max_usage_percent', // e.g. "20" = max 20% of booking payable via promo/referral balance
    WALLET_CUSTOMER_KYC_REQUIRED: 'wallet_customer_kyc_required',     // "true" | "false" (RBI KYC gate for customer add/withdraw)
    BOOKING_ADVANCE_PERCENT: 'booking_advance_percent',               // e.g. "30" = 30% upfront advance part-payment
    PARTNER_CANCEL_BLOCK_DISTANCE_KM: 'partner_cancel_block_distance_km', // e.g. "1" = block non-emergency cancel inside 1 km
} as const;

const DEFAULTS: Record<string, string> = {
    [SETTINGS_KEYS.COMMISSION_RATE]: '0.15',
    [SETTINGS_KEYS.GST_RATE]: '0',
    [SETTINGS_KEYS.GST_ENABLED]: 'false',
    [SETTINGS_KEYS.GST_BORNE_BY]: 'PLATFORM',
    [SETTINGS_KEYS.CUSTOMER_GST_ENABLED]: 'false',
    [SETTINGS_KEYS.CUSTOMER_GST_RATE]: '0',
    [SETTINGS_KEYS.TDS_ENABLED]: 'false',
    [SETTINGS_KEYS.TDS_RATE]: '0',
    [SETTINGS_KEYS.TDS_THRESHOLD]: '0',
    [SETTINGS_KEYS.COMMISSION_LABEL]: 'Platform Commission (15%)',
    [SETTINGS_KEYS.GST_LABEL]: 'GST (0% - Not Configured)',
    [SETTINGS_KEYS.PLATFORM_FEE_CASHFREE]: '15',
    [SETTINGS_KEYS.PLATFORM_FEE_RAZORPAY]: '15',
    [SETTINGS_KEYS.PLATFORM_FEE_STRIPE]: '15',
    [SETTINGS_KEYS.PLATFORM_FEE_WALLET]: '0',
    [SETTINGS_KEYS.WALLET_PROMO_MAX_USAGE_PERCENT]: '20',
    [SETTINGS_KEYS.WALLET_CUSTOMER_KYC_REQUIRED]: 'true',
    [SETTINGS_KEYS.BOOKING_ADVANCE_PERCENT]: '30',
    [SETTINGS_KEYS.PARTNER_CANCEL_BLOCK_DISTANCE_KM]: '1',
};

export class PlatformSettingsService {

    /**
     * Get all platform settings as a key-value map
     */
    async getAllSettings(): Promise<Record<string, string>> {
        const rows = await prisma.platformSettings.findMany();
        const map: Record<string, string> = { ...DEFAULTS };
        rows.forEach(r => { map[r.key] = r.value; });
        return map;
    }

    /**
     * Get a single numeric setting (returns default if not set)
     */
    async getNumeric(key: string): Promise<number> {
        const row = await prisma.platformSettings.findUnique({ where: { key } });
        const val = row ? row.value : DEFAULTS[key] ?? '0';
        return parseFloat(val);
    }

    /**
     * Get a boolean setting
     */
    async getBool(key: string): Promise<boolean> {
        const row = await prisma.platformSettings.findUnique({ where: { key } });
        const val = row ? row.value : DEFAULTS[key] ?? 'true';
        return val === 'true';
    }

    /**
     * Get configured partner cancellation geofence distance (in km, default 1 km)
     */
    async getPartnerCancelBlockDistanceKm(): Promise<number> {
        const val = await this.getNumeric(SETTINGS_KEYS.PARTNER_CANCEL_BLOCK_DISTANCE_KM);
        if (!Number.isFinite(val) || val < 0) return 1.0;
        return Math.min(50, val);
    }

    /**
     * Get the complete commission, tax/GST, TDS and booking advance configuration
     */
    async getEarningsConfig(): Promise<{
        commissionRate: number;
        partnerShareRate: number;
        gstRate: number;
        gstEnabled: boolean;
        gstBorneBy: 'PLATFORM' | 'PARTNER';
        customerGstEnabled: boolean;
        customerGstRate: number;
        tdsEnabled: boolean;
        tdsRate: number;
        tdsThreshold: number;
        bookingAdvancePercent: number;
    }> {
        const all = await this.getAllSettings();
        const parseNum = (key: string, fallback = 0) => {
            const parsed = parseFloat(all[key] ?? '');
            return Number.isFinite(parsed) ? parsed : fallback;
        };
        const commissionRate = Math.min(1, Math.max(0, parseNum(SETTINGS_KEYS.COMMISSION_RATE, 0.15)));
        const gstEnabled = all[SETTINGS_KEYS.GST_ENABLED] === 'true';
        const gstRate = gstEnabled ? Math.min(1, Math.max(0, parseNum(SETTINGS_KEYS.GST_RATE, 0))) : 0;
        const gstBorneBy = all[SETTINGS_KEYS.GST_BORNE_BY] === 'PARTNER' ? 'PARTNER' : 'PLATFORM';
        const customerGstEnabled = all[SETTINGS_KEYS.CUSTOMER_GST_ENABLED] === 'true';
        const customerGstRate = customerGstEnabled ? Math.min(1, Math.max(0, parseNum(SETTINGS_KEYS.CUSTOMER_GST_RATE, 0))) : 0;
        const tdsEnabled = all[SETTINGS_KEYS.TDS_ENABLED] === 'true';
        const tdsRate = tdsEnabled ? Math.min(1, Math.max(0, parseNum(SETTINGS_KEYS.TDS_RATE, 0))) : 0;
        const tdsThreshold = Math.max(0, parseNum(SETTINGS_KEYS.TDS_THRESHOLD, 0));
        const bookingAdvancePercent = Math.min(100, Math.max(0, parseNum(SETTINGS_KEYS.BOOKING_ADVANCE_PERCENT, 30)));

        return {
            commissionRate,
            partnerShareRate: parseFloat((1 - commissionRate).toFixed(4)),
            gstRate,
            gstEnabled,
            gstBorneBy,
            customerGstEnabled,
            customerGstRate,
            tdsEnabled,
            tdsRate,
            tdsThreshold,
            bookingAdvancePercent,
        };
    }

    /**
     * Upsert a single setting
     */
    async upsertSetting(key: string, value: string, updatedBy: string, description?: string) {
        return prisma.platformSettings.upsert({
            where: { key },
            create: { key, value, description, updated_by: updatedBy },
            update: { value, description, updated_by: updatedBy },
        });
    }

    /**
     * Bulk update settings — used by admin panel
     */
    async updateSettings(
        updates: { key: string; value: string; description?: string }[],
        updatedBy: string
    ) {
        const results = await Promise.all(
            updates.map(u => this.upsertSetting(u.key, u.value, updatedBy, u.description))
        );
        logger.info(`Platform settings updated by ${updatedBy}: ${updates.map(u => u.key).join(', ')}`);
        return results;
    }

    /**
     * Seed defaults into DB if not already present (called on server boot)
     */
    async seedDefaults() {
        const existingRows = await prisma.platformSettings.findMany({
            select: { key: true, updated_by: true, value: true },
        });
        const existing = new Set(existingRows.map(r => r.key));
        const rowMap = new Map(existingRows.map(r => [r.key, r]));

        const toCreate = Object.entries(DEFAULTS)
            .filter(([key]) => !existing.has(key))
            .map(([key, value]) => ({
                id: require('crypto').randomUUID(),
                key,
                value,
                description: `Default ${key.replace(/_/g, ' ')}`,
                updated_by: 'system',
            }));

        if (toCreate.length > 0) {
            await prisma.platformSettings.createMany({ data: toCreate });
            logger.info(`Seeded ${toCreate.length} default platform settings`);
        }

        // One-time safe migration: turn off system-seeded GST defaults unless explicitly saved by a human Admin
        if (!existing.has('tax_defaults_v2_migrated')) {
            const gstEnabledRow = rowMap.get(SETTINGS_KEYS.GST_ENABLED);
            const gstRateRow = rowMap.get(SETTINGS_KEYS.GST_RATE);
            const gstLabelRow = rowMap.get(SETTINGS_KEYS.GST_LABEL);

            const isSystemOwned = (row?: { updated_by: string | null }) =>
                !row || !row.updated_by || row.updated_by === 'system';

            if (isSystemOwned(gstEnabledRow) && gstEnabledRow?.value === 'true') {
                await this.upsertSetting(SETTINGS_KEYS.GST_ENABLED, 'false', 'system', 'GST disabled by default until legal configuration');
            }
            if (isSystemOwned(gstRateRow) && (gstRateRow?.value === '0.18' || gstRateRow?.value === '0.180')) {
                await this.upsertSetting(SETTINGS_KEYS.GST_RATE, '0', 'system', 'GST rate reset to 0% until configured');
            }
            if (isSystemOwned(gstLabelRow) && gstLabelRow?.value?.includes('18%')) {
                await this.upsertSetting(SETTINGS_KEYS.GST_LABEL, 'GST (0% - Not Configured)', 'system', 'Default GST label');
            }

            await this.upsertSetting('tax_defaults_v2_migrated', 'true', 'system', 'Migrated default tax configuration to OFF (0%)');
        }
    }
}
