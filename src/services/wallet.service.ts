import prisma from '../config/database';
import { NotFoundError, BadRequestError, ForbiddenError } from '../utils/errors';
import logger from '../utils/logger';
import { CashfreeService } from './cashfree.service';
import { PlatformSettingsService, SETTINGS_KEYS } from './platform-settings.service';


interface AddMoneyData {
    amount: number;
    method: string;
}

interface WithdrawData {
    amount: number;
    bankAccountId?: string;
    payoutMethod?: 'UPI' | 'BANK';
    upiId?: string;
    accountHolderName?: string;
    accountNumber?: string;
    ifscCode?: string;
    bankName?: string;
}

export class WalletService {
    private settingsService = new PlatformSettingsService();
    private cashfreeService = new CashfreeService();

    private getAvailableWithdrawable(wallet: any): number {
        const promo = Math.max(0, Number(wallet?.promo_balance || 0));
        const rawBalance = Math.max(0, Number(wallet?.balance || 0));
        const withdrawableTotal = typeof wallet?.withdrawable_balance === 'number'
            ? Math.min(rawBalance, Math.max(0, wallet.withdrawable_balance))
            : Math.max(0, rawBalance - promo);
        return Math.max(0, parseFloat((withdrawableTotal - (wallet?.locked_balance || 0) - (wallet?.on_hold_balance || 0)).toFixed(2)));
    }

    async getPromoUsageConfig(): Promise<{ maxPromoPercent: number; kycRequired: boolean }> {
        const [pct, kycRequired] = await Promise.all([
            this.settingsService.getNumeric(SETTINGS_KEYS.WALLET_PROMO_MAX_USAGE_PERCENT),
            this.settingsService.getBool(SETTINGS_KEYS.WALLET_CUSTOMER_KYC_REQUIRED),
        ]);
        const clampedPct = isNaN(pct) ? 20 : Math.min(100, Math.max(0, pct));
        return { maxPromoPercent: clampedPct, kycRequired };
    }

