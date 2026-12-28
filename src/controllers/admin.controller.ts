import { Request, Response, NextFunction } from 'express';
import { AdminService } from '../services/admin.service';
import { KYCService } from '../services/kyc.service';
import { successResponse } from '../utils/response';

export class AdminController {
    private adminService: AdminService;
    private kycService: KYCService;

    constructor() {
        this.adminService = new AdminService();
        this.kycService = new KYCService();
    }

    getDashboardStats = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const stats = await this.adminService.getDashboardStats();
            res.json(successResponse(stats, 'Dashboard statistics retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    generateReport = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { type, startDate, endDate } = req.query;
            const report = await this.adminService.generateReport(
                type as string,
                startDate as string,
                endDate as string
            );
            res.json(successResponse(report, 'Report generated successfully'));
        } catch (error) {
            next(error);
        }
    };

    getPendingPartners = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const partners = await this.adminService.getPendingPartners();
            res.json(successResponse(partners, 'Pending partners retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    approvePartner = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { id } = req.params;
            const result = await this.kycService.verifyKYC(id, 'APPROVED', undefined, req.user!.userId);
            res.json(successResponse(result, 'Partner approved successfully'));
        } catch (error) {
            next(error);
        }
    };

    rejectPartner = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { id } = req.params;
            const { reason } = req.body;
            const result = await this.kycService.verifyKYC(id, 'REJECTED', reason, req.user!.userId);
            res.json(successResponse(result, 'Partner rejected successfully'));
        } catch (error) {
            next(error);
        }
    };

    requestAction = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { id } = req.params;
            const { reason } = req.body;
            const result = await this.kycService.verifyKYC(id, 'ACTION_REQUIRED', reason, req.user!.userId);
            res.json(successResponse(result, 'Action request sent successfully'));
        } catch (error) {
            next(error);
        }
    };

    verifyPartnerCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { id } = req.params;
            const { action, status, categoryId, reason } = req.body;
            const normalizedStatus = String(action || status || 'APPROVED').toUpperCase() as
                | 'APPROVED'
                | 'REJECTED'
                | 'ACTION_REQUIRED';
            if (!['APPROVED', 'REJECTED', 'ACTION_REQUIRED'].includes(normalizedStatus)) {
                res.status(400).json({ success: false, message: 'Invalid action; must be APPROVED, REJECTED, or ACTION_REQUIRED' });
                return;
            }
            const result = await this.kycService.verifyPartnerCategory(
                id,
                normalizedStatus,
                categoryId,
                reason,
                req.user!.userId
            );
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    togglePartnerStatus = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { id } = req.params;
            const { type, isActive, status, remarks } = req.body;
            if (status) {
                const { PartnerService } = await import('../services/partner.service');
                const result = await new PartnerService().updatePartnerStatus(id, status, remarks, req.user?.userId);
                res.json(successResponse(result, result.message));
                return;
            }
            const result = await this.adminService.togglePartnerStatus(id, type, isActive);
            res.json(successResponse(result, `Partner ${isActive ? 'activated' : 'deactivated'} successfully`));
        } catch (error) {
            next(error);
        }
    };

    createCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const category = await this.adminService.createCategory(req.body);
            res.status(201).json(successResponse(category, 'Category created successfully'));
        } catch (error) {
            next(error);
        }
    };

    updateCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const category = await this.adminService.updateCategory(req.params.id, req.body);
            res.json(successResponse(category, 'Category updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    assignPartnerCategory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { partnerId, categoryId, partnerType, assignAllServices } = req.body;
            const result = await this.adminService.assignPartnerCategory(
                partnerId,
                partnerType || 'SERVICE',
                categoryId,
                assignAllServices === true
            );
            res.json(successResponse(result, 'Partner category assigned successfully'));
        } catch (error) {
            next(error);
        }
    };

    getPlatformSettings = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const { PlatformSettingsService } = await import('../services/platform-settings.service');
            const settings = await new PlatformSettingsService().getAllSettings();
            res.json(successResponse(settings, 'Platform settings retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    updatePlatformSettings = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const {
                commission_rate,
                gst_rate,
                gst_enabled,
                gst_borne_by,
                customer_gst_enabled,
                customer_gst_rate,
                tds_enabled,
                tds_rate,
                tds_threshold,
                booking_advance_percent,
                platform_fee_cashfree,
                platform_fee_razorpay,
                platform_fee_stripe,
                platform_fee_wallet,
                wallet_promo_max_usage_percent,
                wallet_customer_kyc_required,
                partner_cancel_block_distance_km,
            } = req.body;

            const updates: { key: string; value: string; description?: string }[] = [];

            if (commission_rate !== undefined) {
                const rate = parseFloat(commission_rate);
                if (isNaN(rate) || rate < 0 || rate > 1) {
                    res.status(400).json({ success: false, message: 'commission_rate must be between 0 and 1 (e.g., 0.15 for 15%)' });
                    return;
                }
                updates.push({ key: 'commission_rate', value: rate.toString(), description: `Platform Commission (${(rate * 100).toFixed(1)}%)` });
                updates.push({ key: 'commission_label', value: `Platform Commission (${(rate * 100).toFixed(1)}%)` });
            }

            if (gst_rate !== undefined) {
                const rate = parseFloat(gst_rate);
                if (isNaN(rate) || rate < 0 || rate > 1) {
                    res.status(400).json({ success: false, message: 'gst_rate must be between 0 and 1 (e.g., 0.18 for 18%)' });
                    return;
                }
                updates.push({ key: 'gst_rate', value: rate.toString(), description: `GST on Platform Commission (${(rate * 100).toFixed(1)}%)` });
                updates.push({ key: 'gst_label', value: `GST (${(rate * 100).toFixed(1)}%)` });
            }

            if (gst_enabled !== undefined) {
                updates.push({
                    key: 'gst_enabled',
                    value: String(gst_enabled === true || gst_enabled === 'true'),
                    description: 'Enable GST on Platform Commission',
                });
            }

            if (gst_borne_by !== undefined) {
                const mode = String(gst_borne_by).toUpperCase() === 'PARTNER' ? 'PARTNER' : 'PLATFORM';
                updates.push({
                    key: 'gst_borne_by',
                    value: mode,
                    description: 'Who bears GST on platform commission (PLATFORM absorbs vs PARTNER deduction)',
                });
            }

            if (customer_gst_enabled !== undefined) {
                updates.push({
                    key: 'customer_gst_enabled',
                    value: String(customer_gst_enabled === true || customer_gst_enabled === 'true'),
                    description: 'Enable Customer-facing GST on booking invoice',
                });
            }

            if (customer_gst_rate !== undefined) {
                const rate = parseFloat(customer_gst_rate);
                if (isNaN(rate) || rate < 0 || rate > 1) {
                    res.status(400).json({ success: false, message: 'customer_gst_rate must be between 0 and 1 (e.g., 0.18 for 18%)' });
                    return;
                }
                updates.push({
                    key: 'customer_gst_rate',
                    value: rate.toString(),
                    description: `Customer Order GST (${(rate * 100).toFixed(1)}%)`,
                });
            }

            if (tds_enabled !== undefined) {
                updates.push({
                    key: 'tds_enabled',
                    value: String(tds_enabled === true || tds_enabled === 'true'),
                    description: 'Enable TDS deduction on partner payouts',
                });
            }

            if (tds_rate !== undefined) {
                const rate = parseFloat(tds_rate);
                if (isNaN(rate) || rate < 0 || rate > 1) {
                    res.status(400).json({ success: false, message: 'tds_rate must be between 0 and 1 (e.g., 0.01 for 1%)' });
                    return;
                }
                updates.push({
                    key: 'tds_rate',
                    value: rate.toString(),
                    description: `Partner Payout TDS (${(rate * 100).toFixed(2)}%)`,
                });
            }

            if (tds_threshold !== undefined) {
                const threshold = parseFloat(tds_threshold);
                if (isNaN(threshold) || threshold < 0) {
                    res.status(400).json({ success: false, message: 'tds_threshold must be >= 0' });
                    return;
                }
                updates.push({
                    key: 'tds_threshold',
                    value: threshold.toString(),
                    description: `Minimum payout threshold for TDS (₹${threshold})`,
                });
            }

            if (booking_advance_percent !== undefined) {
                const pct = parseFloat(booking_advance_percent);
                if (isNaN(pct) || pct < 1 || pct > 100) {
                    res.status(400).json({ success: false, message: 'booking_advance_percent must be between 1 and 100' });
                    return;
                }
                updates.push({
                    key: 'booking_advance_percent',
                    value: pct.toString(),
                    description: `Upfront online booking advance percentage (${pct}%)`,
                });
            }

            const feeInputs: [string, any][] = [
                ['platform_fee_cashfree', platform_fee_cashfree],
                ['platform_fee_razorpay', platform_fee_razorpay],
                ['platform_fee_stripe', platform_fee_stripe],
                ['platform_fee_wallet', platform_fee_wallet],
            ];
            for (const [feeKey, rawFee] of feeInputs) {
                if (rawFee !== undefined) {
                    const feeVal = parseFloat(rawFee);
                    if (isNaN(feeVal) || feeVal < 0) {
                        res.status(400).json({ success: false, message: `${feeKey} must be >= 0` });
                        return;
                    }
                    updates.push({ key: feeKey, value: feeVal.toString(), description: `Gateway fee for ${feeKey}` });
                }
            }

            if (wallet_promo_max_usage_percent !== undefined) {
                const pct = parseFloat(wallet_promo_max_usage_percent);
                if (isNaN(pct) || pct < 0 || pct > 100) {
                    res.status(400).json({ success: false, message: 'wallet_promo_max_usage_percent must be between 0 and 100' });
                    return;
                }
                updates.push({
                    key: 'wallet_promo_max_usage_percent',
                    value: pct.toString(),
                    description: `Max promo/referral wallet balance usable per booking (${pct}%)`,
                });
            }

            if (wallet_customer_kyc_required !== undefined) {
                updates.push({
                    key: 'wallet_customer_kyc_required',
                    value: String(wallet_customer_kyc_required === true || wallet_customer_kyc_required === 'true'),
                    description: 'Require RBI KYC verification before customer wallet top-up and withdrawal',
                });
            }

            if (partner_cancel_block_distance_km !== undefined) {
                const km = parseFloat(partner_cancel_block_distance_km);
                if (isNaN(km) || km < 0 || km > 50) {
                    res.status(400).json({ success: false, message: 'partner_cancel_block_distance_km must be between 0 and 50 km' });
                    return;
                }
                updates.push({
                    key: 'partner_cancel_block_distance_km',
                    value: km.toString(),
                    description: `Partner non-emergency cancellation block distance (${km} km)`,
                });
            }

            if (updates.length === 0) {
                res.status(400).json({ success: false, message: 'No valid settings provided to update' });
                return;
            }

            const { PlatformSettingsService } = await import('../services/platform-settings.service');
            const result = await new PlatformSettingsService().updateSettings(updates, req.user!.userId);
            res.json(successResponse(result, 'Platform settings updated successfully'));
        } catch (error) {
            next(error);
        }
    };
}

