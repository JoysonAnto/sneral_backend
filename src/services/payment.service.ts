

import prisma from '../config/database';
import { BadRequestError } from '../utils/errors';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { CashfreeService } from './cashfree.service';

// Initialize Razorpay (if credentials are available)
let razorpay: Razorpay | null = null;

if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    razorpay = new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
}

interface CreatePaymentData {
    bookingId: string;
    amount: number;
    method: 'RAZORPAY' | 'STRIPE' | 'WALLET' | 'CASHFREE';
    type: 'ADVANCE' | 'FULL' | 'FINAL' | 'MILESTONE';
    milestoneId?: string;
}

export class PaymentService {
    private async finalizeMilestonePaymentIfApplicable(
        payment: {
            id: string;
            booking_id: string;
            pause_milestone_id?: string | null;
            gateway_response?: any;
        },
        baseAmount: number
    ) {
        const milestoneId =
            payment.pause_milestone_id ||
            payment.gateway_response?.milestone_id ||
            payment.gateway_response?.pause_milestone_id ||
            null;
        if (!milestoneId) return null;

        const milestoneModel = (prisma as any).bookingPauseMilestone;
        if (!milestoneModel?.findUnique) return null;

        const milestone = await milestoneModel.findUnique({ where: { id: milestoneId } });
        if (!milestone || milestone.booking_id !== payment.booking_id) return null;

        const updatedMilestone = await milestoneModel.update({
            where: { id: milestoneId },
            data: {
                payment_status: 'COMPLETED',
                paid_amount: parseFloat(Number(baseAmount || milestone.session_amount || 0).toFixed(2)),
                payment_id: payment.id,
                paid_at: milestone.paid_at || new Date(),
            },
        });

        try {
            const { WalletService } = await import('./wallet.service');
            await new WalletService().distributeMilestoneEarnings(milestoneId);
        } catch (earnErr) {
            console.error(`Failed distributing milestone earnings for ${milestoneId}:`, earnErr);
        }

        const freshMilestone = await milestoneModel.findUnique({ where: { id: milestoneId } }).catch(() => updatedMilestone);
        const freshBooking = await prisma.booking.findUnique({
            where: { id: payment.booking_id },
            include: { partner: true },
        }).catch(() => null);

        if (freshBooking) {
            try {
                const { getIO } = await import('../socket/socket.server');
                const io = getIO();
                const eventPayload = {
                    bookingId: freshBooking.id,
                    milestoneId,
                    sessionAmount: freshMilestone.session_amount,
                    paidAmount: freshMilestone.paid_amount,
                    partnerShareAmount: freshMilestone.partner_share_amount || 0,
                    workedHours: freshMilestone.worked_hours,
                    workedMinutes: freshMilestone.worked_minutes,
                    paymentStatus: 'COMPLETED',
                    pauseOtp: (freshBooking as any).pause_otp || freshMilestone.pause_otp || null,
                    remainingAmount: freshBooking.remaining_amount,
                };
                io.of('/customer').to(freshBooking.customer_id).emit('booking:pause_payment_completed', eventPayload);
                io.of('/customer').to(`booking:${freshBooking.id}`).emit('booking:pause_payment_completed', eventPayload);
                if (freshBooking.partner?.user_id) {
                    io.of('/partner').to(freshBooking.partner.user_id).emit('booking:pause_payment_completed', eventPayload);
                }
            } catch (sockErr) {
                console.warn(`Failed emitting pause_payment_completed for ${payment.booking_id}:`, sockErr);
            }
        }

        return freshMilestone;
    }
    private async recalculateAndUpdateBookingPayment(
        tx: any,
        bookingId: string,
        bookingTotalAmount: number
    ): Promise<{ isFullyPaid: boolean; totalBasePaid: number; remainingAmount: number }> {
        const completedPayments = await tx.payment.findMany({
            where: {
                booking_id: bookingId,
                payment_status: 'COMPLETED',
            },
        });
        const totalBasePaid = completedPayments.reduce((sum: number, p: any) => {
            const gResp = p.gateway_response as any;
            const baseAmt = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : p.amount;
            return sum + baseAmt;
        }, 0);
        const totalAmount = Number(bookingTotalAmount || 0);
        const isFullyPaid = totalBasePaid >= Math.max(0, totalAmount - 0.5);
        const remainingAmount = isFullyPaid
            ? 0
            : Math.max(0, Number((totalAmount - totalBasePaid).toFixed(2)));

        await tx.booking.update({
            where: { id: bookingId },
            data: {
                payment_status: isFullyPaid ? 'COMPLETED' : 'PARTIAL',
                remaining_amount: remainingAmount,
            },
        });

        return { isFullyPaid, totalBasePaid, remainingAmount };
    }