    async getWalletBalance(userId: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                role: true,
                phone_number: true,
                kyc_status: true,
                kyc_pan_verified: true,
                kyc_aadhaar_verified: true,
                kyc_pan_last4: true,
                kyc_verified_name: true,
                kyc_verified_at: true,
            },
        });

        let wallet = await prisma.wallet.findUnique({
            where: { user_id: userId },
        });

        // Create wallet if doesn't exist
        if (!wallet) {
            const walletType = user?.role === 'SERVICE_PARTNER' || user?.role === 'BUSINESS_PARTNER' ? 'PROVIDER' : 'CUSTOMER';
            wallet = await prisma.wallet.create({
                data: {
                    user_id: userId,
                    balance: 0,
                    withdrawable_balance: 0,
                    promo_balance: 0,
                    locked_balance: 0,
                    on_hold_balance: 0,
                    pending_payout: 0,
                    type: walletType,
                } as any,
            });
        }

        const transactions = await prisma.transaction.findMany({
            where: { user_id: userId },
            take: 10,
            orderBy: { created_at: 'desc' },
        });

        // Calculate total earnings (sum of completed credits only)
        const totalEarnings = await prisma.transaction.aggregate({
            where: {
                user_id: userId,
                category: 'CREDIT',
                status: 'COMPLETED',
            },
            _sum: {
                amount: true
            }
        });

        const [{ maxPromoPercent, kycRequired }, earningsConfig] = await Promise.all([
            this.getPromoUsageConfig(),
            (async () => {
                const { PlatformSettingsService } = await import('./platform-settings.service');
                return new PlatformSettingsService().getEarningsConfig();
            })(),
        ]);
        const promoBalance = (wallet as any).promo_balance ?? 0;
        const withdrawableBalance = (wallet as any).withdrawable_balance ?? Math.max(0, wallet.balance - promoBalance);
        const availableWithdrawableBalance = this.getAvailableWithdrawable({
            ...wallet,
            withdrawable_balance: withdrawableBalance,
            promo_balance: promoBalance,
        });

        return {
            balance: wallet.balance,
            withdrawableBalance,
            promoBalance,
            availableWithdrawableBalance,
            promoMaxUsagePercent: maxPromoPercent,
            bookingAdvancePercent: earningsConfig.bookingAdvancePercent,
            customerGstEnabled: earningsConfig.customerGstEnabled,
            customerGstRate: earningsConfig.customerGstRate,
            currency: 'INR',
            lockedBalance: wallet.locked_balance,
            onHoldBalance: (wallet as any).on_hold_balance || 0,
            pendingPayout: (wallet as any).pending_payout || 0,
            availableBalance: availableWithdrawableBalance + promoBalance,
            totalEarned: totalEarnings._sum.amount || 0,
            total_earned: totalEarnings._sum.amount || 0,
            pending: (wallet as any).pending_payout || wallet.locked_balance || 0,
            kycRequired,
            kycStatus: (user as any)?.kyc_status || 'PENDING',
            kycPanVerified: Boolean((user as any)?.kyc_pan_verified),
            kycAadhaarVerified: Boolean((user as any)?.kyc_aadhaar_verified),
            kycPanLast4: (user as any)?.kyc_pan_last4 || null,
            kycVerifiedName: (user as any)?.kyc_verified_name || null,
            hasPhoneNumber: Boolean(user?.phone_number && user.phone_number.trim().length >= 8),
            transactions: await this.enrichTransactionsWithBookingDetails(transactions),
        };
    }

    async getCustomerKycStatus(userId: string) {
        const [user, { kycRequired }] = await Promise.all([
            prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    role: true,
                    full_name: true,
                    phone_number: true,
                    kyc_status: true,
                    kyc_pan_verified: true,
                    kyc_aadhaar_verified: true,
                    kyc_pan_last4: true,
                    kyc_verified_name: true,
                    kyc_verified_at: true,
                },
            }),
            this.getPromoUsageConfig(),
        ]);
        if (!user) throw new NotFoundError('User not found');

        return {
            kycRequired,
            kycStatus: user.kyc_status,
            panVerified: user.kyc_pan_verified,
            aadhaarVerified: user.kyc_aadhaar_verified,
            panLast4: user.kyc_pan_last4,
            verifiedName: user.kyc_verified_name,
            verifiedAt: user.kyc_verified_at,
            canUseAddedWallet: !kycRequired || user.kyc_status === 'APPROVED',
        };
    }

    async verifyCustomerPan(userId: string, pan: string, name?: string) {
        const normalizedPan = pan.trim().toUpperCase();
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, full_name: true, kyc_aadhaar_verified: true },
        });
        if (!user) throw new NotFoundError('User not found');

        const result = await this.cashfreeService.verifyPAN(normalizedPan, name || user.full_name);
        if (!result.success || !result.verified) {
            throw new BadRequestError(result.message || 'PAN verification failed');
        }

        const verifiedName = result.data?.registered_name || name || user.full_name;
        const nextStatus = user.kyc_aadhaar_verified ? 'APPROVED' : 'PENDING_VERIFICATION';
        await prisma.user.update({
            where: { id: userId },
            data: {
                kyc_pan_verified: true,
                kyc_pan_last4: normalizedPan.slice(-4),
                kyc_verified_name: verifiedName,
                kyc_reference_id: result.data?.reference_id ? String(result.data.reference_id) : undefined,
                kyc_status: nextStatus as any,
                ...(nextStatus === 'APPROVED' ? { kyc_verified_at: new Date() } : {}),
            } as any,
        });

        return this.getCustomerKycStatus(userId);
    }

    async generateCustomerAadhaarOtp(_userId: string, aadhaarNumber: string) {
        const cleanAadhaar = aadhaarNumber.replace(/\s+/g, '');
        const result = await this.cashfreeService.aadhaarGenerateOTP(cleanAadhaar);
        if (!result.success || !result.ref_id) {
            throw new BadRequestError(result.message || 'Failed to generate Aadhaar OTP');
        }
        return {
            refId: result.ref_id,
            message: result.message || 'OTP sent to your Aadhaar-registered mobile number',
        };
    }

    async verifyCustomerAadhaarOtp(userId: string, refId: string, otp: string) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, kyc_pan_verified: true, kyc_verified_name: true },
        });
        if (!user) throw new NotFoundError('User not found');

        const result = await this.cashfreeService.aadhaarVerifyOTP(refId.trim(), otp.trim());
        if (!result.success || !result.verified) {
            throw new BadRequestError(result.message || 'Aadhaar OTP verification failed');
        }

        const aadhaarName = result.aadhaar_data?.name || user.kyc_verified_name;
        const nextStatus = user.kyc_pan_verified ? 'APPROVED' : 'PENDING_VERIFICATION';
        await prisma.user.update({
            where: { id: userId },
            data: {
                kyc_aadhaar_verified: true,
                ...(aadhaarName ? { kyc_verified_name: aadhaarName } : {}),
                kyc_status: nextStatus as any,
                ...(nextStatus === 'APPROVED' ? { kyc_verified_at: new Date() } : {}),
            } as any,
        });

        return this.getCustomerKycStatus(userId);
    }

    async addMoney(_userId: string, _data: AddMoneyData) {
        throw new BadRequestError('Direct wallet top-up is disabled. Please complete payment via Cashfree checkout (/wallet/topup/initiate).');
    }

    async initiateCashfreeTopup(userId: string, amount: number) {
        const roundedAmount = parseFloat(Number(amount).toFixed(2));
        if (isNaN(roundedAmount) || roundedAmount < 10) {
            throw new BadRequestError('Minimum top-up amount is ₹10');
        }

        const [user, { kycRequired }] = await Promise.all([
            prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    role: true,
                    full_name: true,
                    email: true,
                    phone_number: true,
                    kyc_status: true,
                },
            }),
            this.getPromoUsageConfig(),
        ]);

        if (!user) throw new NotFoundError('User not found');

        if (user.role === 'CUSTOMER' && kycRequired && user.kyc_status !== 'APPROVED') {
            throw new ForbiddenError('Complete RBI KYC verification (PAN + Aadhaar) before adding money to your wallet.');
        }

        if (!user.phone_number || user.phone_number.trim() === '') {
            throw new BadRequestError('A valid phone number on your profile is required for Cashfree payment.');
        }

        const cashfreeOrderId = `TOPUP_${userId.slice(0, 8)}_${Date.now()}`;
        const cfOrder = await this.cashfreeService.createOrder(
            cashfreeOrderId,
            roundedAmount,
            userId,
            user.phone_number,
            user.full_name,
            user.email
        );

        if (!cfOrder.success || !cfOrder.data?.payment_session_id) {
            throw new BadRequestError(cfOrder.message || 'Failed to initiate Cashfree wallet top-up');
        }

        const wallet = await this.getOrCreateWallet(prisma, userId, user.role);
        const pendingTx = await prisma.transaction.create({
            data: {
                user_id: userId,
                type: 'WALLET_TOPUP',
                category: 'CREDIT',
                status: 'PENDING',
                amount: roundedAmount,
                description: 'Wallet top-up via Cashfree',
                balance_before: wallet.balance,
                balance_after: wallet.balance,
                metadata: {
                    gateway: 'CASHFREE',
                    cashfree_order_id: cashfreeOrderId,
                    payment_session_id: cfOrder.data.payment_session_id,
                    bucket: 'withdrawable_balance',
                } as any,
            } as any,
        });

        return {
            transactionId: pendingTx.id,
            orderId: cashfreeOrderId,
            paymentSessionId: cfOrder.data.payment_session_id,
            amount: roundedAmount,
            currency: 'INR',
            status: 'PENDING',
            environment: process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
            message: 'Cashfree wallet top-up session created',
        };
    }

    async verifyCashfreeTopup(userId: string, orderId: string) {
        const cleanOrderId = orderId?.trim();
        if (!cleanOrderId) {
            throw new BadRequestError('Cashfree orderId is required');
        }

        const candidateTxs = await prisma.transaction.findMany({
            where: {
                user_id: userId,
                type: 'WALLET_TOPUP',
            },
            orderBy: { created_at: 'desc' },
            take: 500,
        });

        const txRecord = candidateTxs.find((t: any) => t.metadata?.cashfree_order_id === cleanOrderId);
        if (!txRecord) {
            throw new NotFoundError('Wallet top-up transaction not found for this order');
        }

        if ((txRecord as any).status === 'COMPLETED') {
            const wallet = await prisma.wallet.findUnique({ where: { user_id: userId } });
            return {
                transactionId: txRecord.id,
                orderId: cleanOrderId,
                amount: txRecord.amount,
                newBalance: wallet?.balance ?? txRecord.balance_after,
                withdrawableBalance: (wallet as any)?.withdrawable_balance ?? wallet?.balance ?? 0,
                status: 'COMPLETED',
                alreadyProcessed: true,
                message: 'Wallet top-up already verified',
            };
        }

        const cfResult = await this.cashfreeService.getOrderStatus(cleanOrderId);
        if (!cfResult.success) {
            throw new BadRequestError(cfResult.message || 'Failed to verify top-up with Cashfree');
        }

        if (cfResult.status === 'PAID') {
            const updated = await prisma.$transaction(async (trx) => {
                const freshTx = await trx.transaction.findUnique({ where: { id: txRecord.id } });
                if (!freshTx) throw new NotFoundError('Top-up transaction not found');
                if ((freshTx as any).status === 'COMPLETED') {
                    const existingWallet = await trx.wallet.findUnique({ where: { user_id: userId } });
                    return { wallet: existingWallet!, tx: freshTx, alreadyProcessed: true };
                }

                const wallet = await this.getOrCreateWallet(trx, userId);
                const updatedWallet = await trx.wallet.update({
                    where: { user_id: userId },
                    data: {
                        balance: { increment: freshTx.amount },
                        withdrawable_balance: { increment: freshTx.amount },
                    } as any,
                });

                const updatedTx = await trx.transaction.update({
                    where: { id: freshTx.id },
                    data: {
                        status: 'COMPLETED',
                        balance_before: wallet.balance,
                        balance_after: updatedWallet.balance,
                        metadata: {
                            ...((freshTx as any).metadata || {}),
                            gateway_status: cfResult.status,
                            gateway_data: cfResult.data,
                            verified_at: new Date().toISOString(),
                        } as any,
                    } as any,
                });

                return { wallet: updatedWallet, tx: updatedTx, alreadyProcessed: false };
            });

            return {
                transactionId: updated.tx.id,
                orderId: cleanOrderId,
                amount: txRecord.amount,
                newBalance: updated.wallet.balance,
                withdrawableBalance: (updated.wallet as any).withdrawable_balance,
                status: 'COMPLETED',
                alreadyProcessed: updated.alreadyProcessed,
                message: `₹${txRecord.amount} added to your wallet successfully`,
            };
        }

        if (cfResult.status === 'FAILED' || cfResult.status === 'CANCELLED' || cfResult.status === 'EXPIRED') {
            await prisma.transaction.update({
                where: { id: txRecord.id },
                data: {
                    status: 'FAILED',
                    metadata: {
                        ...((txRecord as any).metadata || {}),
                        gateway_status: cfResult.status,
                    } as any,
                } as any,
            });
        }

        return {
            transactionId: txRecord.id,
            orderId: cleanOrderId,
            amount: txRecord.amount,
            status: cfResult.status || 'PENDING',
            message: `Top-up payment is in ${cfResult.status || 'PENDING'} state`,
        };
    }

    async withdraw(userId: string, data: WithdrawData) {
        const [user, { kycRequired }] = await Promise.all([
            prisma.user.findUnique({
                where: { id: userId },
                select: { id: true, role: true, full_name: true, kyc_status: true },
            }),
            this.getPromoUsageConfig(),
        ]);

        if (!user || !['CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER'].includes(user.role)) {
            throw new ForbiddenError('Unauthorized account type for withdrawal');
        }

        const isCustomer = user.role === 'CUSTOMER';
        if (isCustomer && kycRequired && user.kyc_status !== 'APPROVED') {
            throw new ForbiddenError('Complete RBI KYC verification (PAN + Aadhaar) before withdrawing funds.');
        }

        const withdrawAmount = Number(data.amount);
        if (!withdrawAmount || isNaN(withdrawAmount) || withdrawAmount < (isCustomer ? 1 : 100)) {
            throw new BadRequestError(
                isCustomer ? 'Minimum withdrawal amount is ₹1' : 'Minimum withdrawal amount is ₹100'
            );
        }

        // Resolve payout destination (UPI / Bank Account)
        let payoutDetails: Record<string, any> = {};
        if (data.upiId && data.upiId.trim()) {
            const upi = data.upiId.trim();
            if (!upi.includes('@')) {
                throw new BadRequestError('Please enter a valid UPI ID (e.g. name@upi)');
            }
            payoutDetails = {
                type: 'UPI',
                upi_id: upi,
                account_holder: data.accountHolderName?.trim() || user.full_name,
            };
        } else if (data.accountNumber && data.ifscCode) {
            payoutDetails = {
                type: 'BANK',
                account_holder: data.accountHolderName?.trim() || user.full_name,
                account_number: data.accountNumber.trim(),
                ifsc_code: data.ifscCode.trim().toUpperCase(),
                ifsc: data.ifscCode.trim().toUpperCase(),
                bank_name: data.bankName?.trim() || 'Bank Account',
            };
        } else if (!isCustomer) {
            const partner = await prisma.servicePartner.findUnique({
                where: { user_id: userId },
                include: { payout_methods: true },
            });
            const method = data.bankAccountId
                ? partner?.payout_methods?.find((m) => m.id === data.bankAccountId)
                : partner?.payout_methods?.find((m) => m.is_default) || partner?.payout_methods?.[0];
            if (method) {
                payoutDetails = {
                    type: method.type,
                    upi_id: method.upi_id,
                    account_number: method.account_number,
                    ifsc_code: method.ifsc_code,
                    ifsc: method.ifsc_code,
                    bank_name: method.bank_name,
                    account_holder: method.account_holder,
                };
            } else if ((partner as any)?.bank_account_number || (partner as any)?.upi_id) {
                payoutDetails = {
                    type: (partner as any).bank_account_number ? 'BANK' : 'UPI',
                    account_number: (partner as any).bank_account_number,
                    ifsc_code: (partner as any).bank_ifsc_code,
                    ifsc: (partner as any).bank_ifsc_code,
                    bank_name: (partner as any).bank_name,
                    account_holder: (partner as any).bank_account_name,
                    upi_id: (partner as any).upi_id,
                };
            }
        }

        if (Object.keys(payoutDetails).length === 0) {
            throw new BadRequestError('Please provide a UPI ID or Bank Account details for withdrawal');
        }

        // Create withdrawal request inside transaction so availableWithdrawable check is atomic
        const result = await prisma.$transaction(async (tx) => {
            const wallet = await tx.wallet.findUnique({
                where: { user_id: userId },
            });

            if (!wallet) {
                throw new NotFoundError('Wallet not found');
            }

            const promoBalance = (wallet as any).promo_balance || 0;
            const availableWithdrawable = this.getAvailableWithdrawable(wallet);

            if (withdrawAmount > availableWithdrawable) {
                if (promoBalance > 0) {
                    throw new BadRequestError(
                        `Only added/refundable money (₹${availableWithdrawable}) can be withdrawn. ₹${promoBalance} in promo/referral credits can only be used on bookings.`
                    );
                }
                throw new BadRequestError(`Insufficient withdrawable balance. Available: ₹${availableWithdrawable}`);
            }

            const updatedWallet = await tx.wallet.update({
                where: { user_id: userId },
                data: {
                    locked_balance: { increment: withdrawAmount },
                    pending_payout: { increment: withdrawAmount },
                } as any,
            });

            const withdrawalReq = await tx.withdrawalRequest.create({
                data: {
                    user_id: userId,
                    amount: withdrawAmount,
                    bank_account: payoutDetails,
                    status: 'PENDING',
                    admin_notes: isCustomer
                        ? `Customer wallet withdrawal (${payoutDetails.type || 'BANK'})`
                        : 'Wallet withdrawal request',
                },
            });

            const transaction = await tx.transaction.create({
                data: {
                    user_id: userId,
                    type: 'PAYOUT',
                    category: 'DEBIT',
                    status: 'PENDING',
                    amount: withdrawAmount,
                    description: payoutDetails.type === 'UPI'
                        ? `Withdrawal request to UPI (${payoutDetails.upi_id})`
                        : `Withdrawal request to Bank (${payoutDetails.account_number || 'Linked Account'})`,
                    balance_before: wallet.balance,
                    balance_after: updatedWallet.balance,
                    metadata: {
                        withdrawal_request_id: withdrawalReq.id,
                        payout_method: payoutDetails.type || 'BANK',
                    } as any,
                } as any,
            });

            await tx.withdrawalRequest.update({
                where: { id: withdrawalReq.id },
                data: { transaction_id: transaction.id },
            });

            return { wallet: updatedWallet, transaction, withdrawalReq };
        });

        return {
            withdrawalRequestId: result.withdrawalReq.id,
            transactionId: result.transaction.id,
            amount: withdrawAmount,
            newBalance: result.wallet.balance,
            availableWithdrawableBalance: this.getAvailableWithdrawable(result.wallet),
            status: 'PROCESSING',
            estimatedTime: '2-3 business days',
            message: 'Withdrawal request submitted successfully',
        };
    }

    async getTransactions(userId: string, filters: any) {
        const { page = 1, limit = 20, type, category, startDate, endDate } = filters;

        const safePage = Math.max(1, Number(page) || 1);
        const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
        const skip = (safePage - 1) * safeLimit;

        const VALID_TRANSACTION_TYPES = new Set([
            'BOOKING_PAYMENT',
            'REFUND',
            'PAYOUT',
            'WALLET_TOPUP',
            'COMMISSION',
            'CASHBACK',
            'TAX_DEDUCTION',
            'PENALTY',
            'REWARD_BONUS',
            'REFERRAL_BONUS',
        ]);
        const VALID_TRANSACTION_CATEGORIES = new Set([
            'CREDIT',
            'DEBIT',
            'HOLD',
            'RELEASE',
            'REVERSAL',
        ]);

        let where: any = { user_id: userId };

        if (category) {
            const normalizedCategory = String(category).trim().toUpperCase();
            if (!VALID_TRANSACTION_CATEGORIES.has(normalizedCategory)) {
                throw new BadRequestError(`Invalid transaction category: ${category}`);
            }
            where.category = normalizedCategory;
        }

        if (type) {
            const normalizedType = String(type).trim().toUpperCase();
            if (VALID_TRANSACTION_CATEGORIES.has(normalizedType)) {
                // Legacy/mobile clients sometimes pass ?type=DEBIT or ?type=CREDIT
                if (!where.category) {
                    where.category = normalizedType;
                }
            } else if (VALID_TRANSACTION_TYPES.has(normalizedType)) {
                where.type = normalizedType;
            } else {
                throw new BadRequestError(`Invalid transaction type: ${type}`);
            }
        }

        if (startDate || endDate) {
            where.created_at = {};
            if (startDate) where.created_at.gte = new Date(startDate);
            if (endDate) where.created_at.lte = new Date(endDate);
        }

        const [transactions, total] = await Promise.all([
            prisma.transaction.findMany({
                where,
                skip,
                take: safeLimit,
                orderBy: { created_at: 'desc' },
            }),
            prisma.transaction.count({ where }),
        ]);

        const enrichedTransactions = await this.enrichTransactionsWithBookingDetails(transactions);

        return {
            transactions: enrichedTransactions,
            pagination: {
                page: safePage,
                limit: safeLimit,
                total,
            },
        };
    }

    async getTransactionById(userId: string, transactionId: string) {
        const tx = await prisma.transaction.findFirst({
            where: { id: transactionId, user_id: userId },
        });
        if (!tx) {
            throw new NotFoundError('Transaction not found');
        }
        const [enriched] = await this.enrichTransactionsWithBookingDetails([tx]);
        return enriched;
    }

    private async enrichTransactionsWithBookingDetails(transactions: any[]) {
        if (!transactions || transactions.length === 0) return [];

        const bookingIds = Array.from(
            new Set(transactions.map(t => t.booking_id).filter(Boolean))
        ) as string[];

        const bookingMap = new Map<string, any>();
        let earningsConfig: any = null;

        if (bookingIds.length > 0) {
            const { PlatformSettingsService } = await import('./platform-settings.service');
            const [bookings, config] = await Promise.all([
                prisma.booking.findMany({
                    where: { id: { in: bookingIds } },
                    include: {
                        items: { include: { service: true, package: true } },
                        business_partner: true,
                    },
                }),
                new PlatformSettingsService().getEarningsConfig(),
            ]);
            earningsConfig = config;
            bookings.forEach(b => bookingMap.set(b.id, b));
        }

        const { buildNormalizedBookingFinancials } = await import('../utils/financials');

        return transactions.map((t: any) => {
            const existingMeta = (t.metadata && typeof t.metadata === 'object') ? t.metadata : null;
            const linkedBooking = t.booking_id ? bookingMap.get(t.booking_id) : null;
            let computedMeta = existingMeta;

            if (linkedBooking && earningsConfig) {
                const fin = buildNormalizedBookingFinancials(linkedBooking, earningsConfig);
                const serviceName = linkedBooking.items?.[0]?.service?.name || existingMeta?.serviceName || 'Home Service';
                computedMeta = {
                    bookingId: linkedBooking.id,
                    bookingNumber: linkedBooking.booking_number,
                    serviceName,
                    bookedHours: fin.bookedHours,
                    extraHours: fin.extraHours,
                    totalHours: fin.totalHours,
                    estimatedDurationMinutes: fin.estimatedDuration,
                    actualDurationMinutes: fin.actualDurationMinutes,
                    actualHoursFormatted: fin.actualHoursFormatted,
                    customerPaid: fin.totalAmount,
                    baseServiceAmount: fin.baseServiceAmount,
                    extraHoursAmount: fin.extraHoursAmount,
                    materialCost: fin.materialCost,
                    overtimeCharge: fin.overtimeCharge,
                    customerGstAmount: fin.customerGstAmount,
                    discountAmount: fin.discountAmount,
                    platformCommissionRate: fin.platformCommissionRate,
                    platformCommission: fin.platformCommissionAmount,
                    gstOnCommission: Number(linkedBooking.gst_amount || 0),
                    tdsRate: fin.tdsRate,
                    tdsAmount: fin.tdsAmount,
                    partnerShareRate: fin.partnerShareRate,
                    partnerNetEarning: existingMeta?.partnerNetEarning ?? t.amount ?? fin.partnerNetEarning,
                    ...existingMeta,
                };
            }

            return {
                id: t.id,
                type: t.type,
                category: t.category,
                status: t.status,
                amount: t.amount,
                description: t.description,
                bookingId: t.booking_id || null,
                booking_id: t.booking_id || null,
                balanceBefore: t.balance_before,
                balanceAfter: t.balance_after,
                createdAt: t.created_at,
                metadata: computedMeta,
            };
        });
    }

    private async getBookingSplitContext(booking: any) {
        const { PlatformSettingsService } = await import('./platform-settings.service');
        const settingsService = new PlatformSettingsService();
        const earningsConfig = await settingsService.getEarningsConfig();

        let commissionRateOverride: number | undefined;
        const businessPartnerId = booking.business_partner_id;
        if (businessPartnerId) {
            const bp = await prisma.businessPartner.findUnique({ where: { id: businessPartnerId } });
            if (bp) commissionRateOverride = bp.commission_rate;
        }

        const partnerId = booking.partner?.id;
        const bpId = businessPartnerId || booking.partner?.business_partner_id;
        let bpSplitRate: number | undefined;
        if (partnerId && bpId) {
            const association = await prisma.partnerAssociation.findFirst({
                where: { service_partner_id: partnerId, business_partner_id: bpId }
            });
            bpSplitRate = association ? (association.commission_split / 100) : 0.20;
        }

        return { earningsConfig, commissionRateOverride, bpId, bpSplitRate };
    }

    /**
     * Immediately credit Partner (85%) and Platform (15%) when Customer pays a
     * Pause/Hold milestone for already completed work hours (from the remaining 70% pool).
     */
    async distributeMilestoneEarnings(milestoneId: string) {
        const milestone = await (prisma as any).bookingPauseMilestone?.findUnique?.({
            where: { id: milestoneId },
            include: {
                booking: {
                    include: {
                        items: { include: { service: true, package: true } },
                        partner: { include: { user: true, business_partner: true } },
                        customer: true,
                        business_partner: true,
                    },
                },
            },
        });

        if (!milestone || !milestone.booking) {
            throw new NotFoundError('Hold milestone not found');
        }
        if (milestone.partner_payout_distributed) {
            return { alreadyDistributed: true };
        }
        const milestonePaid = Number(milestone.paid_amount || milestone.session_amount || 0);
        if (milestone.payment_status !== 'COMPLETED' || milestonePaid <= 0) {
            return null;
        }

        const booking = milestone.booking as any;
        const { calculateEarningsSplit } = await import('../utils/financials');
        const { earningsConfig, commissionRateOverride, bpId, bpSplitRate } = await this.getBookingSplitContext(booking);

        const bookingTotal = Number(booking.total_amount || 0);
        const bookingCustGst = Number(booking.customer_gst_amount || 0);
        const customerGstOnMilestone = bookingTotal > 0 && bookingCustGst > 0
            ? parseFloat((milestonePaid * (bookingCustGst / bookingTotal)).toFixed(2))
            : 0;

        const split = calculateEarningsSplit({
            totalAmount: milestonePaid,
            materialCost: 0,
            customerGstAmount: customerGstOnMilestone,
            commissionRateOverride,
            businessPartnerSplitRate: bpSplitRate,
            config: earningsConfig,
        });

        const superAdmin = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
        if (!superAdmin) throw new Error('Super Admin not found');

        const servicePartnerUser = booking.partner?.user;
        const businessPartnerUser = booking.business_partner?.user || booking.partner?.business_partner?.user;
        const serviceName = booking.items?.[0]?.service?.name || 'Home Service';

        let distributedNow = false;
        await prisma.$transaction(async (tx) => {
            const claimed = await (tx as any).bookingPauseMilestone.updateMany({
                where: { id: milestoneId, partner_payout_distributed: false },
                data: {
                    partner_payout_distributed: true,
                    partner_share_amount: split.partnerNetEarning,
                    platform_commission_amount: split.platformCommission,
                    gst_amount: split.gstOnCommission,
                    tds_amount: split.tdsAmount,
                },
            });
            if (!claimed || claimed.count === 0) return;
            distributedNow = true;

            if (split.platformCommission > 0) {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    split.platformCommission,
                    'CREDIT',
                    'COMMISSION',
                    booking.id,
                    `Hold Session Commission (${(split.platformCommissionRate * 100).toFixed(1)}%) for #${booking.booking_number}`
                );
            }
            if (split.gstOnCommission > 0 && split.gstBorneBy === 'PARTNER') {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    split.gstOnCommission,
                    'CREDIT',
                    'TAX_DEDUCTION',
                    booking.id,
                    `Hold Session GST (${(earningsConfig.gstRate * 100).toFixed(1)}%) for #${booking.booking_number}`
                );
            }
            if (split.tdsAmount > 0) {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    split.tdsAmount,
                    'CREDIT',
                    'TAX_DEDUCTION',
                    booking.id,
                    `Hold Session TDS (${(split.tdsRate * 100).toFixed(2)}%) for #${booking.booking_number}`
                );
            }
            if (bpId && businessPartnerUser && split.businessPartnerShare > 0) {
                await this.updateWallet(
                    tx,
                    businessPartnerUser.id,
                    split.businessPartnerShare,
                    'CREDIT',
                    'BOOKING_PAYMENT',
                    booking.id,
                    `Business share (Hold Session) for #${booking.booking_number}`
                );
            }
            if (servicePartnerUser && split.partnerNetEarning > 0) {
                const spWallet = await this.getOrCreateWallet(tx, servicePartnerUser.id, 'SERVICE_PARTNER');
                await tx.wallet.update({
                    where: { user_id: servicePartnerUser.id },
                    data: {
                        balance: { increment: split.partnerNetEarning },
                        withdrawable_balance: { increment: split.partnerNetEarning },
                    } as any,
                });
                const hrsLabel = Number(milestone.worked_hours || 0) > 0 ? `${milestone.worked_hours}h` : `${milestone.worked_minutes || 0}m`;
                await tx.transaction.create({
                    data: {
                        user_id: servicePartnerUser.id,
                        type: 'BOOKING_PAYMENT',
                        category: 'CREDIT',
                        status: 'COMPLETED',
                        amount: split.partnerNetEarning,
                        description: `${serviceName} (#${booking.booking_number}) | Hold Session (${hrsLabel}: ₹${milestonePaid}) | Net ${(split.partnerShareRate * 100).toFixed(0)}%`,
                        booking_id: booking.id,
                        balance_before: spWallet.balance,
                        balance_after: spWallet.balance + split.partnerNetEarning,
                        metadata: {
                            bookingId: booking.id,
                            bookingNumber: booking.booking_number,
                            serviceName,
                            milestoneId,
                            isMilestoneSettlement: true,
                            workedMinutes: milestone.worked_minutes || 0,
                            workedHours: milestone.worked_hours || 0,
                            bookedHours: milestone.worked_hours || 0,
                            totalHours: milestone.worked_hours || 0,
                            customerPaid: split.customerPaid,
                            baseServiceAmount: split.preTaxOrderValue,
                            customerGstAmount: split.customerGstAmount,
                            platformCommissionRate: split.platformCommissionRate,
                            platformCommission: split.platformCommission,
                            gstOnCommission: split.gstOnCommission,
                            tdsRate: split.tdsRate,
                            tdsAmount: split.tdsAmount,
                            partnerShareRate: split.partnerShareRate,
                            partnerNetEarning: split.partnerNetEarning,
                        },
                    } as any,
                });
            }
        });

        if (distributedNow && servicePartnerUser && split.partnerNetEarning > 0) {
            try {
                const { getIO } = await import('../socket/socket.server');
                const io = getIO();
                const payload = {
                    amount: split.partnerNetEarning,
                    bookingId: booking.id,
                    bookingNumber: booking.booking_number,
                    isMilestoneSettlement: true,
                    milestoneId,
                };
                io.of('/partner').to(servicePartnerUser.id).emit('PAYMENT_RECEIVED', payload);
                io.to(servicePartnerUser.id).emit('PAYMENT_RECEIVED', payload);
            } catch (err) {
                logger.warn('Socket notification failed for milestone PAYMENT_RECEIVED:', err);
            }
        }

        return split;
    }

    // New Method: Distribute Earnings
    async distributeEarnings(bookingId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true, package: true } },
                partner: { include: { user: true, business_partner: true } },
                customer: true,
                business_partner: true,
                pause_milestones: {
                    where: { partner_payout_distributed: true },
                },
            } as any
        }) as any;

        if (!booking) throw new NotFoundError('Booking not found');
        if (booking.status !== 'COMPLETED') throw new BadRequestError('Booking not completed');

        // Idempotency check (allow final delta settlement if prior COMMISSION tx was only from Hold milestones)
        if (Number(booking.commission_amount || 0) > 0) return;
        const existingTx = await prisma.transaction.findFirst({
            where: { booking_id: bookingId, type: 'COMMISSION' }
        });
        if (
            existingTx &&
            !(existingTx.metadata as any)?.isMilestoneSettlement &&
            !String(existingTx.description || '').startsWith('Hold Session Commission')
        ) {
            return;
        }

        const totalAmount = Number(booking.total_amount || 0);
        const materialCost = Number(booking.material_cost || 0);
        const customerGstAmount = Number(booking.customer_gst_amount || 0);

        // ── DYNAMIC RATES FROM PLATFORM SETTINGS ──────────────────────────────
        const { calculateEarningsSplit, buildNormalizedBookingFinancials } = await import('../utils/financials');
        const { earningsConfig, commissionRateOverride, bpId, bpSplitRate } = await this.getBookingSplitContext(booking);

        const split = calculateEarningsSplit({
            totalAmount,
            materialCost,
            customerGstAmount,
            commissionRateOverride,
            businessPartnerSplitRate: bpSplitRate,
            config: earningsConfig,
        });
        const financials = buildNormalizedBookingFinancials(booking, earningsConfig);

        const platformCommission = split.platformCommission;
        const gstAmount = split.gstOnCommission;
        const totalPlatformDeduction = split.totalPlatformDeduction;
        const businessPartnerShare = split.businessPartnerShare;
        const servicePartnerShare = split.partnerNetEarning;
        const tdsAmount = split.tdsAmount;

        // Reconcile against any immediate Hold-milestone payouts already credited
        const settledMilestones = Array.isArray(booking.pause_milestones)
            ? booking.pause_milestones.filter((m: any) => m?.partner_payout_distributed)
            : [];
        const alreadyPartnerShare = settledMilestones.reduce((s: number, m: any) => s + Number(m.partner_share_amount || 0), 0);
        const alreadyCommission = settledMilestones.reduce((s: number, m: any) => s + Number(m.platform_commission_amount || 0), 0);
        const alreadyGst = settledMilestones.reduce((s: number, m: any) => s + Number(m.gst_amount || 0), 0);
        const alreadyTds = settledMilestones.reduce((s: number, m: any) => s + Number(m.tds_amount || 0), 0);
        const alreadyMilestoneCustomerPaid = settledMilestones.reduce((s: number, m: any) => s + Number(m.paid_amount || 0), 0);

        const round2Val = (n: number) => parseFloat(Math.max(0, n).toFixed(2));
        const deltaPartnerShare = round2Val(servicePartnerShare - alreadyPartnerShare);
        const deltaPlatformCommission = round2Val(platformCommission - alreadyCommission);
        const deltaGstAmount = round2Val(gstAmount - alreadyGst);
        const deltaTdsAmount = round2Val(tdsAmount - alreadyTds);
        const bpTotalPreviously = settledMilestones.length > 0 && bpSplitRate
            ? round2Val(alreadyMilestoneCustomerPaid * (1 - split.platformCommissionRate) * bpSplitRate)
            : 0;
        const deltaBpShare = round2Val(businessPartnerShare - bpTotalPreviously);

        logger.info(
            `Booking ${booking.booking_number} earnings: total=₹${totalAmount} customerGst=₹${customerGstAmount} commission=₹${platformCommission} (delta=₹${deltaPlatformCommission}) servicePartnerNet=₹${servicePartnerShare} (previouslyPaidHold=₹${alreadyPartnerShare}, delta=₹${deltaPartnerShare})`
        );

        // Get Stakeholders
        const superAdmin = await prisma.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
        if (!superAdmin) throw new Error('Super Admin not found');

        const servicePartnerUser = booking.partner?.user;
        const businessPartnerUser = booking.business_partner?.user || booking.partner?.business_partner?.user;
        const serviceName = booking.items?.[0]?.service?.name || 'Home Service';

        const partnerTxMetadata = {
            bookingId: booking.id,
            bookingNumber: booking.booking_number,
            serviceName,
            bookedHours: financials.bookedHours,
            extraHours: financials.extraHours,
            totalHours: financials.totalHours,
            estimatedDurationMinutes: financials.estimatedDuration,
            actualDurationMinutes: financials.actualDurationMinutes,
            actualHoursFormatted: financials.actualHoursFormatted,
            customerPaid: split.customerPaid,
            baseServiceAmount: financials.baseServiceAmount,
            extraHoursAmount: financials.extraHoursAmount,
            materialCost: split.materialCost,
            overtimeCharge: financials.overtimeCharge,
            customerGstAmount: split.customerGstAmount,
            discountAmount: financials.discountAmount,
            platformCommissionRate: split.platformCommissionRate,
            platformCommission: split.platformCommission,
            gstOnCommission: split.gstOnCommission,
            gstBorneBy: split.gstBorneBy,
            tdsRate: split.tdsRate,
            tdsAmount: split.tdsAmount,
            partnerShareRate: split.partnerShareRate,
            partnerNetEarning: servicePartnerShare,
            previouslyCreditedOnHold: round2Val(alreadyPartnerShare),
            finalPayoutCreditedNow: deltaPartnerShare,
            isFinalSettlement: true,
        };

        await prisma.$transaction(async (tx) => {
            // A. Platform Commission → Admin wallet
            if (deltaPlatformCommission > 0) {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    deltaPlatformCommission,
                    'CREDIT',
                    'COMMISSION',
                    bookingId,
                    alreadyCommission > 0
                        ? `Final Platform Commission balance (${(split.platformCommissionRate * 100).toFixed(1)}%) for booking #${booking.booking_number}`
                        : `Platform Commission (${(split.platformCommissionRate * 100).toFixed(1)}%) for booking #${booking.booking_number}`
                );
            }

            // B. Commission GST / TDS Tax entries → Admin wallet (when enabled > 0)
            if (deltaGstAmount > 0 && split.gstBorneBy === 'PARTNER') {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    deltaGstAmount,
                    'CREDIT',
                    'TAX_DEDUCTION',
                    bookingId,
                    `GST (${(earningsConfig.gstRate * 100).toFixed(1)}%) on commission for booking #${booking.booking_number}`
                );
            }
            if (deltaTdsAmount > 0) {
                await this.updateWallet(
                    tx,
                    superAdmin.id,
                    deltaTdsAmount,
                    'CREDIT',
                    'TAX_DEDUCTION',
                    bookingId,
                    `Partner TDS (${(split.tdsRate * 100).toFixed(2)}%) for booking #${booking.booking_number}`
                );
            }

            // C. Business Partner share (if applicable)
            if (bpId && businessPartnerUser && deltaBpShare > 0) {
                await this.updateWallet(
                    tx,
                    businessPartnerUser.id,
                    deltaBpShare,
                    'CREDIT',
                    'BOOKING_PAYMENT',
                    bookingId,
                    `Business share for booking #${booking.booking_number}`
                );
            }

            // D. Service Partner — credited remaining delta (or full 85% if no holds)
            if (servicePartnerUser && deltaPartnerShare > 0) {
                const spWallet = await this.getOrCreateWallet(tx, servicePartnerUser.id, 'SERVICE_PARTNER');
                await tx.wallet.update({
                    where: { user_id: servicePartnerUser.id },
                    data: {
                        balance: { increment: deltaPartnerShare },
                        withdrawable_balance: { increment: deltaPartnerShare },
                    } as any
                });
                const taxPart = deltaTdsAmount > 0 ? ` + TDS ₹${deltaTdsAmount}` : '';
                const gstPart = (deltaGstAmount > 0 && split.gstBorneBy === 'PARTNER') ? ` + GST ₹${deltaGstAmount}` : '';
                const holdPart = alreadyPartnerShare > 0 ? ` (after ₹${alreadyPartnerShare} paid on hold)` : '';
                await tx.transaction.create({
                    data: {
                        user_id: servicePartnerUser.id,
                        type: 'BOOKING_PAYMENT',
                        category: 'CREDIT',
                        status: 'COMPLETED',
                        amount: deltaPartnerShare,
                        description: `${serviceName} (#${booking.booking_number}) | Net ${(split.partnerShareRate * 100).toFixed(0)}% of ₹${split.preTaxOrderValue}${holdPart} | Fee: ₹${deltaPlatformCommission}${gstPart}${taxPart}`,
                        booking_id: bookingId,
                        balance_before: spWallet.balance,
                        balance_after: spWallet.balance + deltaPartnerShare,
                        metadata: partnerTxMetadata,
                    } as any
                });
            }

            // E. Stamp booking with full financial breakdown (lifetime totals)
            await tx.booking.update({
                where: { id: bookingId },
                data: {
                    platform_fee: totalPlatformDeduction,
                    commission_amount: servicePartnerShare,
                    gst_amount: gstAmount,
                    customer_gst_amount: customerGstAmount,
                    tds_amount: tdsAmount,
                    commission_rate_applied: split.platformCommissionRate,
                } as any
            });
        });

        // Notify Service Partner via Socket.IO
        if (servicePartnerUser) {
            try {
                const { getIO } = await import('../socket/socket.server');
                const io = getIO();
                io.of('/partner').to(servicePartnerUser.id).emit('PAYMENT_RECEIVED', {
                    amount: deltaPartnerShare,
                    totalOrderShare: servicePartnerShare,
                    bookingId: booking.id,
                    bookingNumber: booking.booking_number,
                });
                io.to(servicePartnerUser.id).emit('PAYMENT_RECEIVED', {
                    amount: deltaPartnerShare,
                    totalOrderShare: servicePartnerShare,
                    bookingId: booking.id,
                    bookingNumber: booking.booking_number,
                });
            } catch (err) {
                logger.warn('Socket notification failed for PAYMENT_RECEIVED:', err);
            }
        }
    }

    // Helper to update wallet and create transaction
    private async updateWallet(tx: any, userId: string, amount: number, category: string, type: string, bookingId: string, description: string) {
        const wallet = await this.getOrCreateWallet(tx, userId);

        const updatedWallet = await tx.wallet.update({
            where: { user_id: userId },
            data: {
                balance: { increment: amount },
                withdrawable_balance: { increment: amount },
            } as any
        });

        await tx.transaction.create({
            data: {
                user_id: userId,
                type,
                category,
                status: 'COMPLETED',
                amount,
                description,
                booking_id: bookingId,
                balance_before: wallet.balance,
                balance_after: updatedWallet.balance
            } as any
        });

        return updatedWallet;
    }

    private async getOrCreateWallet(tx: any, userId: string, role?: string) {
        let wallet = await tx.wallet.findUnique({ where: { user_id: userId } });
        if (!wallet) {
            const walletType = role === 'SERVICE_PARTNER' || role === 'BUSINESS_PARTNER' ? 'PROVIDER' : 'CUSTOMER';
            wallet = await tx.wallet.create({
                data: {
                    user_id: userId,
                    balance: 0,
                    withdrawable_balance: 0,
                    promo_balance: 0,
                    locked_balance: 0,
                    on_hold_balance: 0,
                    pending_payout: 0,
                    type: walletType,
                } as any
            });
        }
        return wallet;
    }

    /**
     * Deduct only promotional/referral wallet balance up to admin-configured booking % cap.
     * Can be used by any customer (even before RBI KYC) when booking services.
     */
    async applyPromoWalletForBooking(userId: string, bookingId: string, orderTotal: number) {
        if (orderTotal <= 0) return { promoUsed: 0 };
        const { maxPromoPercent } = await this.getPromoUsageConfig();
        if (maxPromoPercent <= 0) return { promoUsed: 0 };

        return prisma.$transaction(async (tx) => {
            const wallet = await tx.wallet.findUnique({ where: { user_id: userId } });
            const promoBalance = (wallet as any)?.promo_balance || 0;
            if (!wallet || promoBalance <= 0) {
                return { promoUsed: 0 };
            }

            const maxAllowed = parseFloat(((orderTotal * maxPromoPercent) / 100).toFixed(2));
            const promoUsed = parseFloat(Math.min(promoBalance, maxAllowed, wallet.balance).toFixed(2));
            if (promoUsed <= 0) {
                return { promoUsed: 0 };
            }

            const updatedWallet = await tx.wallet.update({
                where: { user_id: userId },
                data: {
                    balance: { decrement: promoUsed },
                    promo_balance: { decrement: promoUsed },
                } as any,
            });

            await tx.transaction.create({
                data: {
                    user_id: userId,
                    type: 'BOOKING_PAYMENT',
                    category: 'DEBIT',
                    status: 'COMPLETED',
                    amount: promoUsed,
                    description: `Promo/referral wallet credit (${maxPromoPercent}% max cap) applied to booking #${bookingId}`,
                    balance_before: wallet.balance,
                    balance_after: updatedWallet.balance,
                    booking_id: bookingId,
                    metadata: {
                        promo_used: promoUsed,
                        withdrawable_used: 0,
                        max_promo_percent: maxPromoPercent,
                    } as any,
                } as any,
            });

            return { promoUsed };
        });
    }

    async restorePromoWalletForBooking(userId: string, bookingId: string, promoAmount: number) {
        if (!promoAmount || promoAmount <= 0) return { restored: 0 };

        return prisma.$transaction(async (tx) => {
            const wallet = await tx.wallet.findUnique({ where: { user_id: userId } });
            if (!wallet) return { restored: 0 };

            const updatedWallet = await tx.wallet.update({
                where: { user_id: userId },
                data: {
                    balance: { increment: promoAmount },
                    promo_balance: { increment: promoAmount },
                } as any,
            });

            await tx.transaction.create({
                data: {
                    user_id: userId,
                    type: 'REFUND',
                    category: 'CREDIT',
                    status: 'COMPLETED',
                    amount: promoAmount,
                    description: `Promo/referral wallet credit restored for cancelled booking #${bookingId}`,
                    balance_before: wallet.balance,
                    balance_after: updatedWallet.balance,
                    booking_id: bookingId,
                    metadata: {
                        promo_restored: promoAmount,
                    } as any,
                } as any,
            });

            return { restored: promoAmount };
        });
    }

    // Internal method to process booking payment (Customer pays via Wallet)
    async processBookingPayment(userId: string, bookingId: string, amount: number, externalTx?: any) {
        const { maxPromoPercent } = await this.getPromoUsageConfig();

        const runPayment = async (tx: any) => {
            const wallet = await tx.wallet.findUnique({
                where: { user_id: userId },
            });

            if (!wallet) {
                throw new BadRequestError('Insufficient wallet balance');
            }

            // Check if upfront booking creation already applied promo_balance on this booking to avoid double 20% promo cap
            const bookingRecord = await tx.booking.findUnique({
                where: { id: bookingId },
                select: { wallet_promo_discount: true },
            });
            const promoAlreadyApplied = Number((bookingRecord as any)?.wallet_promo_discount || 0) > 0;

            const promoBalance = Math.max(0, Number((wallet as any).promo_balance || 0));
            const availableWithdrawable = this.getAvailableWithdrawable(wallet);
            const maxPromoAllowed = promoAlreadyApplied
                ? 0
                : parseFloat(((amount * maxPromoPercent) / 100).toFixed(2));
            const promoUsed = parseFloat(Math.min(promoBalance, maxPromoAllowed, Math.max(0, Number(wallet.balance || 0))).toFixed(2));
            const withdrawableNeeded = parseFloat(Math.max(0, amount - promoUsed).toFixed(2));

            if (wallet.balance < amount || availableWithdrawable < withdrawableNeeded) {
                if (promoBalance > promoUsed && !promoAlreadyApplied) {
                    throw new BadRequestError(
                        `Promo/referral credits can cover up to ${maxPromoPercent}% (₹${promoUsed}) per booking. Add ₹${Math.max(0, withdrawableNeeded - availableWithdrawable).toFixed(2)} more to pay the remainder.`
                    );
                }
                throw new BadRequestError('Insufficient wallet balance');
            }

            const withdrawableDec = Math.min(withdrawableNeeded, Math.max(0, Number((wallet as any).withdrawable_balance ?? availableWithdrawable)));

            const updatedWallet = await tx.wallet.update({
                where: { user_id: userId },
                data: {
                    balance: { decrement: amount },
                    ...(promoUsed > 0 ? { promo_balance: { decrement: promoUsed } } : {}),
                    ...(withdrawableDec > 0 ? { withdrawable_balance: { decrement: withdrawableDec } } : {}),
                } as any,
            });

            const transaction = await tx.transaction.create({
                data: {
                    user_id: userId,
                    type: 'BOOKING_PAYMENT',
                    category: 'DEBIT',
                    status: 'COMPLETED',
                    amount: amount,
                    description: `Payment for booking #${bookingId}`,
                    balance_before: wallet.balance,
                    balance_after: updatedWallet.balance,
                    booking_id: bookingId,
                    metadata: {
                        promo_used: promoUsed,
                        withdrawable_used: withdrawableDec,
                        max_promo_percent: maxPromoPercent,
                    } as any,
                } as any,
            });

            return { wallet: updatedWallet, transaction };
        };

        const result = externalTx
            ? await runPayment(externalTx)
            : await prisma.$transaction(runPayment);

        return result.transaction;
    }

    /**
     * Credit a booking cancellation/dispute refund directly to the customer's wallet
     */
    async creditCustomerRefund(userId: string, bookingId: string, amount: number, description?: string) {
        if (amount <= 0) {
            throw new BadRequestError('Refund amount must be positive');
        }

        const result = await prisma.$transaction(async (tx) => {
            const wallet = await this.getOrCreateWallet(tx, userId);

            const updatedWallet = await tx.wallet.update({
                where: { user_id: userId },
                data: {
                    balance: { increment: amount },
                    withdrawable_balance: { increment: amount },
                } as any,
            });

            const transaction = await tx.transaction.create({
                data: {
                    user_id: userId,
                    type: 'REFUND',
                    category: 'CREDIT',
                    status: 'COMPLETED',
                    amount,
                    description: description || `Refund for booking #${bookingId}`,
                    booking_id: bookingId,
                    balance_before: wallet.balance,
                    balance_after: updatedWallet.balance,
                    metadata: { bucket: 'withdrawable_balance' } as any,
                } as any,
            });

            return { wallet: updatedWallet, transaction };
        });

        return result.transaction;
    }

    // Deprecated/Legacy method support if needed, or remove
    async creditPartnerEarnings(_userId: string, bookingId: string, _amount: number) {
        // Redirect to new logic or keep for backward compatibility? 
        // Better to use distributeEarnings but that requires full booking context.
        // For now, let's keep a basic version or throw error to force update.
        return this.distributeEarnings(bookingId);
    }

    // Cron job to release held funds
    /**
     * Release held funds that have passed their cooling period
     * This should be called by a Cron job (e.g., every hour)
     */
    async releaseHeldFunds() {
        const now = new Date();

        // Find all HOLD transactions where release date has passed
        // Note: Check performance on large datasets. Index on metadata might be needed or specific column.
        // Prisma doesn't support JSON filtering easily on all DBs, but PostgreSQL does.
        // Assuming release_date was stored in metadata.hold_release_date

        // Ideally we should have a `release_at` column in Transaction or separate `Holds` table.
        // For MVP with current schema, we iterate or use raw query.
        // Or we can query `Transaction` where `category` = 'HOLD' AND `status` = 'COMPLETED' (meaning successfully held)

        // Better approach for MVP: Fetch all 'HOLD', check date in code (if volume low) OR use raw query.
        // Let's use a raw query for efficiency if possible, or simple fetch for now.

        const heldTransactions = await prisma.transaction.findMany({
            where: {
                category: 'HOLD',
            },
            take: 100 // Process in batches
        });

        let releasedCount = 0;

        for (const tx of heldTransactions) {
            const metadata = tx.metadata as any;
            // Check if release date has passed (default 24h if not set, or checks metadata)
            // For MVP, if status is 'COMPLETED' and category is 'HOLD', and it's created > 24 hours ago
            // Or if metadata has hold_release_date

            let releaseDate = new Date(tx.created_at.getTime() + 24 * 60 * 60 * 1000); // Default 24h
            if (metadata && metadata.hold_release_date) {
                releaseDate = new Date(metadata.hold_release_date);
            }

            if (releaseDate <= now) {
                await this.processRelease(tx.id);
                releasedCount++;
            }
        }

        return releasedCount;
    }

    private async processRelease(originalTxId: string) {
        await prisma.$transaction(async (trx) => {
            const originalTx = await trx.transaction.findUnique({ where: { id: originalTxId } });
            if (!originalTx || (originalTx.metadata as any)?.released) return;

            // 1. Move funds from OnHold to Balance
            // Note: In our distributeEarnings, we did balance += earnings AND on_hold += earnings.
            // This means 'balance' includes 'on_hold'.
            // So to release, we only decrement on_hold_balance.
            const wallet = await trx.wallet.update({
                where: { user_id: originalTx.user_id },
                data: {
                    on_hold_balance: { decrement: originalTx.amount }
                } as any
            });

            // 2. Create Release Transaction
            await trx.transaction.create({
                data: {
                    user_id: originalTx.user_id,
                    type: 'BOOKING_PAYMENT',
                    category: 'RELEASE',
                    status: 'COMPLETED',
                    amount: originalTx.amount,
                    description: `Release of held funds from booking`,
                    booking_id: originalTx.booking_id,
                    balance_before: wallet.balance,
                    balance_after: wallet.balance, // Balance total doesn't change
                    metadata: { original_transaction_id: originalTxId }
                } as any
            });

            // 3. Update original transaction metadata to mark as released
            await trx.transaction.update({
                where: { id: originalTxId },
                data: {
                    metadata: {
                        ...(originalTx.metadata as object),
                        released: true,
                        released_at: new Date()
                    }
                }
            });
        });
    }
}