    private async broadcastBookingPaymentUpdate(bookingId: string) {
        try {
            const updated = await prisma.booking.findUnique({
                where: { id: bookingId },
                include: { partner: true },
            });
            if (!updated) return;
            const { getIO } = await import('../socket/socket.server');
            const io = getIO();
            const payload = {
                id: updated.id,
                bookingId: updated.id,
                status: updated.status,
                paymentStatus: updated.payment_status,
                payment_status: updated.payment_status,
                paymentMethod: updated.payment_method,
                payment_method: updated.payment_method,
                totalAmount: updated.total_amount,
                total_amount: updated.total_amount,
                remainingAmount: updated.remaining_amount,
                remaining_amount: updated.remaining_amount,
            };
            io.of('/customer').to(updated.customer_id).emit('booking:update', payload);
            if (updated.partner?.user_id) {
                io.of('/partner').to(updated.partner.user_id).emit('booking:update', payload);
            }
        } catch (err) {
            console.warn(`Failed to broadcast payment update for booking ${bookingId}:`, err);
        }
    }

    async createPayment(userId: string, data: CreatePaymentData) {
        // Verify booking exists and belongs to user
        const booking = await prisma.booking.findUnique({
            where: { id: data.bookingId },
        });

        if (!booking) {
            throw new BadRequestError('Booking not found');
        }

        if (booking.customer_id !== userId) {
            throw new BadRequestError('Unauthorized: Booking does not belong to you');
        }

        if (['CANCELLED', 'CANCELED', 'REJECTED', 'EXPIRED'].includes(String(booking.status || '').toUpperCase())) {
            throw new BadRequestError('Cannot pay for a cancelled or expired booking');
        }

        const normalizedType = data.type === 'FINAL' ? 'FULL' : data.type;

        if (booking.payment_status === 'COMPLETED' && Number(booking.remaining_amount || 0) <= 0.5) {
            throw new BadRequestError('This booking is already paid in full');
        }

        if (normalizedType === 'ADVANCE' && booking.payment_status === 'PARTIAL') {
            throw new BadRequestError('Advance payment has already been collected for this booking');
        }

        // Calculate actual paid base amount so ADVANCE/FULL/EXTENDED payments stay consistent under any advance % (30%–100%)
        const completedPayments = await prisma.payment.findMany({
            where: {
                booking_id: data.bookingId,
                payment_status: 'COMPLETED',
            },
            select: { amount: true, gateway_response: true },
        });
        const totalBasePaid = completedPayments.reduce((sum: number, p: any) => {
            const gResp = p.gateway_response as any;
            const baseAmt = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : Number(p.amount || 0);
            return sum + baseAmt;
        }, 0);
        const outstandingTotal = parseFloat(Math.max(0, Number(booking.total_amount || 0) - totalBasePaid).toFixed(2));

        // Calculate base amount based on payment type (ADVANCE vs MILESTONE from 70% pool vs FULL)
        let targetMilestone: any = null;
        let baseAmount = 0;

        if (normalizedType === 'MILESTONE') {
            const milestoneModel = (prisma as any).bookingPauseMilestone;
            if (data.milestoneId && milestoneModel?.findUnique) {
                targetMilestone = await milestoneModel.findUnique({ where: { id: data.milestoneId } });
            } else if (milestoneModel?.findFirst) {
                targetMilestone = await milestoneModel.findFirst({
                    where: { booking_id: data.bookingId, status: 'PENDING_OTP', payment_status: 'PENDING' },
                    orderBy: { created_at: 'desc' },
                });
            }
            if (!targetMilestone || targetMilestone.booking_id !== data.bookingId) {
                throw new BadRequestError('No pending hold milestone payment found for this booking');
            }
            if (targetMilestone.payment_status === 'COMPLETED') {
                throw new BadRequestError('This hold session has already been paid');
            }
            const requestedSessionAmt = Number(targetMilestone.session_amount || 0);
            baseAmount = parseFloat(Math.min(requestedSessionAmt, outstandingTotal).toFixed(2));
        } else if (normalizedType === 'ADVANCE') {
            baseAmount = parseFloat(Math.min(Number(booking.advance_amount || 0) || outstandingTotal, outstandingTotal).toFixed(2));
        } else {
            baseAmount = outstandingTotal;
        }

        if (baseAmount <= 0) {
            throw new BadRequestError('No payable balance remaining for this booking');
        }

        // Fetch dynamic platform fee per payment method
        const { PlatformSettingsService } = await import('./platform-settings.service');
        const settingsService = new PlatformSettingsService();
        
        let platformFee = 0;
        const methodKey = `platform_fee_${data.method.toLowerCase()}`;
        try {
            platformFee = await settingsService.getNumeric(methodKey);
        } catch (e) {
            // Default fallbacks if settings service fails or key is missing
            platformFee = data.method === 'WALLET' ? 0 : 15;
        }

        const totalAmount = parseFloat((baseAmount + platformFee).toFixed(2));

        if (data.method === 'WALLET') {
            // Process wallet payment + Payment record + booking totals atomically
            const { WalletService } = await import('./wallet.service');
            const walletService = new WalletService();

            const payment = await prisma.$transaction(async (tx) => {
                await walletService.processBookingPayment(userId, data.bookingId, totalAmount, tx);

                const createdPayment = await tx.payment.create({
                    data: {
                        booking_id: data.bookingId,
                        user_id: userId,
                        amount: totalAmount,
                        payment_method: 'WALLET',
                        payment_status: 'COMPLETED',
                        transaction_id: `WALLET_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                        ...(targetMilestone ? { pause_milestone_id: targetMilestone.id } : {}),
                        gateway_response: {
                            base_amount: baseAmount,
                            platform_fee: platformFee,
                            type: normalizedType,
                            ...(targetMilestone ? { milestone_id: targetMilestone.id } : {}),
                        } as any,
                    } as any,
                });

                await this.recalculateAndUpdateBookingPayment(
                    tx,
                    data.bookingId,
                    Number((booking as any).total_amount || 0)
                );

                return createdPayment;
            });

            if (targetMilestone) {
                await this.finalizeMilestonePaymentIfApplicable(payment as any, baseAmount);
            }

            await this.broadcastBookingPaymentUpdate(data.bookingId);

            // If booking is already COMPLETED (e.g., paid remaining online/wallet after job finished), distribute partner earnings
            if (booking.status === 'COMPLETED') {
                try {
                    await walletService.distributeEarnings(data.bookingId);
                } catch (earnErr) {
                    console.error(`Failed to distribute earnings after wallet payment for ${data.bookingId}:`, earnErr);
                }
            }

            // Confirm coupon redemption if applicable
            try {
                const { CouponService } = await import('./coupon.service');
                const couponService = new CouponService();
                await couponService.confirmCouponRedemption(data.bookingId);
            } catch (couponErr) {
                console.error(`Failed to confirm coupon redemption for booking ${data.bookingId}:`, couponErr);
            }

            // Confirm booking & begin searching for partners after upfront advance payment
            if (booking.status === 'PENDING') {
                const { BookingService } = await import('./booking.service');
                await new BookingService().confirmAndStartPartnerSearch(data.bookingId, userId);
            }

            return {
                paymentId: payment.id,
                amount: payment.amount,
                currency: 'INR',
                status: 'COMPLETED',
                method: 'WALLET',
                message: 'Payment successful via wallet',
            };
        } else if (data.method === 'RAZORPAY') {
            if (!razorpay) {
                throw new BadRequestError('Razorpay not configured');
            }

            // Create Razorpay order
            const order = await razorpay.orders.create({
                amount: Math.round(totalAmount * 100), // Razorpay expects amount in paise
                currency: 'INR',
                receipt: `ORDER_${data.bookingId}_${Date.now()}`,
                notes: {
                    bookingId: data.bookingId,
                    userId: userId,
                    type: data.type,
                    baseAmount: baseAmount.toString(),
                    platformFee: platformFee.toString()
                },
            });

            // Create payment record
            const payment = await prisma.payment.create({
                data: {
                    booking_id: data.bookingId,
                    user_id: userId,
                    amount: totalAmount,
                    payment_method: 'CARD', // Razorpay can be card/UPI/etc
                    payment_status: 'PENDING',
                    razorpay_order_id: order.id,
                    ...(targetMilestone ? { pause_milestone_id: targetMilestone.id } : {}),
                    gateway_response: {
                        base_amount: baseAmount,
                        platform_fee: platformFee,
                        type: normalizedType,
                        ...(targetMilestone ? { milestone_id: targetMilestone.id } : {}),
                    } as any,
                } as any,
            });

            return {
                paymentId: payment.id,
                orderId: order.id,
                amount: totalAmount,
                currency: 'INR',
                status: 'PENDING',
                razorpayKeyId: process.env.RAZORPAY_KEY_ID,
                message: 'Payment order created successfully',
            };
        } else if (data.method === 'CASHFREE') {
            const cashfreeService = new CashfreeService();
            
            // Get user details for Cashfree
            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            if (!user) {
                throw new BadRequestError('User not found');
            }

            const cashfreeOrderId = `ORDER_${data.bookingId}_${Date.now()}`;
            
            const cfOrder = await cashfreeService.createOrder(
                cashfreeOrderId,
                totalAmount,
                userId,
                user.phone_number || '',
                user.full_name,
                user.email
            );

            if (!cfOrder.success) {
                throw new BadRequestError(cfOrder.message || 'Failed to create Cashfree order');
            }

            // Create payment record
            const payment = await prisma.payment.create({
                data: {
                    booking_id: data.bookingId,
                    user_id: userId,
                    amount: totalAmount,
                    payment_method: 'CARD', // Generic for Cashfree
                    payment_status: 'PENDING',
                    cashfree_order_id: cashfreeOrderId,
                    ...(targetMilestone ? { pause_milestone_id: targetMilestone.id } : {}),
                    gateway_response: {
                        base_amount: baseAmount,
                        platform_fee: platformFee,
                        type: normalizedType,
                        ...(targetMilestone ? { milestone_id: targetMilestone.id } : {}),
                    } as any,
                } as any,
            });

            return {
                paymentId: payment.id,
                orderId: cashfreeOrderId,
                paymentSessionId: cfOrder.data.payment_session_id,
                amount: totalAmount,
                currency: 'INR',
                status: 'PENDING',
                method: 'CASHFREE',
                environment: process.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
                message: 'Cashfree payment session created successfully',
            };
        } else {
            throw new BadRequestError('Payment method not supported yet');
        }
    }

    async verifyPayment(paymentId: string, razorpayOrderId: string, razorpayPaymentId: string, signature: string, userId: string) {
        if (!razorpay) {
            throw new BadRequestError('Razorpay not configured');
        }

        const payment = await prisma.payment.findUnique({
            where: { id: paymentId },
            include: { booking: true },
        });

        if (!payment) {
            throw new BadRequestError('Payment record not found');
        }

        if (payment.user_id !== userId) {
            throw new BadRequestError('Unauthorized');
        }

        // Verify signature
        const generatedSignature = crypto
            .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
            .update(`${razorpayOrderId}|${razorpayPaymentId}`)
            .digest('hex');

        if (generatedSignature !== signature) {
            // Update payment as failed
            await prisma.payment.update({
                where: { id: paymentId },
                data: { payment_status: 'FAILED' },
            });

            // Release coupon redemption if applicable
            try {
                const { CouponService } = await import('./coupon.service');
                const couponService = new CouponService();
                await couponService.releaseCouponRedemption(payment.booking_id);
            } catch (couponErr) {
                console.error(`Failed to release coupon redemption for booking ${payment.booking_id}:`, couponErr);
            }

            throw new BadRequestError('Invalid payment signature');
        }

        // Payment verified - update records
        await prisma.$transaction(async (tx) => {
            // Update payment
            const updatedPayment = await tx.payment.update({
                where: { id: paymentId },
                data: {
                    payment_status: 'COMPLETED',
                    razorpay_payment_id: razorpayPaymentId,
                    razorpay_signature: signature,
                    paid_at: new Date(),
                    gateway_response: {
                        ...(payment.gateway_response as any),
                        razorpay_payment_id: razorpayPaymentId,
                    } as any,
                },
            });

            await this.recalculateAndUpdateBookingPayment(
                tx,
                payment.booking_id,
                Number((payment.booking as any).total_amount || 0)
            );

            // Calculate base amount for transaction record
            const gResp = updatedPayment.gateway_response as any;
            const baseAmount = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : payment.amount;

            // Create transaction record
            await tx.transaction.create({
                data: {
                    user_id: userId,
                    booking_id: payment.booking_id,
                    type: 'BOOKING_PAYMENT',
                    category: 'DEBIT',
                    status: 'COMPLETED',
                    amount: baseAmount,
                    description: `Payment for booking #${payment.booking.booking_number}`,
                    balance_before: 0,
                    balance_after: 0,
                } as any,
            });
        });

        const verifiedRazorBase = (payment.gateway_response as any)?.base_amount ?? payment.amount;
        await this.finalizeMilestonePaymentIfApplicable(payment as any, Number(verifiedRazorBase));

        // If booking was already marked COMPLETED, distribute earnings now
        if (payment.booking.status === 'COMPLETED') {
            try {
                const { WalletService } = await import('./wallet.service');
                const walletService = new WalletService();
                await walletService.distributeEarnings(payment.booking_id);
            } catch (err) {
                console.error(`Failed to distribute earnings for booking ${payment.booking_id}:`, err);
            }
        }

        // Confirm coupon redemption if applicable
        try {
            const { CouponService } = await import('./coupon.service');
            const couponService = new CouponService();
            await couponService.confirmCouponRedemption(payment.booking_id);
        } catch (couponErr) {
            console.error(`Failed to confirm coupon redemption for booking ${payment.booking_id}:`, couponErr);
        }

        if (payment.booking.status === 'PENDING') {
            try {
                const { BookingService } = await import('./booking.service');
                await new BookingService().confirmAndStartPartnerSearch(payment.booking_id, userId);
            } catch (confirmErr) {
                console.error(`Failed confirming booking after Razorpay payment ${payment.booking_id}:`, confirmErr);
            }
        }

        await this.broadcastBookingPaymentUpdate(payment.booking_id);

        return {
            status: 'COMPLETED',
            paymentId,
            message: 'Payment verified successfully',
        };
    }

    async verifyCashfreePayment(orderId: string, userId: string) {
        const cashfreeService = new CashfreeService();
        const result = await cashfreeService.getOrderStatus(orderId);

        if (!result.success) {
            throw new BadRequestError(result.message || 'Failed to verify payment with Cashfree');
        }

        const payment = await prisma.payment.findFirst({
            where: { cashfree_order_id: orderId },
            include: { booking: true }
        });

        if (!payment) {
            throw new BadRequestError('Payment record not found');
        }

        if (payment.user_id !== userId) {
            throw new BadRequestError('Unauthorized');
        }

        if (payment.payment_status === 'COMPLETED') {
            if (payment.booking.status === 'PENDING') {
                try {
                    const { BookingService } = await import('./booking.service');
                    await new BookingService().confirmAndStartPartnerSearch(payment.booking_id, userId);
                } catch (confirmErr) {
                    console.error(`Failed confirming booking after already-verified Cashfree payment ${payment.booking_id}:`, confirmErr);
                }
            }
            return {
                status: 'COMPLETED',
                paymentId: payment.id,
                message: 'Payment already verified',
            };
        }

        if (result.status === 'PAID') {
            // Process payment success
            await prisma.$transaction(async (tx) => {
                // Update payment
                const updatedPayment = await tx.payment.update({
                    where: { id: payment.id },
                    data: {
                        payment_status: 'COMPLETED',
                        paid_at: new Date(),
                        gateway_response: {
                            ...(payment.gateway_response as any),
                            ...result.data
                        } as any
                    },
                });

                await this.recalculateAndUpdateBookingPayment(
                    tx,
                    payment.booking_id,
                    Number((payment.booking as any).total_amount || 0)
                );

                const gResp = updatedPayment.gateway_response as any;
                const baseAmount = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : payment.amount;

                // Create transaction record
                await tx.transaction.create({
                    data: {
                        user_id: userId,
                        booking_id: payment.booking_id,
                        type: 'BOOKING_PAYMENT',
                        category: 'DEBIT',
                        status: 'COMPLETED',
                        amount: baseAmount,
                        description: `Payment for booking #${payment.booking.booking_number} via Cashfree`,
                        balance_before: 0,
                        balance_after: 0,
                    } as any,
                });
            });

            const verifiedCfBase = (payment.gateway_response as any)?.base_amount ?? payment.amount;
            await this.finalizeMilestonePaymentIfApplicable(payment as any, Number(verifiedCfBase));

            // If booking was already marked COMPLETED, distribute earnings now
            if (payment.booking.status === 'COMPLETED') {
                try {
                    const { WalletService } = await import('./wallet.service');
                    const walletService = new WalletService();
                    await walletService.distributeEarnings(payment.booking_id);
                } catch (err) {
                    console.error(`Failed to distribute earnings for booking ${payment.booking_id}:`, err);
                }
            }

            // Confirm coupon redemption if applicable
            try {
                const { CouponService } = await import('./coupon.service');
                const couponService = new CouponService();
                await couponService.confirmCouponRedemption(payment.booking_id);
            } catch (couponErr) {
                console.error(`Failed to confirm coupon redemption for booking ${payment.booking_id}:`, couponErr);
            }

            if (payment.booking.status === 'PENDING') {
                try {
                    const { BookingService } = await import('./booking.service');
                    await new BookingService().confirmAndStartPartnerSearch(payment.booking_id, userId);
                } catch (confirmErr) {
                    console.error(`Failed confirming booking after Cashfree payment ${payment.booking_id}:`, confirmErr);
                }
            }

            await this.broadcastBookingPaymentUpdate(payment.booking_id);

            return {
                status: 'COMPLETED',
                paymentId: payment.id,
                message: 'Payment verified successfully',
            };
        } else {
            // Update payment as failed or keep pending
            if (result.status === 'FAILED' || result.status === 'CANCELLED') {
                await prisma.payment.update({
                    where: { id: payment.id },
                    data: { payment_status: 'FAILED' }
                });

                // Release coupon redemption if applicable
                try {
                    const { CouponService } = await import('./coupon.service');
                    const couponService = new CouponService();
                    await couponService.releaseCouponRedemption(payment.booking_id);
                } catch (couponErr) {
                    console.error(`Failed to release coupon redemption for booking ${payment.booking_id}:`, couponErr);
                }
            }
            
            return {
                status: result.status,
                paymentId: payment.id,
                message: `Payment is in ${result.status} state`,
            };
        }
    }

    /**
     * Publicly reconcile a Cashfree booking payment or wallet top-up order from
     * a Cashfree WebView return redirect or verified PG webhook.
     */
    async reconcileCashfreeOrder(orderId: string): Promise<{
        status: string;
        mode: 'booking' | 'wallet';
        orderId: string;
        message: string;
    }> {
        const cleanOrderId = (orderId || '').trim();
        if (!cleanOrderId || !/^[A-Za-z0-9_-]{4,100}$/.test(cleanOrderId)) {
            return {
                status: 'NOT_FOUND',
                mode: 'booking',
                orderId: '',
                message: 'Invalid or missing order reference',
            };
        }

        if (cleanOrderId.startsWith('TOPUP_')) {
            const candidateTxs = await prisma.transaction.findMany({
                where: { type: 'WALLET_TOPUP' },
                orderBy: { created_at: 'desc' },
                take: 100,
            });
            const txRecord = candidateTxs.find(
                (t: any) => t.metadata?.cashfree_order_id === cleanOrderId
            );

            if (!txRecord) {
                return {
                    status: 'NOT_FOUND',
                    mode: 'wallet',
                    orderId: cleanOrderId,
                    message: 'Wallet top-up order not found',
                };
            }

            const { WalletService } = await import('./wallet.service');
            const walletResult = await new WalletService().verifyCashfreeTopup(
                txRecord.user_id,
                cleanOrderId
            );
            return {
                status: walletResult.status === 'COMPLETED' ? 'PAID' : String(walletResult.status || 'PENDING'),
                mode: 'wallet',
                orderId: cleanOrderId,
                message: walletResult.message || 'Wallet top-up checked',
            };
        }

        const payment = await prisma.payment.findFirst({
            where: { cashfree_order_id: cleanOrderId },
        });

        if (!payment) {
            return {
                status: 'NOT_FOUND',
                mode: 'booking',
                orderId: cleanOrderId,
                message: 'Order reference not found',
            };
        }

        const verifyResult = await this.verifyCashfreePayment(cleanOrderId, payment.user_id);
        return {
            status: verifyResult.status === 'COMPLETED' ? 'PAID' : String(verifyResult.status || 'PENDING'),
            mode: 'booking',
            orderId: cleanOrderId,
            message: verifyResult.message || 'Payment status checked',
        };
    }

    async handleCashfreeWebhook(
        rawBody: string,
        signature: string | undefined,
        timestamp: string | undefined,
        payload: any
    ) {
        const cashfreeService = new CashfreeService();
        const isValid = cashfreeService.verifyPGWebhookSignature(
            rawBody || JSON.stringify(payload || {}),
            timestamp || '',
            signature || ''
        );

        if (!isValid) {
            throw new BadRequestError('Invalid Cashfree webhook signature');
        }

        const orderId: string | undefined = payload?.data?.order?.order_id;
        if (!orderId) {
            return { handled: false, reason: 'missing_order_id' };
        }

        const reconciliation = await this.reconcileCashfreeOrder(orderId);
        return {
            handled: true,
            orderId,
            status: reconciliation.status,
            mode: reconciliation.mode,
        };
    }

    async processRefund(bookingId: string, amount: number, reason: string, _actorId: string) {
        const roundedAmount = parseFloat(Number(amount).toFixed(2));
        if (!Number.isFinite(roundedAmount) || roundedAmount <= 0) {
            throw new BadRequestError('Refund amount must be greater than zero');
        }

        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                payments: {
                    where: { payment_status: 'COMPLETED' },
                    orderBy: [{ paid_at: 'desc' }, { created_at: 'desc' }],
                },
                customer: true,
            },
        });

        if (!booking) {
            throw new BadRequestError('Booking not found');
        }

        const positivePayments = (booking.payments || []).filter((p) => Number(p.amount) > 0);
        const totalPaid = positivePayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);

        if (roundedAmount > totalPaid + 0.01) {
            throw new BadRequestError('Refund amount exceeds paid amount');
        }

        const { WalletService } = await import('./wallet.service');
        const walletService = new WalletService();
        const cashfreeService = new CashfreeService();

        let remaining = roundedAmount;
        const processedMethods: string[] = [];
        const refundRecords: any[] = [];

        for (let i = 0; i < positivePayments.length && remaining > 0.009; i++) {
            const p = positivePayments[i];
            const alreadyRefundedOnPayment = Number(p.refund_amount || 0);
            const refundableOnPayment = Math.max(0, Number(p.amount || 0) - alreadyRefundedOnPayment);
            if (refundableOnPayment <= 0) continue;

            const chunkAmount = parseFloat(Math.min(remaining, refundableOnPayment).toFixed(2));
            const uniqueRefundId = `REF_${booking.booking_number || bookingId.slice(0, 8)}_${Date.now()}_${i}`;
            const refundReasonText = reason || `Refund for booking #${booking.booking_number}`;

            if (p.cashfree_order_id) {
                const cfRes = await cashfreeService.createRefund(
                    p.cashfree_order_id,
                    chunkAmount,
                    uniqueRefundId,
                    refundReasonText
                );
                if (!cfRes.success) {
                    throw new BadRequestError(
                        cfRes.message || 'Cashfree refund initiation failed for original payment'
                    );
                }

                const newPaymentRefunded = parseFloat((alreadyRefundedOnPayment + chunkAmount).toFixed(2));
                await prisma.payment.update({
                    where: { id: p.id },
                    data: {
                        refund_amount: newPaymentRefunded,
                        refunded_at: new Date(),
                        refund_reason: refundReasonText,
                        refund_id: cfRes.refundId || uniqueRefundId,
                        refund_gateway: 'CASHFREE',
                        payment_status: newPaymentRefunded >= Number(p.amount) - 0.01 ? 'REFUNDED' : 'COMPLETED',
                    },
                });

                const ledgerRecord = await prisma.payment.create({
                    data: {
                        booking_id: bookingId,
                        user_id: booking.customer_id,
                        amount: -chunkAmount,
                        payment_method: p.payment_method,
                        payment_status: 'COMPLETED',
                        transaction_id: cfRes.refundId || uniqueRefundId,
                        refund_id: cfRes.refundId || uniqueRefundId,
                        refund_gateway: 'CASHFREE',
                        refund_reason: refundReasonText,
                        refunded_at: new Date(),
                        gateway_response: cfRes.data || undefined,
                    },
                });

                processedMethods.push('CASHFREE');
                refundRecords.push(ledgerRecord);
            } else if (razorpay && p.razorpay_payment_id) {
                const rzRefund = await razorpay.payments.refund(p.razorpay_payment_id, {
                    amount: Math.round(chunkAmount * 100),
                    notes: { reason: refundReasonText, bookingId },
                });

                const newPaymentRefunded = parseFloat((alreadyRefundedOnPayment + chunkAmount).toFixed(2));
                await prisma.payment.update({
                    where: { id: p.id },
                    data: {
                        refund_amount: newPaymentRefunded,
                        refunded_at: new Date(),
                        refund_reason: refundReasonText,
                        refund_id: rzRefund.id,
                        refund_gateway: 'RAZORPAY',
                        payment_status: newPaymentRefunded >= Number(p.amount) - 0.01 ? 'REFUNDED' : 'COMPLETED',
                    },
                });

                const ledgerRecord = await prisma.payment.create({
                    data: {
                        booking_id: bookingId,
                        user_id: booking.customer_id,
                        amount: -chunkAmount,
                        payment_method: p.payment_method,
                        payment_status: 'COMPLETED',
                        transaction_id: rzRefund.id || uniqueRefundId,
                        refund_id: rzRefund.id || uniqueRefundId,
                        refund_gateway: 'RAZORPAY',
                        refund_reason: refundReasonText,
                        refunded_at: new Date(),
                        gateway_response: rzRefund as any,
                    },
                });

                processedMethods.push('RAZORPAY');
                refundRecords.push(ledgerRecord);
            } else {
                // Wallet payment (or non-PG fallback) -> credit back to customer Snearal Wallet immediately
                await walletService.creditCustomerRefund(
                    booking.customer_id,
                    bookingId,
                    chunkAmount,
                    refundReasonText
                );

                const newPaymentRefunded = parseFloat((alreadyRefundedOnPayment + chunkAmount).toFixed(2));
                await prisma.payment.update({
                    where: { id: p.id },
                    data: {
                        refund_amount: newPaymentRefunded,
                        refunded_at: new Date(),
                        refund_reason: refundReasonText,
                        refund_id: uniqueRefundId,
                        refund_gateway: 'WALLET',
                        payment_status: newPaymentRefunded >= Number(p.amount) - 0.01 ? 'REFUNDED' : 'COMPLETED',
                    },
                });

                const ledgerRecord = await prisma.payment.create({
                    data: {
                        booking_id: bookingId,
                        user_id: booking.customer_id,
                        amount: -chunkAmount,
                        payment_method: 'WALLET',
                        payment_status: 'COMPLETED',
                        transaction_id: uniqueRefundId,
                        refund_id: uniqueRefundId,
                        refund_gateway: 'WALLET',
                        refund_reason: refundReasonText,
                        refunded_at: new Date(),
                    },
                });

                processedMethods.push('WALLET');
                refundRecords.push(ledgerRecord);
            }

            remaining = parseFloat((remaining - chunkAmount).toFixed(2));
        }

        const primaryMethod = processedMethods.includes('CASHFREE')
            ? 'CASHFREE'
            : processedMethods.includes('RAZORPAY')
                ? 'RAZORPAY'
                : 'WALLET';

        // Update booking refund tracking
        await prisma.booking.update({
            where: { id: bookingId },
            data: {
                refund_amount: { increment: roundedAmount } as any,
                payment_status: 'REFUNDED' as any,
            } as any,
        });

        // Notify customer about refund destination
        try {
            const { NotificationService } = await import('./notification.service');
            const notificationService = new NotificationService();
            const isPgRefund = primaryMethod === 'CASHFREE' || primaryMethod === 'RAZORPAY';
            await notificationService.createNotification(
                booking.customer_id,
                'BOOKING_REFUNDED',
                'Advance Refund Initiated',
                isPgRefund
                    ? `₹${roundedAmount.toFixed(0)} for booking #${booking.booking_number} has been refunded to your original payment source (${primaryMethod}). It reflects within 3–5 business days.`
                    : `₹${roundedAmount.toFixed(0)} for booking #${booking.booking_number} has been credited back to your Snearal Wallet immediately.`,
                {
                    bookingId,
                    bookingNumber: booking.booking_number,
                    refundAmount: roundedAmount,
                    refundMethod: primaryMethod,
                }
            );
        } catch (notifErr) {
            // Never fail the refund after financial settlement succeeds
            console.warn('Failed to send refund notification:', notifErr);
        }

        return {
            refundId: refundRecords[0]?.id,
            gatewayRefundId: refundRecords[0]?.refund_id,
            amount: roundedAmount,
            status: 'COMPLETED',
            method: primaryMethod,
            message:
                primaryMethod === 'WALLET'
                    ? 'Refund credited to customer Snearal Wallet'
                    : `Refund initiated via ${primaryMethod} to original payment source`,
        };
    }

    async getPaymentHistory(userId: string, filters: any) {
        const { page = 1, limit = 20, status } = filters;
        const skip = (page - 1) * limit;

        let where: any = { user_id: userId };

        if (status) {
            where.payment_status = status;
        }

        const [payments, total] = await Promise.all([
            prisma.payment.findMany({
                where,
                skip,
                take: Number(limit),
                include: {
                    booking: {
                        select: {
                            booking_number: true,
                            total_amount: true,
                        },
                    },
                },
                orderBy: { created_at: 'desc' },
            }),
            prisma.payment.count({ where }),
        ]);

        return {
            payments: payments.map(p => ({
                id: p.id,
                bookingNumber: p.booking?.booking_number,
                amount: p.amount,
                method: p.payment_method,
                status: p.payment_status,
                transactionId: p.transaction_id || p.razorpay_payment_id,
                createdAt: p.created_at,
            })),
            pagination: {
                page: Number(page),
                limit: Number(limit),
                total,
            },
        };
    }

    async handleRazorpayWebhook(payload: any, signature: string) {
        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
        if (!webhookSecret) {
            throw new Error('Razorpay webhook secret not configured');
        }

        const expectedSignature = crypto
            .createHmac('sha256', webhookSecret)
            .update(JSON.stringify(payload))
            .digest('hex');

        if (expectedSignature !== signature) {
            throw new BadRequestError('Invalid webhook signature');
        }

        const event = payload.event;
        const paymentData = payload.payload.payment.entity;

        if (event === 'payment.captured' || event === 'payment.authorized') {
            const orderId = paymentData.order_id;

            // Find payment record
            const payment = await prisma.payment.findFirst({
                where: { razorpay_order_id: orderId },
                include: { booking: true },
            });

            if (payment && payment.payment_status === 'PENDING') {
                // Process payment success (reusing logic or calling verify internally)
                // Actually, webhooks are a fallback for verify.
                await this.verifyPayment(
                    payment.id,
                    orderId,
                    paymentData.id, // razorpayPaymentId from webhook
                    'WEBHOOK_VERIFIED', // signature placeholder for webhook
                    payment.user_id!
                );
            }
        } else if (event === 'payment.failed') {
            const orderId = paymentData.order_id;
            await prisma.payment.updateMany({
                where: { razorpay_order_id: orderId, payment_status: 'PENDING' },
                data: { payment_status: 'FAILED' },
            });
        }

        return { received: true };
    }
}
