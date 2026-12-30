import prisma from '../config/database';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../utils/errors';
import { NotificationService } from './notification.service';
import { getIO } from '../socket/socket.server';
import logger from '../utils/logger';
import { AdminService } from './admin.service';
import { fcmService } from './fcm.service';
import { EmailService } from './email.service';
import { generateOTP } from '../utils/encryption';
import { PlatformSettingsService } from './platform-settings.service';
import { SpatialHexHelper } from '../utils/spatial-hex.helper';
import {
    buildNormalizedBookingFinancials,
    calculateEarningsSplit,
    DEFAULT_EARNINGS_CONFIG,
    round2,
} from '../utils/financials';
import { getActiveApprovedCategories } from '../utils/category-verification';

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

interface BookingItemData {
    serviceId?: string;
    service_id?: string;
    packageId?: string;
    package_id?: string;
    quantity: number;
    requiredPartnersCount?: number;
    required_partners_count?: number;
}

interface CreateBookingData {
    items: BookingItemData[];
    scheduledDate: string;
    scheduledTime: string;
    serviceAddress: string;
    serviceLatitude: number;
    serviceLongitude: number;
    contactName?: string;
    contact_name?: string;
    contactPhone?: string;
    contact_phone?: string;
    deferPartnerSearch?: boolean;
    defer_partner_search?: boolean;
    paymentMethod?: string;
    specialInstructions?: string;
    businessPartnerId?: string;
    dynamicMultiplier?: number;
    isScheduled?: boolean;
    bookingType?: 'instant' | 'scheduled';
    scheduledDateTime?: string;
    couponCode?: string;
    couponId?: string;
    useWalletPromo?: boolean;
    use_wallet_promo?: boolean;
    requiredPartnersCount?: number;
    required_partners_count?: number;
}

export class BookingService {
    private notificationService: NotificationService;
    private emailService: EmailService;

    constructor() {
        this.notificationService = new NotificationService();
        this.emailService = new EmailService();
    }

    async createBooking(customerId: string, data: CreateBookingData) {
        if (!data.items || data.items.length === 0) {
            throw new BadRequestError('No items provided');
        }

        if (String(data.paymentMethod || '').toUpperCase().trim() === 'CASH') {
            throw new BadRequestError('Cash payment is disabled. Please complete payment online or via Wallet in the Customer App.');
        }

        // 1. Fetch all services (deduplicate IDs so multi-package bookings on the same service work properly)
        const serviceIds = Array.from(
            new Set(data.items.map(item => (item.serviceId || item.service_id) as string).filter(Boolean))
        );
        const services = await prisma.service.findMany({
            where: { id: { in: serviceIds } },
            include: { category: true }
        });

        if (services.length !== serviceIds.length) {
            throw new NotFoundError('One or more services not found');
        }

        // Fetch any packages referenced in items
        const packageIds = Array.from(
            new Set(data.items.map(item => item.packageId || item.package_id).filter(Boolean) as string[])
        );
        const packages = packageIds.length > 0
            ? await prisma.servicePackage.findMany({ where: { id: { in: packageIds } } })
            : [];
        const packageMap = new Map(packages.map(p => [p.id, p]));

        // 2. Group items by Category preserving each specific requested line item + package
        const itemsByCategory = new Map<string, Array<{ service: (typeof services)[number]; itemData: BookingItemData }>>();
        const serviceMap = new Map(services.map(s => [s.id, s]));

        for (const item of data.items) {
            const sId = (item.serviceId || item.service_id)!;
            const service = serviceMap.get(sId)!;
            if (!service.is_active) throw new BadRequestError(`Service ${service.name} is inactive`);

            const categoryId = service.category_id;
            if (!itemsByCategory.has(categoryId)) {
                itemsByCategory.set(categoryId, []);
            }
            itemsByCategory.get(categoryId)!.push({ service, itemData: item });
        }

        // Fetch customer defaults + live earnings/tax/advance settings
        const [customerRecord, earningsConfig] = await Promise.all([
            prisma.user.findUnique({
                where: { id: customerId },
                select: { id: true, full_name: true, phone_number: true },
            }),
            new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG),
        ]);
        const advanceSettingPct = earningsConfig.bookingAdvancePercent;

        const resolvedContactName = (data.contactName || data.contact_name || customerRecord?.full_name || '').trim() || null;
        const resolvedContactPhone = (data.contactPhone || data.contact_phone || customerRecord?.phone_number || '').trim() || null;
        const deferSearch = Boolean(data.deferPartnerSearch || data.defer_partner_search);

        const createdBookings = [];
        const groupId = itemsByCategory.size > 1 ? `GRP${Date.now()}` : null; // Only group if multiple bookings

        // Validate coupon if provided
        let appliedCoupon: any = null;
        let remainingCouponDiscount = 0;
        if (data.couponCode || data.couponId) {
            const { CouponService } = await import('./coupon.service');
            const couponService = new CouponService();

            let grossOrderAmount = 0;
            for (const item of data.items) {
                const sId = (item.serviceId || item.service_id)!;
                const service = serviceMap.get(sId)!;
                const dynamicMultiplier = data.dynamicMultiplier || 1.0;
                const pkgId = item.packageId || item.package_id;
                const pkg = pkgId ? packageMap.get(pkgId) : null;
                const unitPrice = pkg ? pkg.price : service.base_price;
                grossOrderAmount += unitPrice * dynamicMultiplier * item.quantity;
            }

            const valResult = await couponService.validateCoupon(customerId, {
                code: data.couponCode,
                couponId: data.couponId,
                amount: grossOrderAmount,
                items: data.items.map(i => ({ serviceId: (i.serviceId || i.service_id)!, quantity: i.quantity })),
            });

            appliedCoupon = valResult.coupon;
            remainingCouponDiscount = valResult.discountAmount;
        }

        // 3. Create Booking for each Category
        for (const [_categoryId, categoryEntries] of itemsByCategory) {
            // Generate Booking Number
            const bookingNumber = `BK${Date.now()}${Math.floor(Math.random() * 1000)}`;

            // Calculate Totals for this Booking
            let originalSubtotal = 0;
            const bookingItemsData = [];
            let totalEstimatedDuration = 0;
            let maxRequiredPartners = Number(data.requiredPartnersCount || data.required_partners_count || 1);

            for (const { service, itemData } of categoryEntries) {
                const dynamicMultiplier = data.dynamicMultiplier || 1.0;
                const pkgId = itemData.packageId || itemData.package_id;
                const pkg = pkgId ? packageMap.get(pkgId) : null;
                const unitPrice = pkg ? pkg.price : service.base_price;
                const qty = Math.max(1, Number(itemData.quantity || 1));

                const itemPartners = Number(itemData.requiredPartnersCount || itemData.required_partners_count || (service.allows_multiple_partners ? qty : 1) || 1);
                if (itemPartners > maxRequiredPartners) {
                    maxRequiredPartners = itemPartners;
                }

                const effectiveMultiplier = (service.allows_multiple_partners && maxRequiredPartners > 1 && qty === 1)
                    ? maxRequiredPartners
                    : qty;
                const lineTotal = round2(unitPrice * dynamicMultiplier * effectiveMultiplier);

                originalSubtotal = round2(originalSubtotal + lineTotal);

                // Multiply shift/slot duration by quantity when 1 partner executes multiple shifts sequentially (e.g., 2 × 8h shifts = 16 hrs)
                const baseItemMinutes = pkg ? Math.round(Number(pkg.hours) * 60) : (service.duration || 60);
                const durationMultiplier = service.allows_multiple_partners ? 1 : qty;
                totalEstimatedDuration += baseItemMinutes * durationMultiplier;

                bookingItemsData.push({
                    service_id: service.id,
                    package_id: pkg ? pkg.id : null,
                    quantity: effectiveMultiplier,
                    unit_price: unitPrice,
                    total_price: lineTotal
                });
            }

            // Deduct coupon discount if applicable
            const bookingDiscount = appliedCoupon ? Math.min(remainingCouponDiscount, originalSubtotal) : 0;
            remainingCouponDiscount -= bookingDiscount;

            const discountedSubtotal = round2(Math.max(0, originalSubtotal - bookingDiscount));
            const customerGstAmount = earningsConfig.customerGstEnabled && earningsConfig.customerGstRate > 0
                ? round2(discountedSubtotal * earningsConfig.customerGstRate)
                : 0;
            const totalAmount = round2(discountedSubtotal + customerGstAmount);
            const advanceAmount = round2((totalAmount * advanceSettingPct) / 100);
            const remainingAmount = round2(totalAmount - advanceAmount);

            const computedEstDuration = totalEstimatedDuration > 0
                ? totalEstimatedDuration
                : categoryEntries.reduce((acc, e) => acc + (e.service.duration || 60), 0);
            const computedHourlyRate = computedEstDuration > 0
                ? round2(originalSubtotal / Math.max(0.5, computedEstDuration / 60))
                : round2(originalSubtotal);

            const requestedPaymentMethod = String(data.paymentMethod || '').toUpperCase().trim();
            const normalizedPaymentMethod =
                requestedPaymentMethod === 'WALLET'
                    ? 'WALLET'
                    : requestedPaymentMethod === 'CARD' || requestedPaymentMethod === 'NET_BANKING'
                        ? requestedPaymentMethod
                        : 'UPI';

            // Create Booking Record
            const booking = await prisma.booking.create({
                data: {
                    booking_number: bookingNumber,
                    group_id: groupId,
                    customer_id: customerId,
                    status: 'PENDING',
                    scheduled_date: new Date(data.scheduledDate),
                    scheduled_time: data.scheduledTime,
                    service_address: data.serviceAddress,
                    service_latitude: data.serviceLatitude,
                    service_longitude: data.serviceLongitude,
                    contact_name: resolvedContactName,
                    contact_phone: resolvedContactPhone,
                    total_amount: totalAmount,
                    customer_gst_amount: customerGstAmount,
                    advance_amount: advanceAmount,
                    remaining_amount: remainingAmount,
                    hourly_rate: computedHourlyRate,
                    coupon_id: bookingDiscount > 0 && appliedCoupon ? appliedCoupon.id : null,
                    discount_amount: bookingDiscount,
                    payment_method: normalizedPaymentMethod as any,
                    payment_status: 'PENDING',
                    special_instructions: data.specialInstructions,
                    business_partner_id: data.businessPartnerId,
                    dynamic_multiplier: data.dynamicMultiplier || 1.0,
                    is_scheduled: data.isScheduled === true,
                    booking_type: data.bookingType === 'scheduled' ? 'SCHEDULED' : 'INSTANT',
                    scheduled_date_time: data.scheduledDateTime ? new Date(data.scheduledDateTime) : (data.isScheduled ? new Date(data.scheduledDate) : null),
                    estimated_duration: computedEstDuration,
                    required_partners_count: maxRequiredPartners,
                    assigned_partners_count: 0,
                    items: {
                        create: bookingItemsData
                    },
                    status_history: {
                        create: {
                            status: 'PENDING',
                            changed_by: customerId,
                            notes: deferSearch && advanceAmount > 0
                                ? 'Booking created — awaiting advance part-payment confirmation'
                                : 'Booking created'
                        }
                    }
                } as any,
                include: {
                    items: { include: { service: { include: { category: true } } } },
                    customer: { select: { id: true, email: true, full_name: true, phone_number: true } }
                }
            });

            // Create coupon redemption record if coupon was applied
            if (appliedCoupon && bookingDiscount > 0) {
                try {
                    const { CouponService } = await import('./coupon.service');
                    const couponService = new CouponService();
                    await couponService.reserveCouponRedemption(
                        appliedCoupon.id,
                        customerId,
                        booking.id,
                        bookingDiscount,
                        originalSubtotal
                    );
                } catch (redemptionErr) {
                    logger.error(`Failed to record coupon redemption for booking ${booking.id}:`, redemptionErr);
                }
            }

            // Apply promotional/referral wallet balance up to admin-configured % cap (no KYC required)
            const applyPromo = data.useWalletPromo === true || data.use_wallet_promo === true;
            if (applyPromo && booking.total_amount > 0) {
                try {
                    const { WalletService } = await import('./wallet.service');
                    const walletService = new WalletService();
                    const { promoUsed } = await walletService.applyPromoWalletForBooking(
                        customerId,
                        booking.id,
                        discountedSubtotal
                    );
                    if (promoUsed > 0) {
                        const nextDiscountedSub = round2(Math.max(0, discountedSubtotal - promoUsed));
                        const nextCustomerGst = earningsConfig.customerGstEnabled && earningsConfig.customerGstRate > 0
                            ? round2(nextDiscountedSub * earningsConfig.customerGstRate)
                            : 0;
                        const updatedTotal = round2(nextDiscountedSub + nextCustomerGst);
                        const updatedAdvance = round2((updatedTotal * advanceSettingPct) / 100);
                        const updatedRemaining = round2(updatedTotal - updatedAdvance);
                        await prisma.booking.update({
                            where: { id: booking.id },
                            data: {
                                total_amount: updatedTotal,
                                customer_gst_amount: nextCustomerGst,
                                advance_amount: updatedAdvance,
                                remaining_amount: updatedRemaining,
                                wallet_promo_discount: promoUsed,
                            } as any,
                        });
                        booking.total_amount = updatedTotal;
                        (booking as any).customer_gst_amount = nextCustomerGst;
                        booking.advance_amount = updatedAdvance;
                        booking.remaining_amount = updatedRemaining;
                        (booking as any).wallet_promo_discount = promoUsed;
                    }
                } catch (promoErr) {
                    logger.error(`Failed applying promo wallet credits to booking ${booking.id}:`, promoErr);
                }
            }

            createdBookings.push(booking);

            // When advance part-payment is required upfront, defer partner search until advance is paid
            if (deferSearch && booking.advance_amount > 0) {
                logger.info(`Booking ${booking.booking_number} awaiting advance payment (₹${booking.advance_amount}) before searching partners.`);
            } else {
                this.broadcastBookingCreated(booking);
                if (data.businessPartnerId) {
                    await this.assignToBusinessPartner(booking, data.businessPartnerId, customerId);
                } else {
                    await this.updateBookingStatus(booking.id, 'SEARCHING_PARTNER', customerId, 'Finding available partners');
                    this.findAndNotifyPartners(booking.id).catch(err => logger.error(`Assignment error for ${booking.id}:`, err));
                }
            }
        }

        return createdBookings;
    }

    /**
     * Confirm booking after advance part-payment completes and begin searching/assigning partners.
     */
    async confirmAndStartPartnerSearch(bookingId: string, actorUserId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: { include: { category: true } } } },
                customer: { select: { id: true, email: true, full_name: true, phone_number: true } },
            },
        });

        if (!booking || booking.status !== 'PENDING') {
            return;
        }

        // Atomic transition from PENDING so concurrent verify/retry calls never send duplicate pushes
        const targetInitialStatus = booking.business_partner_id ? 'PENDING_ASSIGNMENT' : 'SEARCHING_PARTNER';
        const claimed = await prisma.booking.updateMany({
            where: { id: bookingId, status: 'PENDING' },
            data: { status: targetInitialStatus as any },
        });
        if (claimed.count === 0) {
            return;
        }

        this.broadcastBookingCreated(booking);

        try {
            // broadcastBookingCreated already dispatches the FCM push via notifyCustomerBookingCreated
            await this.notificationService.createNotification(
                booking.customer_id,
                'BOOKING_CONFIRMED',
                'Booking Confirmed',
                `Advance payment received for #${booking.booking_number}. Finding a verified partner near your selected location.`,
                { bookingId: booking.id },
                { sendPush: false }
            );
        } catch (err) {
            logger.warn(`Failed creating confirmation notification for booking ${bookingId}:`, err);
        }

        if (booking.business_partner_id) {
            await this.assignToBusinessPartner(booking, booking.business_partner_id, actorUserId);
        } else {
            await this.updateBookingStatus(
                booking.id,
                'SEARCHING_PARTNER',
                actorUserId,
                'Advance payment verified — booking confirmed, searching for partners'
            );
            this.findAndNotifyPartners(booking.id).catch(err =>
                logger.error(`Assignment error after advance payment for ${booking.id}:`, err)
            );
        }
    }

    private async assignToBusinessPartner(booking: any, businessPartnerId: string, customerId: string) {
        logger.info(`Direct booking for Business Partner: ${businessPartnerId}`);
        await this.updateBookingStatus(
            booking.id,
            'PENDING_ASSIGNMENT',
            customerId,
            'Waiting for Business Partner to assign a technician'
        );

        const bp = await prisma.businessPartner.findUnique({ where: { id: businessPartnerId } });
        if (bp) {
            const io = getIO();
            io.of('/partner').to(bp.user_id).emit('new_booking', {
                id: booking.id,
                bookingNumber: booking.booking_number,
                // Summary of services in this booking
                service: booking.items.map((i: any) => i.service.name).join(', '),
                customer: booking.customer?.full_name || 'Guest',
                isScheduled: (booking as any).is_scheduled,
                bookingType: (booking as any).booking_type === 'SCHEDULED' ? 'scheduled' : 'instant',
                scheduledDateTime: (booking as any).scheduled_date_time
            });
        }
    }

    /**
     * Find available partners and notify them about a new booking
     */
    public async findAndNotifyPartners(bookingId: string): Promise<void> {
        try {
            const { PartnerMatchingService } = await import('./partner-matching.service');
            const matchingService = new PartnerMatchingService();

            // Record initial Wave 1 radius (2 km)
            await prisma.booking.update({
                where: { id: bookingId },
                data: { current_search_radius: 2.0 } as any
            });

            // Find available partners in 2 km
            const partners = await matchingService.findAvailablePartners(bookingId, 2.0);

            // Update status to SEARCHING_PARTNER
            await this.updateBookingStatus(
                bookingId,
                'SEARCHING_PARTNER',
                'system',
                'Searching for available partners within 2 km'
            );

            // Get booking details for notification
            const booking = await prisma.booking.findUnique({
                where: { id: bookingId },
                include: {
                    items: {
                        include: {
                            service: {
                                include: {
                                    category: true,
                                },
                            },
                        },
                    },
                    customer: {
                        select: {
                            id: true,
                            full_name: true,
                        },
                    },
                },
            });

            if (!booking) return;

            const durationMinutes = booking.estimated_duration || 60;
            const durationHours = Number((durationMinutes / 60).toFixed(1));
            const attempt = ((booking as any).retry_count || 0) + 1;

            // Emit wave 1 socket event to customer
            const io = getIO();
            io.of('/customer').to(booking.customer_id).emit('booking:search_expanded', {
                bookingId: booking.id,
                wave: 1,
                currentRadius: 2.0,
                attempt,
                maxAttempts: 3,
                message: 'Finding available service partners within 2 km...'
            });

            if (partners.length === 0) {
                logger.warn(`No Wave 1 partners found within 2 km for booking: ${bookingId}. Progressive search cron will expand to 5km, 8km, and 12km.`);
                return;
            }

            const serviceItem = booking.items[0];
            const earningsConfig = await new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG);
            const expectedSplit = calculateEarningsSplit({
                totalAmount: Number(booking.total_amount || 0),
                materialCost: Number((booking as any).material_cost || 0),
                customerGstAmount: Number((booking as any).customer_gst_amount || 0),
                config: earningsConfig,
            });

            // Notify all matching partners via Socket.IO
            for (const partner of partners) {
                try {
                    logger.info(`[SOCKET_DEBUG] Attempting to notify partner ${partner.user.full_name} in room: ${partner.user_id}`);

                    // Send real-time notification via Socket.IO in partner namespace
                    io.of('/partner').to(partner.user_id).emit('new_job', {
                        id: booking.id,
                        bookingNumber: booking.booking_number,
                        service: {
                            name: serviceItem.service.name,
                            category: serviceItem.service.category.name,
                        },
                        customer: {
                            name: (booking as any).contact_name || booking.customer.full_name,
                        },
                        address: booking.service_address,
                        location: booking.service_address,
                        amount: Number(booking.total_amount),
                        price: Number(booking.total_amount),
                        partnerEarning: expectedSplit.partnerNetEarning,
                        partnerNetEarning: expectedSplit.partnerNetEarning,
                        partnerShareRate: expectedSplit.partnerShareRate,
                        platformCommission: expectedSplit.platformCommission,
                        platformCommissionRate: expectedSplit.platformCommissionRate,
                        gstOnCommission: expectedSplit.gstOnCommission,
                        gstBorneBy: expectedSplit.gstBorneBy,
                        tdsAmount: expectedSplit.tdsAmount,
                        tdsRate: expectedSplit.tdsRate,
                        businessPartnerShare: expectedSplit.businessPartnerShare,
                        durationMinutes,
                        durationHours,
                        scheduledDate: booking.scheduled_date,
                        scheduledTime: booking.scheduled_time,
                        distance: partner.distance,
                        distanceKm: partner.distance,
                        isScheduled: (booking as any).is_scheduled,
                        bookingType: (booking as any).booking_type === 'SCHEDULED' ? 'scheduled' : 'instant',
                        scheduledDateTime: (booking as any).scheduled_date_time
                    });

                    // Check if room exists (debug hint)
                    const room = io.of('/partner').adapter.rooms.get(partner.user_id);
                    if (!room) {
                        logger.warn(`[SOCKET_DEBUG] Warning: No connected socket found in room: ${partner.user_id}. Partner might be offline or in wrong namespace.`);
                    } else {
                        logger.info(`[SOCKET_DEBUG] Success: Confirmed ${room.size} socket(s) in room: ${partner.user_id}`);
                    }

                    // Create persistent notification
                    await this.notificationService.createNotification(
                        partner.user_id,
                        'NEW_BOOKING',
                        'New Service Request',
                        `${serviceItem.service.name} (${durationHours} hrs) • ${partner.distance ? `${partner.distance.toFixed(1)} km away • ` : ''}₹${Number(booking.total_amount).toFixed(0)} • ${booking.service_address}`,
                        { bookingId: booking.id }
                    );

                    // FCM push for new job (works even when app is in background)
                    fcmService.notifyPartnerNewJob(
                        partner.user_id,
                        booking.id,
                        booking.booking_number,
                        serviceItem.service.name,
                        Number(booking.total_amount),
                        partner.distance,
                        booking.service_address,
                        durationHours
                    ).catch(err => logger.warn('[FCM] notifyPartnerNewJob failed:', err));

                    logger.info(`Notified partner ${partner.user.full_name} about booking ${booking.booking_number}`);
                } catch (error) {
                    logger.error(`Failed to notify partner ${partner.user.id}:`, error);
                }
            }

            logger.info(`Successfully notified ${partners.length} partners about booking ${booking.booking_number}`);
        } catch (error) {
            logger.error('Error in findAndNotifyPartners:', error);
            throw error;
        }
    }

    async getBookingById(bookingId: string, userId: string, userRole: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: {
                    include: {
                        package: true,
                        service: {
                            include: {
                                category: true,
                            },
                        },
                    },
                },
                customer: {
                    select: {
                        id: true,
                        email: true,
                        full_name: true,
                        phone_number: true,
                        profile: true,
                    },
                },
                partner: {
                    include: {
                        category: {
                            select: {
                                id: true,
                                name: true,
                            },
                        },
                        user: {
                            select: {
                                id: true,
                                email: true,
                                full_name: true,
                                phone_number: true,
                                profile: {
                                    select: {
                                        avatar_url: true,
                                        bio: true,
                                        city: true,
                                    },
                                },
                            },
                        },
                    },
                },
                assigned_partners: {
                    include: {
                        partner: {
                            select: {
                                id: true,
                                user_id: true,
                                user: {
                                    select: {
                                        full_name: true,
                                        phone_number: true,
                                    },
                                },
                            },
                        },
                    },
                },
                payments: true,
                reviews: true,
                status_history: {
                    orderBy: {
                        created_at: 'desc',
                    },
                },
                pause_milestones: {
                    orderBy: {
                        created_at: 'desc',
                    },
                },
            },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        // Check permissions
        const isAssignedPartner = (booking as any).assigned_partners?.some(
            (ap: any) =>
                ap.partner?.user_id === userId &&
                !['CANCELLED', 'CANCELLED_BY_PARTNER', 'REASSIGNED'].includes(ap.status)
        );
        const isSelf = booking.customer_id === userId || booking.partner?.user_id === userId || isAssignedPartner;
        const isAdmin = userRole === 'SUPER_ADMIN' || userRole === 'ADMIN';
        // Special case for partners viewing broadcasted jobs
        let isEligiblePartner = false;
        if (userRole === 'SERVICE_PARTNER' && !isSelf && !isAdmin) {
            const partner = await prisma.servicePartner.findUnique({
                where: { user_id: userId },
                select: {
                    id: true,
                    category_id: true,
                    services: {
                        select: {
                            service_id: true,
                        },
                    },
                }
            });
            const isAwaitingAdvance =
                booking.status === 'PENDING' &&
                booking.payment_status === 'PENDING' &&
                ((booking as any).advance_amount || 0) > 0;

            if (partner && !isAwaitingAdvance && (booking.status === 'SEARCHING_PARTNER' || booking.status === 'PENDING')) {
                const partnerServiceIds = new Set(partner.services.map(s => s.service_id));
                // Check if any item in booking matches partner's category or mapped services
                const hasMatchingOffering = booking.items.some(
                    item =>
                        (partner.category_id && item.service.category_id === partner.category_id) ||
                        partnerServiceIds.has(item.service_id)
                );
                if (hasMatchingOffering) {
                    isEligiblePartner = true;
                }
            }
        }

        if (!isSelf && !isAdmin && !isEligiblePartner) {
            throw new UnauthorizedError('Access denied');
        }

        // Normalize response for mobile app consistency
        const b = booking as any;

        // CUSTOMER PRIVACY: Only show coordinates after acceptance or for self/admin
        const showCoordinates = isSelf || isAdmin || (booking.status !== 'SEARCHING_PARTNER' && booking.status !== 'PENDING' && booking.partner_id !== null);

        if (showCoordinates) {
            // Add top-level latitude/longitude for navigation screens
            b.latitude = b.service_latitude;
            b.longitude = b.service_longitude;
        } else {
            // Null or omit coordinates if not assigned
            b.latitude = null;
            b.longitude = null;
        }

        const settingsService = new PlatformSettingsService();
        const [earningsConfig, partnerCancelBlockDistanceKm] = await Promise.all([
            settingsService.getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG),
            settingsService.getPartnerCancelBlockDistanceKm().catch(() => 1.0),
        ]);
        const financials = buildNormalizedBookingFinancials(b, earningsConfig);
        Object.assign(b, financials);
        b.partnerCancelBlockDistanceKm = partnerCancelBlockDistanceKm;

        b.scheduledDate = b.scheduled_date;
        b.isScheduled = b.is_scheduled;
        b.bookingType = b.booking_type === 'SCHEDULED' ? 'scheduled' : 'instant';
        b.scheduledDateTime = b.scheduled_date_time;
        b.retryCount = b.retry_count || 0;
        b.searchAttempt = (b.retry_count || 0) + 1;
        b.maxSearchAttempts = 3;
        b.startedAt = b.started_at || null;
        b.hourlyRate = (typeof b.hourly_rate === 'number' && b.hourly_rate > 0)
            ? Number(b.hourly_rate)
            : this.resolveBookingHourlyRate(b);
        b.workHours = financials.totalHours;

        if (b.status === 'IN_PROGRESS' && b.started_at) {
            const liveOvertime = this.computeDurationAndOvertime(b);
            b.accruedOvertimeMinutes = liveOvertime.overtimeMinutes;
            b.accruedOvertimeCharge = liveOvertime.overtimeCharge;
            b.overtimePerMinuteRate = liveOvertime.perMinuteRate;
            b.overtime_charge = liveOvertime.overtimeCharge;
            b.overtimeCharge = liveOvertime.overtimeCharge;
        } else {
            b.accruedOvertimeMinutes = 0;
            b.accruedOvertimeCharge = round2(Number(b.overtime_charge || 0));
            b.overtimePerMinuteRate = round2(Number(b.hourlyRate || 0) / 60);
        }

        const acceptedTimestamp = b.partner_accepted_at || b.partner_assigned_at || null;
        b.partnerAcceptedAt = acceptedTimestamp;
        b.arrivalPromiseMinutes = 30;
        b.estimatedArrivalTime = acceptedTimestamp
            ? new Date(new Date(acceptedTimestamp).getTime() + 30 * 60000).toISOString()
            : null;
        b.etaMinutes = b.estimatedArrivalTime
            ? Math.max(0, Math.ceil((new Date(b.estimatedArrivalTime).getTime() - Date.now()) / 60000))
            : null;

        this.enrichPauseMilestonesFields(b, userRole);

        if (b.partner) {
            const partnerPhoto = b.partner.user?.profile?.avatar_url || null;
            b.partner = {
                ...b.partner,
                photo: partnerPhoto,
                rating: b.partner.avg_rating,
            };
            b.service_partner = {
                ...b.partner,
                kycStatus: b.partner.kyc_status,
                availabilityStatus: b.partner.availability_status
            };
        }

        return b;
    }

    async retryPartnerSearch(bookingId: string, customerUserId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }
        if (booking.customer_id !== customerUserId) {
            throw new UnauthorizedError('Access denied');
        }
        if (!['SEARCHING_PARTNER', 'PARTNER_NOT_FOUND'].includes(booking.status)) {
            throw new BadRequestError(`Cannot retry partner search when booking status is ${booking.status}`);
        }
        if ((booking.retry_count || 0) >= 2) {
            throw new BadRequestError('Maximum of 3 partner search attempts reached');
        }

        const nextRetryCount = (booking.retry_count || 0) + 1;
        await prisma.booking.update({
            where: { id: bookingId },
            data: {
                retry_count: nextRetryCount,
                current_search_radius: 2.0,
            },
        });

        await this.findAndNotifyPartners(bookingId);

        const updated = await this.getBookingById(bookingId, customerUserId, 'CUSTOMER');
        const io = getIO();
        io.of('/customer').to(customerUserId).emit('booking:retry_started', {
            bookingId,
            status: 'SEARCHING_PARTNER',
            attempt: nextRetryCount + 1,
            maxAttempts: 3,
        });

        return updated;
    }

    async getAllBookings(filters: any, userId: string, userRole: string) {
        const page = Number(filters.page) || 1;
        const limit = Number(filters.limit) || 10;
        const status = filters.status;
        const customerId = filters.customerId;
        const partnerId = filters.partnerId;
        const startDate = filters.startDate;
        const endDate = filters.endDate;
        const type = filters.type; // 'instant' or 'scheduled'

        const skip = (page - 1) * limit;

        // Build where clause based on role
        let where: any = {};
        let currentPartner: any = null;

        if (userRole === 'CUSTOMER') {
            where.customer_id = userId;
        } else if (userRole === 'SERVICE_PARTNER') {
            currentPartner = await prisma.servicePartner.findUnique({
                where: { user_id: userId },
            });

            if (currentPartner) {
                // Determine which bookings this partner is eligible to see
                const orConditions: any[] = [
                    {
                        AND: [
                            { partner_id: currentPartner.id },
                            { status: { not: 'CANCELLED' } } // Hide cancelled jobs from the main jobs list
                        ]
                    }
                ];

                // If approved and has active approved categories, see unassigned searching jobs strictly in those categories
                const activeApprovedCategories = getActiveApprovedCategories(currentPartner as any);
                if (currentPartner.kyc_status === 'APPROVED' && activeApprovedCategories.length > 0) {
                    orConditions.push({
                        AND: [
                            { partner_id: null },
                            {
                                OR: [
                                    { status: 'SEARCHING_PARTNER' },
                                    { status: 'PENDING', payment_status: { not: 'PENDING' } },
                                ],
                            },
                            { items: { some: { service: { category_id: { in: activeApprovedCategories } } } } }
                        ]
                    });
                }

                where = { OR: orConditions };
            } else {
                console.log(`[DEBUG_API] No currentPartner found for user_id ${userId}`);
            }
        } else if (userRole === 'BUSINESS_PARTNER') {
            // Business partners can see bookings of their service partners
            const businessPartner = await prisma.businessPartner.findUnique({
                where: { user_id: userId },
                include: {
                    service_partners: true,
                },
            });
            if (businessPartner) {
                where.partner_id = {
                    in: businessPartner.service_partners.map(sp => sp.id),
                };
            } else {
                // If no business partner profile found, return no bookings
                where.id = 'none';
            }
        }

        // Apply additional filters
        if (status) {
            const validStatuses = [
                'PENDING', 'SEARCHING_PARTNER', 'PARTNER_ASSIGNED', 'PARTNER_ACCEPTED',
                'IN_PROGRESS', 'PAUSED', 'COMPLETED', 'CANCELLED', 'RATED',
                'PARTNER_NOT_FOUND', 'PENDING_ASSIGNMENT', 'PARTNER_ARRIVED'
            ];

            if (typeof status === 'string' && status.includes(',')) {
                const statusArray = status.split(',')
                    .map(s => s.trim().toUpperCase())
                    .filter(s => validStatuses.includes(s));
                if (statusArray.length > 0) {
                    where.status = { in: statusArray };
                }
            } else if (validStatuses.includes(status.toUpperCase())) {
                where.status = status.toUpperCase();
            }
        }
        if (customerId) where.customer_id = customerId;
        if (partnerId) where.partner_id = partnerId;
        if (startDate || endDate) {
            where.scheduled_date = {};
            if (startDate) where.scheduled_date.gte = new Date(startDate);
            if (endDate) where.scheduled_date.lte = new Date(endDate);
        }

        if (type) {
            where.booking_type = type.toUpperCase() === 'SCHEDULED' ? 'SCHEDULED' : 'INSTANT';
        }

        let bookings: any[] = [];
        let total = 0;

        try {
            // For Service Partners looking for broad-casted jobs, we ignore pagination temporarily 
            // if we need to filter by distance in-memory (unless we had PostGIS)
            const results = await Promise.all([
                prisma.booking.findMany({
                    where,
                    skip: (userRole === 'SERVICE_PARTNER' && status === 'SEARCHING_PARTNER') ? 0 : skip,
                    take: (userRole === 'SERVICE_PARTNER' && status === 'SEARCHING_PARTNER') ? 100 : limit, // Fetch more for radius filtering
                    orderBy: { created_at: 'desc' },
                    include: {
                        items: { include: { package: true, service: { include: { category: true } } } },
                        customer: { select: { id: true, email: true, full_name: true, phone_number: true, profile: true } },
                        partner: { include: { user: { select: { id: true, full_name: true, phone_number: true } } } },
                        business_partner: { select: { commission_rate: true } },
                        pause_milestones: { orderBy: { created_at: 'desc' } },
                    },
                }),
                prisma.booking.count({ where }),
            ]);
            bookings = results[0];
            total = results[1] || 0;
        } catch (error: any) {
            console.error('❌ [DATABASE ERROR] findMany bookings failed:', error);
            return {
                bookings: [],
                pagination: { page, limit, total: 0, pages: 0 },
                error: error.message
            };
        }

        // Apply Proximity Filtering for Service Partners
        if (userRole === 'SERVICE_PARTNER' && currentPartner && currentPartner.current_latitude && currentPartner.current_longitude) {
            bookings = bookings.map(b => {
                const distance = this.calculateDistance(
                    currentPartner.current_latitude,
                    currentPartner.current_longitude,
                    b.service_latitude,
                    b.service_longitude
                );
                return { ...b, distance_km: distance };
            });

            // If they are specifically looking for NEW jobs, filter by their radius
            if (status && status.includes('SEARCHING_PARTNER')) {
                const radius = process.env.NODE_ENV === 'development' ? 5000 : (currentPartner.service_radius || 10);
                bookings = bookings.filter(b => b.partner_id === currentPartner.id || (b.distance_km && b.distance_km <= radius));
                total = bookings.length; // Update total for accurate count in radius
                bookings = bookings.slice(skip, skip + limit); // Apply pagination after filtering
            }
        }

        // DEBUG: Log what we're returning
        console.log('🔍 [DEBUG] getAllBookings - userRole:', userRole);
        console.log('🔍 [DEBUG] getAllBookings - userId:', userId);
        console.log('🔍 [DEBUG] getAllBookings - where clause:', JSON.stringify(where, null, 2));

        if (bookings.length === 0 && userRole === 'SERVICE_PARTNER') {
            const allAvailable = await prisma.booking.findMany({
                where: { status: { in: ['SEARCHING_PARTNER', 'PENDING'] }, partner_id: null },
                include: { items: { include: { service: true } } }
            });
            console.log(`🔍 [DEBUG] System-wide unassigned bookings: ${allAvailable.length}`);
            allAvailable.forEach(b => {
                console.log(`  - Booking ${b.booking_number}: Category ${b.items[0]?.service?.category_id}, Status ${b.status}`);
            });
        }

        console.log('🔍 [DEBUG] getAllBookings - Found bookings:', bookings.length);
        console.log('🔍 [DEBUG] getAllBookings - Total count:', total);

        const isAdmin = userRole === 'SUPER_ADMIN' || userRole === 'ADMIN';
        const earningsConfig = await new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG);

        const result = {
            bookings: bookings.map((b: any) => {
                const isSelf = b.customer_id === userId || b.partner?.user_id === userId;
                const showCoordinates = isSelf || isAdmin || (b.status !== 'SEARCHING_PARTNER' && b.status !== 'PENDING' && b.partner_id !== null);
                const financials = buildNormalizedBookingFinancials(b, earningsConfig);
                const enriched: any = {
                    ...b,
                    ...financials,
                    scheduledDate: b.scheduled_date,
                    latitude: showCoordinates ? b.service_latitude : null,
                    longitude: showCoordinates ? b.service_longitude : null,
                    isScheduled: b.is_scheduled,
                    bookingType: b.booking_type === 'SCHEDULED' ? 'scheduled' : 'instant',
                    scheduledDateTime: b.scheduled_date_time,
                    distance: b.distance_km ? `${b.distance_km.toFixed(1)} km` : "Nearby"
                };
                this.enrichPauseMilestonesFields(enriched, userRole);
                return enriched;
            }),
            pagination: {
                page,
                limit,
                total,
            },
        };

        // If it's a partner looking for new jobs, further format for the dashboard feed
        if (userRole === 'SERVICE_PARTNER' && status === 'SEARCHING_PARTNER') {
            (result as any).bookings = result.bookings.map((b: any) => ({
                id: b.id,
                bookingNumber: b.booking_number,
                serviceName: b.items[0]?.service?.name || 'Service',
                category: b.items[0]?.service?.category?.name || 'Category',
                price: b.total_amount,
                totalAmount: b.totalAmount,
                partnerEarning: b.partnerNetEarning,
                partnerNetEarning: b.partnerNetEarning,
                partnerShareRate: b.partnerShareRate,
                durationHours: b.totalHours,
                estimatedDuration: b.estimatedDuration,
                address: b.service_address,
                latitude: b.latitude,
                longitude: b.longitude,
                serviceLatitude: b.latitude,
                serviceLongitude: b.longitude,
                customer: {
                    name: b.customer?.full_name || 'Customer',
                    profile_pic: b.customer?.profile?.avatar_url || null,
                },
                distance: b.distance,
                createdAt: b.created_at,
                scheduledTime: b.scheduled_time,
                scheduledDate: b.scheduled_date,
                isScheduled: b.isScheduled,
                bookingType: b.bookingType,
                scheduledDateTime: b.scheduledDateTime
            }));
        }

        return result;
    }

    async updateBookingStatus(
        bookingId: string,
        status: string,
        userId: string,
        notes?: string
    ) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        // Update booking and create history record
        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                status: status as any,
                ...(status === 'PARTNER_ASSIGNED' && { partner_assigned_at: new Date() }),
                ...(status === 'PARTNER_ACCEPTED' && { partner_accepted_at: new Date() }),
                ...(status === 'IN_PROGRESS' && { started_at: new Date() }),
                ...(status === 'COMPLETED' && { completed_at: new Date() }),
                ...(status === 'CANCELLED' && {
                    cancelled_at: new Date(),
                    cancelled_by: userId,
                    cancellation_reason: notes,
                }),
                status_history: {
                    create: {
                        status: status as any,
                        changed_by: userId,
                        notes,
                    },
                },
            },
            include: {
                customer: true,
                partner: {
                    include: {
                        user: true,
                    },
                },
            },
        });

        // Emit Socket.IO event for real-time updates
        this.broadcastBookingUpdate(updatedBooking);

        // Send notifications based on status
        this.sendBookingNotifications(updatedBooking, notes);

        // Trigger Wallet Distribution on Completion
        if (status === 'COMPLETED') {
            try {
                const { WalletService } = await import('./wallet.service');
                const walletService = new WalletService();
                await walletService.distributeEarnings(bookingId);
                logger.info(`Earnings distributed for booking ${bookingId}`);
            } catch (error) {
                logger.error(`Failed to distribute earnings for booking ${bookingId}:`, error);
            }

            // Milestone rewards & referral evaluations
            try {
                if (updatedBooking.partner_id) {
                    const { partnerRewardService } = await import('./partner-reward.service');
                    await partnerRewardService.evaluateMilestones(updatedBooking.partner_id);

                    const { referralService } = await import('./referral.service');
                    await referralService.checkAndRewardPartnerCompletion(updatedBooking.partner_id);
                }
                if (updatedBooking.customer_id) {
                    const { referralService } = await import('./referral.service');
                    await referralService.checkAndRewardCustomerBooking(updatedBooking.customer_id);
                }
            } catch (evalErr) {
                logger.error(`Failed evaluating rewards/referrals for booking ${bookingId}:`, evalErr);
            }
        }

        return updatedBooking;
    }

    async addMaterialCost(
        bookingId: string,
        partnerId: string,
        amount: number,
        billImageUrl?: string
    ) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Only the assigned partner can add material costs');
        }

        if (booking.status === 'COMPLETED' || booking.status === 'CANCELLED') {
            throw new BadRequestError('Cannot add material costs to a closed booking');
        }

        // Verification Enforcement: If cost is added, a bill proof receipt image MUST be provided
        if (amount > 0 && (!billImageUrl || billImageUrl.trim() === '')) {
            throw new BadRequestError('A purchase bill receipt photo is required for verification.');
        }

        // Idempotent calculation: update total and remaining amount based on the difference
        const currentMaterialCost = booking.material_cost || 0;
        const diff = amount - currentMaterialCost;

        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                material_cost: amount,
                material_bill_image: billImageUrl,
                total_amount: { increment: diff },
                remaining_amount: { increment: diff },
                status_history: {
                    create: {
                        status: booking.status,
                        changed_by: partnerId,
                        notes: `Added material cost: ₹${amount}`,
                    },
                },
            },
            include: {
                customer: true,
                partner: {
                    include: { user: true },
                },
            },
        });

        // Broadcast update so customer sees the price change
        this.broadcastBookingUpdate(updatedBooking);

        return updatedBooking;
    }



    private async broadcastBookingCreated(booking: any) {
        try {
            const io = getIO();
            const b = booking as any;
            // Broadcast to Admin and specific customer
            io.of('/admin').emit('booking:created', {
                id: b.id,
                bookingNumber: b.booking_number,
                status: b.status,
                customerName: b.customer?.full_name || 'Anonymous',
                serviceName: b.items?.[0]?.service?.name || 'N/A',
                amount: b.total_amount,
                createdAt: b.created_at,
                type: b.booking_type === 'SCHEDULED' ? 'scheduled' : 'instant'
            });

            io.of('/customer').to(b.customer_id).emit('booking:created', {
                id: b.id,
                bookingNumber: b.booking_number
            });
        } catch (error) {
            logger.warn('Failed to broadcast booking creation:', error);
        }

        // FCM push: notify customer + all admins about this new booking (fire-and-forget)
        const b = booking as any;
        fcmService.notifyCustomerBookingCreated(b.customer_id, b.booking_number, b.id)
            .catch(err => logger.warn('[FCM] notifyCustomerBookingCreated failed:', err));
        fcmService.notifyAdminsNewBooking(b.id, b.booking_number, b.customer?.full_name ?? 'Customer', b.total_amount ?? 0)
            .catch(err => logger.warn('[FCM] notifyAdminsNewBooking failed:', err));

        // Parallel update stats for admin dashboard
        broadcastStatsUpdate();
    }


    private async broadcastBookingUpdate(booking: any) {
        try {
            const io = getIO();
            const b = booking as any;
            const partnerPayload = b.partner ? {
                id: b.partner.id,
                user_id: b.partner.user_id,
                userId: b.partner.user_id,
                name: b.partner.user?.full_name || 'Verified Professional',
                phone: b.partner.user?.phone_number || null,
                rating: b.partner.average_rating ?? b.partner.rating ?? 4.8,
                photo: b.partner.profile_image || b.partner.user?.profile_image || null,
                user: b.partner.user ? {
                    id: b.partner.user.id || b.partner.user_id,
                    full_name: b.partner.user.full_name,
                    phone_number: b.partner.user.phone_number,
                } : undefined,
            } : undefined;

            const updateData = {
                id: b.id,
                status: b.status,
                bookingNumber: b.booking_number,
                updatedAt: b.updated_at,
                partnerAssignedAt: b.partner_assigned_at,
                partner_assigned_at: b.partner_assigned_at,
                partnerAcceptedAt: b.partner_accepted_at,
                partner_accepted_at: b.partner_accepted_at,
                startedAt: b.started_at,
                started_at: b.started_at,
                estimatedDuration: b.estimated_duration,
                estimated_duration: b.estimated_duration,
                extraHours: b.extra_hours ?? 0,
                extra_hours: b.extra_hours ?? 0,
                extraHoursAmount: b.extra_hours_amount ?? 0,
                extra_hours_amount: b.extra_hours_amount ?? 0,
                hourlyRate: b.hourly_rate ?? null,
                hourly_rate: b.hourly_rate ?? null,
                isScheduled: b.is_scheduled,
                bookingType: b.booking_type === 'SCHEDULED' ? 'scheduled' : 'instant',
                scheduledDateTime: b.scheduled_date_time,
                paymentStatus: b.payment_status,
                payment_status: b.payment_status,
                paymentMethod: b.payment_method,
                payment_method: b.payment_method,
                totalAmount: b.total_amount,
                total_amount: b.total_amount,
                advanceAmount: b.advance_amount,
                advance_amount: b.advance_amount,
                remainingAmount: b.remaining_amount,
                remaining_amount: b.remaining_amount,
                materialCost: b.material_cost,
                material_cost: b.material_cost,
                startOtp: b.start_otp,
                start_otp: b.start_otp,
                completionOtp: b.completion_otp,
                completion_otp: b.completion_otp,
                ...(partnerPayload ? { partner: partnerPayload, partner_id: b.partner_id } : {}),
            };

            // Notify Customer (emit to both raw customer_id room and legacy customer: prefix room)
            io.of('/customer').to(booking.customer_id).emit('booking:update', updateData);
            io.of('/customer').to(`booking:${booking.id}`).emit('booking:status_update', updateData);

            // Notify Partner if assigned
            if (booking.partner?.user_id) {
                io.of('/partner').to(booking.partner.user_id).emit('booking:update', updateData);
            }

            // Notify Admins with extended data for the Operations Radar
            io.of('/admin').emit('booking:update', {
                ...updateData,
                customer: b.customer ? {
                    full_name: b.customer.full_name,
                    phone_number: b.customer.phone_number
                } : null,
                partner: b.partner ? {
                    user: {
                        full_name: b.partner.user?.full_name
                    }
                } : null,
                total_amount: b.total_amount,
                service_address: b.service_address
            });
        } catch (error) {
            logger.warn('Failed to broadcast booking update:', error);
        }

        // Project new stats to admin dashboard
        broadcastStatsUpdate();
    }

    private async sendBookingNotifications(booking: any, notes?: string) {
        const customerId = booking.customer_id;
        const partnerUserId = booking.partner?.user_id;
        const partnerName: string = booking.partner?.user?.full_name ?? 'Your technician';
        const bookingId: string = booking.id;
        const bookingNumber: string = booking.booking_number;
        const amount: number = booking.total_amount ?? 0;

        try {
            switch (booking.status) {
                case 'PARTNER_ASSIGNED':
                    // DB notification
                    await this.notificationService.createNotification(
                        customerId,
                        'BOOKING_ASSIGNED',
                        'Technician Assigned',
                        `A technician has been assigned to your booking ${bookingNumber}.`,
                        { bookingId }
                    );
                    // FCM push
                    fcmService.notifyCustomerPartnerAssigned(customerId, bookingNumber, bookingId, partnerName)
                        .catch(e => logger.warn('[FCM] customerPartnerAssigned:', e));
                    if (partnerUserId) {
                        const serviceName = booking.items?.[0]?.service?.name ?? 'Service';
                        fcmService.notifyPartnerAssigned(partnerUserId, bookingId, bookingNumber, serviceName, booking.customer?.full_name ?? 'Customer')
                            .catch(e => logger.warn('[FCM] partnerAssigned:', e));
                    }
                    break;

                case 'PARTNER_ACCEPTED':
                    await this.notificationService.createNotification(
                        customerId,
                        'BOOKING_ASSIGNED',
                        'Technician On the Way',
                        `${partnerName} has accepted your booking ${bookingNumber} and is heading your way.`,
                        { bookingId }
                    );
                    fcmService.notifyCustomerPartnerAccepted(customerId, bookingNumber, bookingId, partnerName)
                        .catch(e => logger.warn('[FCM] customerPartnerAccepted:', e));
                    break;

                case 'PARTNER_ARRIVED':
                    await this.notificationService.createNotification(
                        customerId,
                        'PARTNER_ARRIVED',
                        'Technician Arrived',
                        `${partnerName} has arrived at your location for booking ${bookingNumber}.`,
                        { bookingId }
                    );
                    fcmService.notifyCustomerPartnerArrived(customerId, bookingNumber, bookingId, partnerName)
                        .catch(e => logger.warn('[FCM] customerPartnerArrived:', e));
                    break;

                case 'IN_PROGRESS':
                    await this.notificationService.createNotification(
                        customerId,
                        'BOOKING_STARTED',
                        'Service Started',
                        `${partnerName} has started your service for booking ${bookingNumber}.`,
                        { bookingId }
                    );
                    fcmService.notifyCustomerServiceStarted(customerId, bookingNumber, bookingId, partnerName)
                        .catch(e => logger.warn('[FCM] customerServiceStarted:', e));
                    break;

                case 'COMPLETED':
                    // Customer
                    await this.notificationService.createNotification(
                        customerId,
                        'BOOKING_COMPLETED',
                        'Service Completed',
                        `Your service for booking ${bookingNumber} is complete. Please rate your experience.`,
                        { bookingId }
                    );
                    fcmService.notifyCustomerServiceCompleted(customerId, bookingNumber, bookingId)
                        .catch(e => logger.warn('[FCM] customerServiceCompleted:', e));
                    // Business partner if applicable
                    if ((booking as any).business_partner_id) {
                        const bp = await prisma.businessPartner.findUnique({
                            where: { id: (booking as any).business_partner_id },
                            select: { user_id: true }
                        });
                        if (bp) {
                            fcmService.notifyBusinessPartnerBookingCompleted(bp.user_id, bookingNumber, bookingId, amount)
                                .catch(e => logger.warn('[FCM] bpBookingCompleted:', e));
                        }
                    }
                    break;

                case 'CANCELLED':
                    await this.notificationService.createNotification(
                        customerId,
                        'BOOKING_CANCELLED',
                        'Booking Cancelled',
                        `Your booking ${bookingNumber} has been cancelled. ${notes || ''}`,
                        { bookingId }
                    );
                    fcmService.notifyCustomerBookingCancelled(customerId, bookingNumber, bookingId, notes)
                        .catch(e => logger.warn('[FCM] customerBookingCancelled:', e));
                    if (partnerUserId) {
                        await this.notificationService.createNotification(
                            partnerUserId,
                            'BOOKING_CANCELLED',
                            'Booking Cancelled',
                            `Booking ${bookingNumber} has been cancelled by the customer.`,
                            { bookingId }
                        );
                        fcmService.notifyPartnerBookingCancelled(partnerUserId, bookingNumber, bookingId)
                            .catch(e => logger.warn('[FCM] partnerBookingCancelled:', e));
                    }
                    break;

                case 'PARTNER_NOT_FOUND':
                    await this.notificationService.createNotification(
                        customerId,
                        'GENERAL',
                        'No Partner Available',
                        `We could not find a technician for booking ${bookingNumber} right now. We will keep trying.`,
                        { bookingId }
                    );
                    // Notify admins via FCM
                    fcmService.notifyAdminsPartnerNotFound(bookingId, bookingNumber)
                        .catch(e => logger.warn('[FCM] adminsPartnerNotFound:', e));
                    break;
            }
        } catch (error) {
            logger.error('Failed to send booking notification:', error);
        }
    }

    async assignPartner(bookingId: string, partnerId: string, assignedBy: string) {
        logger.info(`[Dispatch] Starting assignment: booking=${bookingId}, partner=${partnerId}, actor=${assignedBy}`);

        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            logger.error(`[Dispatch] Booking not found: ${bookingId}`);
            throw new NotFoundError('Booking not found');
        }

        // Expanded allowed statuses to include PARTNER_NOT_FOUND for manual rescue and PARTNER_ASSIGNED for re-assignment
        const allowedStatuses: string[] = ['SEARCHING_PARTNER', 'PENDING', 'PENDING_ASSIGNMENT', 'PARTNER_ASSIGNED', 'PARTNER_NOT_FOUND'];
        if (!allowedStatuses.includes(booking.status)) {
            logger.warn(`[Dispatch] Invalid status for assignment: ${booking.status} (Booking: ${bookingId})`);
            throw new BadRequestError(`Booking cannot be assigned in current status: ${booking.status}`);
        }
        if (
            booking.status === 'PENDING' &&
            booking.payment_status === 'PENDING' &&
            Number((booking as any).advance_amount || 0) > 0
        ) {
            throw new BadRequestError('Advance part-payment is pending before assigning a partner');
        }

        // Permission Check: If it's a BP booking, only BP owner or Admin can assign
        const bpIdOfBooking = (booking as any).business_partner_id;
        if (bpIdOfBooking) {
            const actingBp = await prisma.businessPartner.findFirst({
                where: { user_id: assignedBy }
            });

            // If the user is a BP, they must own the BP record assigned to this booking
            if (actingBp && actingBp.id !== bpIdOfBooking) {
                logger.warn(`[Dispatch] Unauthorized BP assignment attempt: actor=${assignedBy}, booking_bp=${bpIdOfBooking}`);
                throw new UnauthorizedError('You are not authorized to assign technicians for this business');
            }

            // Ensure the technician belongs to this BP's team
            const association = await prisma.partnerAssociation.findFirst({
                where: {
                    business_partner_id: bpIdOfBooking,
                    service_partner_id: partnerId,
                    status: 'ACTIVE'
                }
            });

            if (!association) {
                logger.warn(`[Dispatch] Technician not in BP team: partner=${partnerId}, bp=${bpIdOfBooking}`);
                throw new BadRequestError('The selected technician is not a member of your active team');
            }
        }

        const partner = await prisma.servicePartner.findUnique({
            where: { id: partnerId },
            include: { user: true },
        });

        if (!partner) {
            logger.error(`[Dispatch] Service partner not found: ${partnerId}`);
            throw new BadRequestError('Service partner not found');
        }

        // Fetch the role of the person trying to assign
        const actor = await prisma.user.findUnique({
            where: { id: assignedBy },
            select: { role: true, full_name: true }
        });

        const isAdmin = actor?.role === 'ADMIN' || actor?.role === 'SUPER_ADMIN';
        logger.info(`[Dispatch] Actor lookup: name=${actor?.full_name}, role=${actor?.role}, isAdmin=${isAdmin}`);

        // Only enforce availability for non-admins
        if (!isAdmin && partner.availability_status !== 'AVAILABLE') {
            logger.warn(`[Dispatch] Partner unavailable for non-admin assignment: status=${partner.availability_status}`);
            throw new BadRequestError('Partner is not currently available for immediate assignment');
        }

        logger.info(`[Dispatch] Executing database update for booking ${bookingId}`);

        // 1. Create or update BookingPartner slot
        await prisma.bookingPartner.upsert({
            where: {
                booking_id_partner_id: {
                    booking_id: bookingId,
                    partner_id: partnerId
                }
            },
            update: {
                status: 'ASSIGNED',
                assigned_at: new Date(),
                is_lead: !booking.partner_id || booking.partner_id === partnerId,
                cancelled_at: null,
                cancellation_reason: null
            },
            create: {
                booking_id: bookingId,
                partner_id: partnerId,
                status: 'ASSIGNED',
                is_lead: !booking.partner_id || booking.partner_id === partnerId,
            }
        });

        const activeCount = await prisma.bookingPartner.count({
            where: {
                booking_id: bookingId,
                status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] }
            }
        });
        const requiredCount = booking.required_partners_count || 1;
        const allAssigned = activeCount >= requiredCount;

        // Assign partner
        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                partner_id: booking.partner_id || partnerId,
                partner_assigned_at: booking.partner_assigned_at || new Date(),
                status: 'PARTNER_ASSIGNED',
                assigned_partners_count: activeCount,
                needs_reassignment: !allAssigned,
                status_history: {
                    create: {
                        status: 'PARTNER_ASSIGNED',
                        changed_by: assignedBy,
                        notes: `Assigned to ${partner.user.full_name} by ${actor?.full_name || 'Administrator'} (${activeCount}/${requiredCount} assigned)`,
                    },
                },
            },
            include: {
                customer: true,
                partner: {
                    include: {
                        user: true,
                    },
                },
                assigned_partners: {
                    include: {
                        partner: {
                            include: { user: true }
                        }
                    }
                }
            },
        });

        // Notify partner via Socket.IO
        try {
            const io = getIO();
            const b = updatedBooking as any;
            io.of('/partner').to(partner.user_id).emit('booking:new_assignment', {
                id: b.id,
                bookingNumber: b.booking_number,
                totalAmount: b.total_amount,
                serviceAddress: b.service_address,
                isScheduled: b.is_scheduled,
                bookingType: b.booking_type === 'SCHEDULED' ? 'scheduled' : 'instant',
                scheduledDateTime: b.scheduled_date_time
            });

            // Also send persistent notification
            await this.notificationService.createNotification(
                partner.user_id,
                'BOOKING_ASSIGNED',
                'New Job Assigned',
                `You have been assigned a new job: ${updatedBooking.booking_number}.`,
                { bookingId: updatedBooking.id }
            );
        } catch (error) {
            logger.warn('Failed to notify partner of assignment:', error);
        }

        // Also broadcast update to customer
        this.broadcastBookingUpdate(updatedBooking);

        return updatedBooking;
    }

    async acceptBooking(bookingId: string, partnerId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                partner: { include: { user: true } },
                items: { include: { service: true } }
            },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        // Enforce partner KYC & approved category gate before allowing claim
        const claimingPartner = await prisma.servicePartner.findUnique({
            where: { id: partnerId },
        });
        if (!claimingPartner) {
            throw new UnauthorizedError('Service partner profile not found');
        }
        if (claimingPartner.kyc_status !== 'APPROVED') {
            throw new UnauthorizedError(
                'Your account or selected work category is pending Admin verification. Please complete verification or switch back to an approved category.'
            );
        }
        const bookingCategoryId = booking.items?.[0]?.service?.category_id;
        if (bookingCategoryId) {
            const approvedActive = getActiveApprovedCategories(claimingPartner as any);
            if (!approvedActive.includes(bookingCategoryId)) {
                throw new UnauthorizedError(
                    'This work category is pending Admin verification for your profile. Please wait for approval before accepting orders in this category.'
                );
            }
        }

        // Prevent claiming overlapping active non-paused jobs (PAUSED/On-Hold orders explicitly do NOT block new flash jobs)
        if (typeof (prisma.booking as any)?.findFirst === 'function') {
            const blockingActiveJob = await prisma.booking.findFirst({
                where: {
                    id: { not: bookingId },
                    partner_id: partnerId,
                    status: { in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] },
                },
                select: { id: true, booking_number: true, status: true },
            });
            if (blockingActiveJob) {
                throw new BadRequestError(
                    `You already have an active order (#${blockingActiveJob.booking_number}). Complete or put it on hold before accepting another order.`
                );
            }
        }

        const requiredCount = booking.required_partners_count || 1;
        const activeBookingPartners = await prisma.bookingPartner.findMany({
            where: {
                booking_id: bookingId,
                status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] }
            }
        });

        const alreadyAccepted = activeBookingPartners.some(p => p.partner_id === partnerId);
        if (alreadyAccepted) {
            throw new BadRequestError('You have already claimed this booking');
        }

        const isFullyClaimedAlready = activeBookingPartners.length >= requiredCount && booking.partner_id && booking.partner_id !== partnerId;
        if (isFullyClaimedAlready) {
            throw new BadRequestError('This booking has already been claimed by another partner. Please try another one.');
        }

        // Upsert BookingPartner for this partner
        await prisma.bookingPartner.upsert({
            where: {
                booking_id_partner_id: {
                    booking_id: bookingId,
                    partner_id: partnerId
                }
            },
            update: {
                status: 'ACCEPTED',
                accepted_at: new Date(),
                is_lead: activeBookingPartners.length === 0,
                cancelled_at: null,
                cancellation_reason: null
            },
            create: {
                booking_id: bookingId,
                partner_id: partnerId,
                status: 'ACCEPTED',
                accepted_at: new Date(),
                is_lead: activeBookingPartners.length === 0,
            }
        });

        const newActiveCount = activeBookingPartners.length + 1;
        const isAllClaimed = newActiveCount >= requiredCount;

        const result = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                partner_id: booking.partner_id || partnerId,
                partner_assigned_at: booking.partner_assigned_at || new Date(),
                partner_accepted_at: booking.partner_accepted_at || new Date(),
                assigned_partners_count: newActiveCount,
                needs_reassignment: !isAllClaimed,
                status: isAllClaimed ? 'PARTNER_ACCEPTED' : (booking.status === 'PENDING' ? 'SEARCHING_PARTNER' : booking.status),
                status_history: {
                    create: {
                        status: 'PARTNER_ACCEPTED',
                        changed_by: partnerId,
                        notes: `Partner claimed and accepted slot (${newActiveCount}/${requiredCount})`,
                    },
                },
            },
            include: {
                customer: true,
                partner: {
                    include: { user: true }
                },
                assigned_partners: {
                    include: { partner: { include: { user: true } } }
                }
            }
        });

        // BROADCAST: Notify other partners that this job is no longer available if all slots filled
        if (isAllClaimed) {
            if (typeof prisma.servicePartner?.update === 'function') {
                await prisma.servicePartner
                    .update({
                        where: { id: partnerId },
                        data: { availability_status: 'BUSY' },
                    })
                    .catch(() => undefined);
            }
            const categoryId = booking.items[0]?.service?.category_id;
            if (categoryId) {
                this.broadcastJobTaken(bookingId, categoryId);
            }
            this.sendBookingNotifications(result).catch((err) =>
                logger.warn(`Failed sending PARTNER_ACCEPTED notifications for ${bookingId}:`, err)
            );
        }

        this.broadcastBookingUpdate(result);
        return result;
    }

    async rejectBooking(bookingId: string, partnerId: string, reason?: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        // Only allowed if job is explicitly assigned to this partner
        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('You are not assigned to this booking');
        }

        if (booking.status !== 'PARTNER_ASSIGNED') {
            throw new BadRequestError('Booking can only be rejected if it is in ASSIGNED status');
        }

        // Release the partner and put booking back to searching state
        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                partner_id: null,
                partner_assigned_at: null,
                status: 'SEARCHING_PARTNER',
                status_history: {
                    create: {
                        status: 'SEARCHING_PARTNER',
                        changed_by: partnerId,
                        notes: `Partner rejected the assignment. Reason: ${reason || 'Not specified'}`,
                    },
                },
            },
            include: {
                customer: true,
            }
        });

        // Re-trigger partner matching to find someone else immediately
        this.findAndNotifyPartners(bookingId).catch(err => logger.error(`Re-assignment error after reject for ${bookingId}:`, err));

        // Notify customer that we're still looking
        try {
            await this.notificationService.createNotification(
                updatedBooking.customer_id,
                'GENERAL',
                'Searching for Partner',
                `Technician was unavailable. We're searching for another partner for your booking.`,
                { bookingId: updatedBooking.id }
            );
        } catch (e) { }

        return updatedBooking;
    }

    async startBooking(bookingId: string, partnerId: string, otp?: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'PARTNER_ACCEPTED' && booking.status !== 'PARTNER_ARRIVED') {
            throw new BadRequestError('Booking must be accepted or arrived before starting');
        }

        // Verify start OTP strictly whenever start_otp exists on booking
        if ((booking as any).start_otp && (!otp || (booking as any).start_otp !== otp)) {
            throw new BadRequestError('Invalid Start OTP. Please ask the customer for the correct code.');
        }

        return await this.updateBookingStatus(
            bookingId,
            'IN_PROGRESS',
            partnerId,
            'Service started'
        );
    }

    /**
     * Compute effective hourly rate for extending an active booking (+1/+3/+5/+8 hrs).
     */
    private resolveBookingHourlyRate(booking: any): number {
        if (typeof booking.hourly_rate === 'number' && booking.hourly_rate > 0) {
            return parseFloat(booking.hourly_rate.toFixed(2));
        }

        const items = Array.isArray(booking.items) ? booking.items : [];
        let rateSum = 0;
        for (const item of items) {
            const qty = Math.max(1, Number(item.quantity || 1));
            if (item.package && Number(item.package.hours) > 0) {
                rateSum += (Number(item.package.price || 0) / Number(item.package.hours)) * qty;
            } else if (item.service) {
                const durHrs = Math.max(0.5, Number(item.service.duration || 60) / 60);
                rateSum += (Number(item.service.base_price || 0) / durHrs) * qty;
            }
        }

        if (rateSum > 0) {
            return parseFloat(rateSum.toFixed(2));
        }

        const baseAmount = Math.max(
            0,
            Number(booking.total_amount || 0) -
                Number(booking.material_cost || 0) -
                Number(booking.extra_hours_amount || 0)
        );
        const estHrs = Math.max(1, Number(booking.estimated_duration || 60) / 60);
        return parseFloat((baseAmount / estHrs).toFixed(2));
    }

    /**
     * Extend an active IN_PROGRESS booking by 1, 3, 5, or 8 extra hours and
     * update total_amount / remaining_amount so final invoice combines both.
     */
    async extendBookingHours(
        bookingId: string,
        userId: string,
        userRole: string,
        hours: number
    ) {
        const ALLOWED_HOURS = [1, 3, 5, 8];
        if (!ALLOWED_HOURS.includes(hours)) {
            throw new BadRequestError('Extra hours must be one of 1, 3, 5, or 8');
        }

        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true, package: true } },
                partner: { include: { user: true } },
                assigned_partners: { include: { partner: true } },
                customer: { select: { id: true, full_name: true } },
            } as any,
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        const isAssignedPartner = (booking as any).assigned_partners?.some(
            (ap: any) => ap.partner?.user_id === userId && !['CANCELLED', 'CANCELLED_BY_PARTNER', 'REASSIGNED'].includes(ap.status)
        );
        const isAllowed =
            booking.customer_id === userId ||
            (booking as any).partner?.user_id === userId ||
            isAssignedPartner ||
            userRole === 'ADMIN' ||
            userRole === 'SUPER_ADMIN';

        if (!isAllowed) {
            throw new UnauthorizedError('You are not authorized to extend hours for this booking');
        }

        const isPaused = booking.status === 'PAUSED' || Boolean((booking as any).is_paused);
        if (booking.status !== 'IN_PROGRESS' && !isPaused) {
            throw new BadRequestError('Hours can only be extended while work is in progress or paused between shifts (after Start OTP)');
        }

        const primaryService = (booking as any).items?.[0]?.service;
        const primaryServiceId = primaryService?.id;
        const matchingShiftPkg = primaryServiceId
            ? await prisma.servicePackage.findFirst({
                where: { service_id: primaryServiceId, hours, is_active: true },
            })
            : null;

        const earningsConfig = await new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG);
        const hourlyRate = matchingShiftPkg
            ? round2(Number(matchingShiftPkg.price) / hours)
            : this.resolveBookingHourlyRate(booking);
        const extraSubtotal = matchingShiftPkg
            ? round2(Number(matchingShiftPkg.price))
            : round2(hourlyRate * hours);
        const extraGst = earningsConfig.customerGstEnabled && earningsConfig.customerGstRate > 0
            ? round2(extraSubtotal * earningsConfig.customerGstRate)
            : 0;
        const extraCharge = round2(extraSubtotal + extraGst);

        const previousTotal = Number(booking.total_amount || 0);
        const newTotalAmount = round2(previousTotal + extraCharge);
        const newCustomerGstAmount = round2(Number((booking as any).customer_gst_amount || 0) + extraGst);
        const newRemainingAmount = round2(Number(booking.remaining_amount || 0) + extraCharge);
        const newExtraHours = round2(Number((booking as any).extra_hours || 0) + hours);
        const newExtraHoursAmount = round2(Number((booking as any).extra_hours_amount || 0) + extraSubtotal);
        const baseEstMinutes = Number((booking as any).estimated_duration || 0) > 0
            ? Number((booking as any).estimated_duration)
            : 60;
        const newEstimatedDuration = baseEstMinutes + hours * 60;

        const updated = await prisma.$transaction(async (tx) => {
            const nextBooking = await tx.booking.update({
                where: { id: bookingId },
                data: {
                    hourly_rate: hourlyRate,
                    extra_hours: newExtraHours,
                    extra_hours_amount: newExtraHoursAmount,
                    customer_gst_amount: newCustomerGstAmount,
                    estimated_duration: newEstimatedDuration,
                    total_amount: newTotalAmount,
                    remaining_amount: newRemainingAmount,
                    ...(booking.payment_status === 'COMPLETED' && extraCharge > 0
                        ? { payment_status: 'PARTIAL' }
                        : {}),
                } as any,
                include: {
                    customer: { select: { id: true, full_name: true, phone_number: true } },
                    partner: { include: { user: true } },
                    items: { include: { service: true, package: true } },
                } as any,
            });

            await tx.bookingActivityLog.create({
                data: {
                    booking_id: bookingId,
                    actor_type: userRole,
                    actor_id: userId,
                    action: 'HOURS_EXTENDED',
                    details: {
                        addedHours: hours,
                        hourlyRate,
                        extraCharge,
                        newExtraHours,
                        newExtraHoursAmount,
                        newTotalAmount,
                        newRemainingAmount,
                        partnerId: booking.partner_id || null,
                    },
                },
            });

            return nextBooking;
        });

        try {
            const io = getIO();
            const extPayload = {
                bookingId,
                addedHours: hours,
                hourlyRate,
                extraCharge,
                extraHours: newExtraHours,
                extra_hours: newExtraHours,
                extraHoursAmount: newExtraHoursAmount,
                extra_hours_amount: newExtraHoursAmount,
                estimatedDuration: newEstimatedDuration,
                estimated_duration: newEstimatedDuration,
                totalAmount: newTotalAmount,
                total_amount: newTotalAmount,
                remainingAmount: newRemainingAmount,
                remaining_amount: newRemainingAmount,
                startedAt: updated.started_at,
                started_at: updated.started_at,
                paymentStatus: updated.payment_status,
                payment_status: updated.payment_status,
            };

            io.of('/customer').to(booking.customer_id).emit('booking:hours_extended', extPayload);
            io.of('/customer').to(`booking:${bookingId}`).emit('booking:hours_extended', extPayload);
            if ((booking as any).partner?.user_id) {
                io.of('/partner').to((booking as any).partner.user_id).emit('booking:hours_extended', extPayload);
            }
            this.broadcastBookingUpdate(updated);
        } catch (socketErr) {
            logger.warn(`Failed broadcasting hours extension for ${bookingId}:`, socketErr);
        }

        try {
            const addedByCustomer = userRole === 'CUSTOMER';
            await this.notificationService.createNotification(
                booking.customer_id,
                'BOOKING_UPDATED',
                `+${hours} Hour${hours > 1 ? 's' : ''} Added to Your Service`,
                `Extra ${hours} hr${hours > 1 ? 's' : ''} added (+₹${extraCharge.toFixed(0)}). Updated invoice total: ₹${newTotalAmount.toFixed(0)}.`,
                { bookingId, addedHours: hours, extraCharge, newTotalAmount }
            );

            const partnerUserId = (booking as any).partner?.user_id;
            if (partnerUserId && addedByCustomer) {
                await this.notificationService.createNotification(
                    partnerUserId,
                    'BOOKING_UPDATED',
                    `+${hours} Hour${hours > 1 ? 's' : ''} Added by Customer`,
                    `Booking #${booking.booking_number} extended by ${hours} hr${hours > 1 ? 's' : ''} (+₹${extraCharge.toFixed(0)}). Updated total: ₹${newTotalAmount.toFixed(0)}.`,
                    { bookingId, addedHours: hours, extraCharge, newTotalAmount }
                );
                fcmService
                    .notifyPartnerHoursExtended(
                        partnerUserId,
                        bookingId,
                        booking.booking_number,
                        hours,
                        extraCharge,
                        newTotalAmount
                    )
                    .catch((err) => logger.warn('[FCM] notifyPartnerHoursExtended failed:', err));
            }
        } catch (notifErr) {
            logger.warn(`Failed sending hours extension notification for ${bookingId}:`, notifErr);
        }

        return {
            bookingId,
            addedHours: hours,
            hourlyRate,
            extraCharge,
            extraHours: newExtraHours,
            extraHoursAmount: newExtraHoursAmount,
            estimatedDuration: newEstimatedDuration,
            startedAt: updated.started_at,
            totalAmount: newTotalAmount,
            remainingAmount: newRemainingAmount,
            paymentStatus: updated.payment_status,
            booking: updated,
        };
    }

    /**
     * Retrieve itemized Final Invoice (Existing Order + Add-On Hours + Materials - Discounts)
     */
    async getBookingInvoice(bookingId: string, userId: string, userRole: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true, package: true } },
                customer: { select: { id: true, full_name: true, email: true, phone_number: true } },
                partner: { include: { user: { select: { id: true, full_name: true, phone_number: true } } } },
                assigned_partners: { include: { partner: { select: { user_id: true } } } },
                payments: { where: { payment_status: 'COMPLETED' } },
                invoice: true,
            } as any,
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        const isAssignedPartner = (booking as any).assigned_partners?.some(
            (ap: any) => ap.partner?.user_id === userId && ap.status !== 'CANCELLED'
        );
        const isAdmin = userRole === 'ADMIN' || userRole === 'SUPER_ADMIN';
        const isAllowed =
            booking.customer_id === userId ||
            (booking as any).partner?.user_id === userId ||
            isAssignedPartner ||
            isAdmin;

        if (!isAllowed) {
            throw new UnauthorizedError('Unauthorized to view this booking invoice');
        }

        const b = booking as any;
        const earningsConfig = await new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG);
        const financials = buildNormalizedBookingFinancials(b, earningsConfig);
        const totalPayable = financials.totalAmount;
        const completedPayments = (b.payments || []).filter((p: any) => Number(p.amount || 0) > 0);
        const totalPaid = completedPayments.reduce((sum: number, p: any) => {
            const baseAmt = p.gateway_response && typeof p.gateway_response.base_amount === 'number'
                ? p.gateway_response.base_amount
                : p.amount;
            return sum + Number(baseAmt || 0);
        }, 0);

        const customerGstRatePercent = earningsConfig.customerGstEnabled
            ? round2((earningsConfig.customerGstRate || 0) * 100)
            : 0;
        const halfGstRate = round2(customerGstRatePercent / 2);
        const halfGstAmount = round2(financials.customerGstAmount / 2);

        const companyState = process.env.COMPANY_STATE || 'Karnataka';
        const company = {
            name: process.env.COMPANY_LEGAL_NAME || 'Snearal Home Services',
            gstin: process.env.COMPANY_GSTIN || 'Not Configured / Unregistered',
            address: process.env.COMPANY_ADDRESS || 'Bengaluru, Karnataka, India',
            state: companyState,
            email: process.env.COMPANY_SUPPORT_EMAIL || 'support@snearal.com',
        };

        const paymentRecords = completedPayments.map((p: any) => {
            const gResp = p.gateway_response || {};
            const baseAmt = typeof gResp.base_amount === 'number' ? gResp.base_amount : Number(p.amount || 0);
            const payType = String(gResp.type || (p.pause_milestone_id ? 'MILESTONE' : 'PAYMENT')).toUpperCase();
            return {
                id: p.id,
                label: `${payType} (${p.payment_method || 'ONLINE'})`,
                paymentMethod: p.payment_method || 'ONLINE',
                transactionId: p.transaction_id || p.cashfree_order_id || p.razorpay_payment_id || p.id,
                paidAt: p.paid_at || p.created_at,
                createdAt: p.created_at,
                amount: round2(baseAmt),
            };
        });

        const invoiceItems = Array.isArray(b.items) && b.items.length > 0
            ? b.items.map((it: any) => {
                const qty = Math.max(1, Number(it.quantity || 1));
                const amt = round2(Number(it.total_price ?? it.unit_price ?? financials.baseServiceAmount));
                const rate = round2(amt / qty);
                return {
                    name: it.service?.name || 'Home Service',
                    subtext: it.package?.name || `${financials.bookedHours || 1} hr slot`,
                    sac: '9987',
                    qty,
                    rate,
                    amount: amt,
                };
            })
            : [{
                name: b.items?.[0]?.service?.name || 'Home Service',
                subtext: `${financials.bookedHours || 1} hr slot`,
                sac: '9987',
                qty: 1,
                rate: financials.baseServiceAmount,
                amount: financials.baseServiceAmount,
            }];

        return {
            invoiceNumber: b.invoice?.invoice_number || `INV-${b.booking_number}`,
            bookingId: b.id,
            bookingNumber: b.booking_number,
            status: b.status,
            paymentStatus: b.payment_status,
            issuedAt: b.invoice?.issued_at || b.completed_at || new Date(),
            scheduledDate: b.scheduled_date,
            scheduledDateLabel: b.scheduled_date
                ? new Date(b.scheduled_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                : '—',
            scheduledTime: b.scheduled_time || '',
            startedAt: b.started_at || null,
            completedAt: b.completed_at || null,
            serviceAddress: b.service_address || '—',
            placeOfSupply: companyState,
            serviceName: b.items?.[0]?.service?.name || 'Home Service',
            bookedHours: financials.bookedHours,
            extraHours: financials.extraHours,
            totalHours: financials.totalHours,
            estimatedDurationMinutes: financials.estimatedDuration,
            actualDurationMinutes: financials.actualDurationMinutes,
            actualHoursFormatted: financials.actualHoursFormatted,
            hourlyRate: b.hourly_rate ?? this.resolveBookingHourlyRate(b),
            company,
            items: invoiceItems,
            payments: paymentRecords,
            gstBreakdown: {
                customerGstEnabled: earningsConfig.customerGstEnabled,
                customerGstRatePercent,
                cgstRate: halfGstRate,
                cgstAmount: halfGstAmount,
                sgstRate: halfGstRate,
                sgstAmount: round2(financials.customerGstAmount - halfGstAmount),
                totalGstAmount: financials.customerGstAmount,
            },
            breakdown: {
                baseServiceAmount: financials.baseServiceAmount,
                extraHours: financials.extraHours,
                extraHoursAmount: financials.extraHoursAmount,
                materialCost: financials.materialCost,
                overtimeCharge: financials.overtimeCharge,
                discountAmount: financials.discountAmount,
                customerGstAmount: financials.customerGstAmount,
                taxAmount: financials.customerGstAmount,
                subtotalBeforeDiscount: round2(totalPayable + financials.discountAmount - financials.customerGstAmount),
                finalTotalAmount: totalPayable,
                totalPaid: round2(totalPaid),
                remainingAmount: round2(Math.max(0, totalPayable - totalPaid)),
                platformCommissionRate: financials.platformCommissionRate,
                platformCommissionAmount: financials.platformCommissionAmount,
                gstOnCommission: financials.gstOnCommission,
                gstBorneBy: financials.gstBorneBy,
                businessPartnerShare: financials.businessPartnerShare,
                partnerShareRate: financials.partnerShareRate,
                tdsAmount: financials.tdsAmount,
                tdsRate: financials.tdsRate,
                partnerNetEarning: financials.partnerNetEarning,
                deductions: financials.deductions,
            },
            customer: b.customer
                ? {
                    id: b.customer.id,
                    name: b.customer.full_name,
                    email: b.customer.email,
                    phone: b.customer.phone_number,
                }
                : null,
            partner: b.partner
                ? {
                    id: b.partner.id,
                    name: b.partner.user?.full_name,
                    phone: b.partner.user?.phone_number,
                }
                : null,
        };
    }

    /**
     * Generates a short-lived HMAC-signed token allowing WhatsApp / browser PDF download
     * without exposing a Bearer JWT.
     */
    createInvoicePdfToken(bookingId: string, ttlSeconds: number = 24 * 60 * 60): string {
        const crypto = require('crypto');
        const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'snearal-invoice-secret';
        const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
        const payload = `${bookingId}.${exp}`;
        const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
        return `${exp}.${sig}`;
    }

    verifyInvoicePdfToken(bookingId: string, token: string): boolean {
        if (!bookingId || !token || typeof token !== 'string') return false;
        const parts = token.split('.');
        if (parts.length !== 2) return false;
        const [expStr, sig] = parts;
        const exp = Number(expStr);
        if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;

        const crypto = require('crypto');
        const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'snearal-invoice-secret';
        const expected = crypto.createHmac('sha256', secret).update(`${bookingId}.${expStr}`).digest('base64url');
        const sigBuf = Buffer.from(sig, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (sigBuf.length !== expBuf.length) return false;
        return crypto.timingSafeEqual(sigBuf, expBuf);
    }

    /**
     * Partner marks arrival at service location
     */
    async arriveAtLocation(bookingId: string, partnerId: string, currentLatitude: number, currentLongitude: number) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                partner: {
                    include: { user: true }
                },
                customer: true
            },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'PARTNER_ACCEPTED') {
            throw new BadRequestError('Can only mark arrival after accepting the booking');
        }

        // Calculate distance to verify arrival (within 500m)
        const distance = this.calculateDistance(
            currentLatitude,
            currentLongitude,
            booking.service_latitude,
            booking.service_longitude
        );

        if (distance > 0.5) {
            throw new BadRequestError(`You must be within 500m of the service location. Current distance: ${(distance * 1000).toFixed(0)}m`);
        }

        // Update partner's current location
        await prisma.servicePartner.update({
            where: { id: partnerId },
            data: {
                current_latitude: currentLatitude,
                current_longitude: currentLongitude,
                last_location_update: new Date(),
            },
        });

        const updatedBooking = await this.updateBookingStatus(
            bookingId,
            'PARTNER_ARRIVED',
            partnerId,
            'Partner arrived at service location'
        );

        // Auto-generate Start OTP on arrival so partner verifies Start OTP before taking before-photos
        try {
            const startOtp = await this.generateStartOTP(bookingId, false);
            (updatedBooking as any).start_otp = startOtp;
            (updatedBooking as any).startOtp = startOtp;
        } catch (error) {
            logger.warn(`Failed to auto-generate start OTP on arrival for ${bookingId}:`, error);
        }

        // Notify customer
        try {
            await this.notificationService.createNotification(
                booking.customer_id,
                'GENERAL',
                'Technician Arrived',
                `${booking.partner?.user.full_name || 'Your technician'} has arrived at your location.`,
                { bookingId: booking.id }
            );
        } catch (error) {
            logger.error('Failed to send arrival notification:', error);
        }

        return updatedBooking;
    }

    /**
     * Upload before-service photos
     */
    async uploadBeforeServicePhotos(bookingId: string, partnerId: string, imageUrls: string[]) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'PARTNER_ARRIVED' && booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Can only upload photos after arrival');
        }

        await prisma.booking.update({
            where: { id: bookingId },
            data: { before_service_images: imageUrls },
        });

        return { message: 'Before-service photos uploaded successfully', imageUrls };
    }

    /**
     * Upload after-service photos
     */
    async uploadAfterServicePhotos(bookingId: string, partnerId: string, imageUrls: string[]) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Can only upload after-service photos during service');
        }

        await prisma.booking.update({
            where: { id: bookingId },
            data: { after_service_images: imageUrls },
        });

        return { message: 'After-service photos uploaded successfully', imageUrls };
    }

    /**
     * Generate OTP for service start verification (idempotent unless regenerate=true)
     */
    async generateStartOTP(bookingId: string, regenerate = false): Promise<string> {
        const existing = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                customer: true,
                partner: { include: { user: true } },
            },
        });

        if (!existing) {
            throw new NotFoundError('Booking not found');
        }

        if (existing.start_otp && !regenerate) {
            this.broadcastBookingUpdate(existing);
            return existing.start_otp;
        }

        const otp = generateOTP(4);

        const booking = await prisma.booking.update({
            where: { id: bookingId },
            data: { start_otp: otp } as any,
            include: {
                customer: true,
                partner: { include: { user: true } },
            },
        });

        this.broadcastBookingUpdate(booking);

        if (booking.customer?.email) {
            try {
                await this.emailService.sendStartOTPEmail(
                    booking.customer.email,
                    otp,
                    booking.booking_number,
                    booking.customer.full_name
                );
            } catch (emailErr) {
                logger.warn(`Failed to send start OTP email for booking ${bookingId}:`, emailErr);
            }
        }

        return otp;
    }

    /**
     * Generate OTP for service completion verification (idempotent unless regenerate=true)
     */
    async generateCompletionOTP(bookingId: string, regenerate = false): Promise<string> {
        const existing = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                customer: true,
                partner: { include: { user: true } },
                items: { include: { service: true, package: true } },
                pause_milestones: true,
            } as any,
        }) as any;

        if (!existing) {
            throw new NotFoundError('Booking not found');
        }

        // Reconcile pro-rata natural overtime BEFORE OTP payment verification
        let overtimeUpdateData: Record<string, any> = {};
        if (existing.status === 'IN_PROGRESS' && existing.started_at) {
            const ot = this.computeDurationAndOvertime(existing);
            const alreadyStamped = Number(existing.overtime_charge || 0);
            const incrementalOvertime = round2(Math.max(0, ot.overtimeCharge - alreadyStamped));
            if (incrementalOvertime > 0) {
                const newTotal = round2(Number(existing.total_amount || 0) + incrementalOvertime);
                const newRemaining = round2(Number(existing.remaining_amount || 0) + incrementalOvertime);
                overtimeUpdateData = {
                    actual_duration: ot.actualDurationMinutes,
                    overtime_charge: ot.overtimeCharge,
                    total_amount: newTotal,
                    remaining_amount: newRemaining,
                    ...(existing.payment_status === 'COMPLETED' && newRemaining > 0.5
                        ? { payment_status: 'PARTIAL' }
                        : {}),
                };
            }
        }

        if (existing.completion_otp && !regenerate) {
            if (Object.keys(overtimeUpdateData).length > 0) {
                const refreshed = await prisma.booking.update({
                    where: { id: bookingId },
                    data: overtimeUpdateData as any,
                    include: {
                        customer: true,
                        partner: { include: { user: true } },
                    },
                });
                this.broadcastBookingUpdate(refreshed);
            } else {
                this.broadcastBookingUpdate(existing);
            }
            return existing.completion_otp;
        }

        const otp = generateOTP(4);

        const booking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                completion_otp: otp,
                ...overtimeUpdateData,
            } as any,
            include: {
                customer: true,
                partner: { include: { user: true } },
            },
        });

        this.broadcastBookingUpdate(booking);

        if (booking.customer?.email) {
            try {
                await this.emailService.sendCompletionOTPEmail(
                    booking.customer.email,
                    otp,
                    booking.booking_number,
                    booking.customer.full_name
                );
            } catch (emailErr) {
                logger.warn(`Failed to send completion OTP email for booking ${bookingId}:`, emailErr);
            }
        }

        return otp;
    }

    /**
     * Update the customer's payment method for the remaining balance
     */
    async setFinalPaymentMethod(bookingId: string, userId: string, method: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                customer: true,
                partner: { include: { user: true } },
            },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        const isCustomer = booking.customer_id === userId;
        const isPartner = booking.partner?.user_id === userId;
        if (!isCustomer && !isPartner) {
            throw new UnauthorizedError('Unauthorized to update payment method for this booking');
        }

        if (booking.status === 'COMPLETED' || booking.status === 'CANCELLED') {
            throw new BadRequestError('Cannot update payment method for a closed booking');
        }

        if (booking.payment_status === 'COMPLETED') {
            return booking;
        }

        const rawMethod = (method || '').toUpperCase().trim();
        let normalizedMethod: 'WALLET' | 'UPI' = 'UPI';
        if (rawMethod === 'CASH') {
            throw new BadRequestError('Cash payment is disabled. All payments must be completed online or via Wallet in the Customer App.');
        } else if (rawMethod === 'WALLET') normalizedMethod = 'WALLET';
        else if (['ONLINE', 'CASHFREE', 'RAZORPAY', 'UPI', 'CARD', 'NET_BANKING'].includes(rawMethod)) normalizedMethod = 'UPI';
        else throw new BadRequestError('Unsupported payment method');

        const updated = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                payment_method: normalizedMethod as any,
                status_history: {
                    create: {
                        status: booking.status,
                        changed_by: userId,
                        notes: `Final payment method set to ${normalizedMethod}`,
                    },
                },
            },
            include: {
                customer: true,
                partner: { include: { user: true } },
            },
        });

        this.broadcastBookingUpdate(updated);
        return updated;
    }

    private computeDurationAndOvertime(booking: any, completedAt: Date = new Date()) {
        const startedAt = booking.started_at || booking.updated_at || completedAt;
        const pausedMs = ((booking as any).pause_milestones || []).reduce((acc: number, m: any) => {
            if (!m?.paused_at || m?.status === 'PENDING_OTP' || m?.status === 'CANCELLED') return acc;
            const endPause = m.resumed_at ? new Date(m.resumed_at).getTime() : completedAt.getTime();
            const startPause = new Date(m.paused_at).getTime();
            return acc + Math.max(0, endPause - startPause);
        }, 0);
        const activeWorkingMs = Math.max(0, completedAt.getTime() - new Date(startedAt).getTime() - pausedMs);
        const actualDurationMinutes = Math.max(1, Math.ceil(activeWorkingMs / (1000 * 60)));

        const estimatedDuration = Number((booking as any).estimated_duration || 0);
        const existingOvertime = Number((booking as any).overtime_charge || 0);
        const hourlyRate = this.resolveBookingHourlyRate(booking);
        const perMinuteRate = hourlyRate / 60;
        let overtimeMinutes = 0;
        let overtimeCharge = existingOvertime;

        if (estimatedDuration > 0 && actualDurationMinutes > estimatedDuration + 15) {
            overtimeMinutes = actualDurationMinutes - (estimatedDuration + 15);
            if (existingOvertime === 0) {
                // Pro-rata charge calculated from the booking's 1-hour price (hourlyRate / 60 per minute)
                overtimeCharge = round2(overtimeMinutes * perMinuteRate);
            }
        }

        return {
            actualDurationMinutes,
            overtimeMinutes,
            overtimeCharge,
            hourlyRate: round2(hourlyRate),
            perMinuteRate: round2(perMinuteRate),
        };
    }

    /**
     * Verify completion OTP and complete booking
     */
    async verifyCompletionOTP(bookingId: string, partnerId: string, otp: string, serviceNotes?: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                business_partner: true,
                pause_milestones: true,
                items: {
                    include: {
                        service: true,
                    },
                },
            } as any,
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Booking must be in progress to complete');
        }

        // Verify OTP
        const submittedOtp = String(otp || '').trim();
        if (!submittedOtp || booking.completion_otp !== submittedOtp) {
            throw new BadRequestError('Invalid OTP. Please ask the customer for the correct code.');
        }

        // Reconcile any newly accrued pro-rata natural overtime BEFORE checking digital payment settlement
        let expectedTotal = Number((booking as any).total_amount || 0);
        let effectivePaymentStatus = booking.payment_status;
        if (booking.started_at) {
            const ot = this.computeDurationAndOvertime(booking);
            const alreadyStamped = Number((booking as any).overtime_charge || 0);
            const incrementalOvertime = round2(Math.max(0, ot.overtimeCharge - alreadyStamped));
            if (incrementalOvertime > 0) {
                expectedTotal = round2(expectedTotal + incrementalOvertime);
                const newRem = round2(Number((booking as any).remaining_amount || 0) + incrementalOvertime);
                effectivePaymentStatus = newRem > 0.5 ? 'PARTIAL' : booking.payment_status;
                await prisma.booking.update({
                    where: { id: bookingId },
                    data: {
                        actual_duration: ot.actualDurationMinutes,
                        overtime_charge: ot.overtimeCharge,
                        total_amount: expectedTotal,
                        remaining_amount: newRem,
                        payment_status: effectivePaymentStatus as any,
                    } as any,
                });
            }
        }

        // Check online/wallet settlement strictly (100% Customer App digital payment; zero Cash collection)
        const completedPayments = await prisma.payment.findMany({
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
        const unpaidBalance = round2(Math.max(0, expectedTotal - totalBasePaid));
        const isSettledByAmount = unpaidBalance <= 0.5;

        if (effectivePaymentStatus !== 'COMPLETED' && !isSettledByAmount) {
            throw new BadRequestError(
                `Online payment is pending (₹${unpaidBalance.toFixed(0)} due in the Customer App). Please ask the customer to complete payment before verifying OTP.`
            );
        }

        if (effectivePaymentStatus !== 'COMPLETED' && isSettledByAmount) {
            await prisma.booking.update({
                where: { id: bookingId },
                data: {
                    payment_status: 'COMPLETED',
                    remaining_amount: 0,
                },
            });
        }

        // Check if service photos were uploaded
        if (!booking.before_service_images || booking.before_service_images.length === 0) {
            throw new BadRequestError('Please upload before-service photos first');
        }

        if (!booking.after_service_images || booking.after_service_images.length === 0) {
            throw new BadRequestError('Please upload after-service photos first');
        }

        // Clear completion OTP and save service notes before completing
        await prisma.booking.update({
            where: { id: bookingId },
            data: {
                completion_otp: null,
                start_otp: null,
                ...(serviceNotes ? { service_notes: serviceNotes } : {}),
            } as any,
        });

        // Now complete the booking
        return await this.completeBooking(bookingId, partnerId);
    }

    private enrichPauseMilestonesFields(b: any, viewerRole?: string) {
        const allMilestones = Array.isArray(b.pause_milestones) ? b.pause_milestones : [];
        const pendingPauseMilestone = allMilestones.find((m: any) => m.status === 'PENDING_OTP') || null;
        const activePauseMilestone = allMilestones.find((m: any) => m.status === 'PAUSED' && !m.resumed_at) || null;
        const settledMilestonesAmount = round2(
            allMilestones
                .filter((m: any) => m.payment_status === 'COMPLETED')
                .reduce((s: number, m: any) => s + Number(m.paid_amount || 0), 0)
        );
        const settledPartnerShare = round2(
            allMilestones
                .filter((m: any) => m.partner_payout_distributed)
                .reduce((s: number, m: any) => s + Number(m.partner_share_amount || 0), 0)
        );

        const isPendingPaymentLock =
            Boolean(pendingPauseMilestone) &&
            Number(pendingPauseMilestone.session_amount || 0) > 0 &&
            pendingPauseMilestone.payment_status !== 'COMPLETED';

        const sanitizedMilestones = allMilestones.map((m: any) => {
            const hideOtp =
                viewerRole === 'SERVICE_PARTNER' ||
                (m.status === 'PENDING_OTP' && Number(m.session_amount || 0) > 0 && m.payment_status !== 'COMPLETED');
            return hideOtp ? { ...m, pause_otp: null, resume_otp: null } : m;
        });

        const safePending = sanitizedMilestones.find((m: any) => m.id === pendingPauseMilestone?.id) || null;
        const safeActive = sanitizedMilestones.find((m: any) => m.id === activePauseMilestone?.id) || null;

        b.pause_milestones = sanitizedMilestones;
        b.pendingPauseMilestone = safePending;
        b.activePauseMilestone = safeActive;
        b.settledMilestonesAmount = settledMilestonesAmount;
        b.settledPartnerShare = settledPartnerShare;

        if (viewerRole === 'SERVICE_PARTNER' || isPendingPaymentLock) {
            b.pause_otp = null;
            b.pauseOtp = null;
        } else {
            b.pauseOtp = b.pause_otp || safePending?.pause_otp || null;
        }

        if (viewerRole === 'SERVICE_PARTNER') {
            b.resume_otp = null;
            b.resumeOtp = null;
        } else {
            b.resumeOtp = b.resume_otp || null;
        }
    }

    private async restoreAvailabilityIfNoActiveJobs(partnerId: string) {
        try {
            if (typeof prisma.servicePartner?.findUnique !== 'function' || typeof prisma.servicePartner?.update !== 'function') {
                return;
            }
            const partner = await prisma.servicePartner.findUnique({ where: { id: partnerId } });
            if (!partner || partner.kyc_status !== 'APPROVED' || partner.is_on_hold || partner.is_blacklisted) {
                return;
            }
            if (partner.availability_status === 'OFFLINE') return;
            const otherActiveCount = typeof (prisma.booking as any)?.count === 'function'
                ? await prisma.booking.count({
                    where: {
                        partner_id: partnerId,
                        status: { in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] },
                    },
                })
                : 0;
            if (otherActiveCount === 0) {
                await prisma.servicePartner.update({
                    where: { id: partnerId },
                    data: { availability_status: 'AVAILABLE' },
                });
            }
        } catch (err) {
            logger.warn(`Failed restoring partner availability for ${partnerId}:`, err);
        }
    }

    /**
     * Strictly computes active worked hours and due amount for the current in-progress session.
     * The 30% upfront advance stays reserved until final job completion — so completed session
     * hours are billed strictly from the remaining unpaid balance pool (e.g. the remaining 70%).
     */
    private async computePauseSessionSummary(booking: any, now: Date = new Date()) {
        const allMilestones = Array.isArray(booking.pause_milestones) ? booking.pause_milestones : [];
        const resumedMilestones = allMilestones
            .filter((m: any) => m?.resumed_at && m?.status !== 'CANCELLED')
            .sort((a: any, b: any) => new Date(b.resumed_at).getTime() - new Date(a.resumed_at).getTime());

        const sessionStartedAt = resumedMilestones[0]?.resumed_at
            ? new Date(resumedMilestones[0].resumed_at)
            : new Date(booking.started_at || booking.updated_at || now);

        const workedMs = Math.max(0, now.getTime() - sessionStartedAt.getTime());
        const workedMinutes = Math.floor(workedMs / 60000);
        const workedHours = round2(workedMinutes / 60);

        const totalAmount = round2(Number(booking.total_amount || 0));
        const materialCost = round2(Number(booking.material_cost || 0));
        const overtimeCharge = round2(Number(booking.overtime_charge || 0));
        const estDurationMins = Math.max(15, Number(booking.estimated_duration || 60));
        const billableServiceTotal = Math.max(0, totalAmount - materialCost - overtimeCharge);
        const derivedRate = billableServiceTotal > 0
            ? round2(billableServiceTotal / Math.max(0.25, estDurationMins / 60))
            : this.resolveBookingHourlyRate(booking);

        // Apply < 15 min grace window when holding immediately for missing tools/materials
        const rawSessionAmount = workedMinutes < 15
            ? 0
            : Math.round((workedMinutes / 60) * derivedRate);

        const completedPayments = await prisma.payment.findMany({
            where: { booking_id: booking.id, payment_status: 'COMPLETED' },
        });
        const totalBasePaid = completedPayments.reduce((sum: number, p: any) => {
            const gResp = p.gateway_response as any;
            const baseAmt = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : Number(p.amount || 0);
            return sum + baseAmt;
        }, 0);

        // Total unpaid on order keeps upfront advance (inside totalBasePaid) reserved for end-of-job reconciliation
        const unpaidRemaining = round2(Math.max(0, totalAmount - totalBasePaid));
        const sessionAmount = round2(Math.min(rawSessionAmount, unpaidRemaining));

        const earningsConfig = await new PlatformSettingsService().getEarningsConfig().catch(() => DEFAULT_EARNINGS_CONFIG);
        const customerGst = Number(booking.customer_gst_amount || 0);
        const custGstPortion = totalAmount > 0 && customerGst > 0
            ? round2(sessionAmount * (customerGst / totalAmount))
            : 0;
        const split = calculateEarningsSplit({
            totalAmount: sessionAmount,
            materialCost: 0,
            customerGstAmount: custGstPortion,
            commissionRateOverride: booking.business_partner?.commission_rate,
            config: earningsConfig,
        });

        return {
            sessionStartedAt,
            workedMinutes,
            workedHours,
            hourlyRate: derivedRate,
            rawSessionAmount,
            sessionAmount,
            totalAmount,
            advanceAmountHeldForEnd: round2(Number(booking.advance_amount || 0)),
            totalBasePaid: round2(totalBasePaid),
            remainingPoolBeforeHold: unpaidRemaining,
            remainingAfterHold: round2(Math.max(0, unpaidRemaining - sessionAmount)),
            requiresPayment: sessionAmount > 0,
            graceApplied: workedMinutes < 15,
            estimatedPartnerShare: split.partnerNetEarning,
            estimatedPlatformFee: split.platformCommission,
            partnerShareRate: split.partnerShareRate,
            commissionRate: earningsConfig.commissionRate,
        };
    }

    async getPausePreview(bookingId: string, partnerId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true, package: true } },
                pause_milestones: { orderBy: { created_at: 'desc' } },
                business_partner: { select: { commission_rate: true } },
            } as any,
        });

        if (!booking) throw new NotFoundError('Booking not found');
        if (booking.partner_id !== partnerId) throw new UnauthorizedError('Not assigned to this booking');
        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Can only preview hold for an order currently in progress');
        }

        const summary = await this.computePauseSessionSummary(booking);
        const existingPending = ((booking as any).pause_milestones || []).find((m: any) => m.status === 'PENDING_OTP') || null;
        return {
            ...summary,
            pendingMilestone: existingPending ? { ...existingPending, pause_otp: null } : null,
        };
    }

    /**
     * Generate OTP & create/update pending hold milestone with strict timer billing
     */
    async generatePauseOTP(
        bookingId: string,
        partnerId: string,
        reason?: string,
        reasonCode?: string,
        images: string[] = []
    ): Promise<any> {
        const booking = (await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                customer: true,
                partner: { select: { user_id: true } },
                items: { include: { service: true, package: true } },
                pause_milestones: { orderBy: { created_at: 'desc' } },
                business_partner: { select: { commission_rate: true } },
            },
        })) as any;

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Can only pause a job that is currently in progress');
        }

        const existingPending = ((booking as any).pause_milestones || []).find((m: any) => m.status === 'PENDING_OTP') || null;
        const otp = (existingPending?.pause_otp && booking.pause_otp === existingPending.pause_otp)
            ? existingPending.pause_otp
            : generateOTP(4);

        const summary = await this.computePauseSessionSummary(booking);
        const cleanImages = Array.isArray(images) && images.length > 0
            ? images
            : (existingPending?.pause_images || []);
        const cleanReason = reason?.trim() || existingPending?.pause_reason || 'Order placed on hold';
        const cleanReasonCode = reasonCode || existingPending?.reason_code || 'MULTI_DAY_WORK';

        let milestone: any = null;
        const milestoneModel = (prisma as any).bookingPauseMilestone;

        // If pending milestone is already PAID, lock its paid session_amount & COMPLETED payment_status
        const keepPaidState = existingPending?.payment_status === 'COMPLETED';
        const resolvedSessionAmount = keepPaidState ? Number(existingPending.session_amount || 0) : summary.sessionAmount;
        const resolvedPaymentStatus = keepPaidState
            ? 'COMPLETED'
            : resolvedSessionAmount > 0
                ? 'PENDING'
                : 'NOT_REQUIRED';

        if (milestoneModel) {
            if (existingPending && milestoneModel.update) {
                milestone = await milestoneModel.update({
                    where: { id: existingPending.id },
                    data: {
                        pause_otp: otp,
                        pause_reason: cleanReason,
                        reason_code: cleanReasonCode,
                        pause_images: cleanImages,
                        ...(keepPaidState
                            ? {}
                            : {
                                session_started_at: summary.sessionStartedAt,
                                worked_minutes: summary.workedMinutes,
                                worked_hours: summary.workedHours,
                                hourly_rate: summary.hourlyRate,
                                session_amount: resolvedSessionAmount,
                                payment_status: resolvedPaymentStatus,
                            }),
                    },
                });
            } else if (milestoneModel.create) {
                milestone = await milestoneModel.create({
                    data: {
                        booking_id: bookingId,
                        partner_id: partnerId,
                        status: 'PENDING_OTP',
                        reason_code: cleanReasonCode,
                        session_started_at: summary.sessionStartedAt,
                        paused_at: null,
                        pause_otp: otp,
                        pause_reason: cleanReason,
                        pause_images: cleanImages,
                        worked_minutes: summary.workedMinutes,
                        worked_hours: summary.workedHours,
                        hourly_rate: summary.hourlyRate,
                        session_amount: resolvedSessionAmount,
                        payment_status: resolvedPaymentStatus,
                        partner_payout_distributed: false,
                    },
                });
            }
        }

        await prisma.booking.update({
            where: { id: bookingId },
            data: { pause_otp: otp } as any,
        });

        const requiresPayment = resolvedSessionAmount > 0 && resolvedPaymentStatus !== 'COMPLETED';

        if (booking.customer?.email) {
            try {
                await this.emailService.sendPauseOTPEmail(
                    booking.customer.email,
                    otp,
                    booking.booking_number,
                    booking.customer.full_name,
                    requiresPayment
                        ? `${cleanReason} (Completed hours bill due: ₹${resolvedSessionAmount})`
                        : cleanReason
                );
            } catch (err) {
                logger.error('Failed to send pause OTP email:', err);
            }
        }

        try {
            const notifMsg = requiresPayment
                ? `Partner requested to hold #${booking.booking_number} (${cleanReason}). Please pay ₹${resolvedSessionAmount} for ${summary.workedHours}h completed work in the Snearal App to unlock your Hold PIN.`
                : `Your partner requested to hold booking #${booking.booking_number} (${cleanReason}). Hold PIN is ${otp}.`;

            await this.notificationService.createNotification(
                booking.customer_id,
                'GENERAL',
                requiresPayment ? 'Pay Completed Hours to Hold Order' : 'Order Hold Verification PIN',
                notifMsg,
                {
                    bookingId: booking.id,
                    type: 'PAUSE_OTP',
                    ...(requiresPayment ? { sessionAmount: resolvedSessionAmount, milestoneId: milestone?.id } : { otp }),
                }
            );
        } catch (error) {
            logger.error('Failed to create pause notification:', error);
        }

        try {
            const io = getIO();
            const safeMilestoneForPartner = milestone ? { ...milestone, pause_otp: null } : null;
            const customerPayload = {
                bookingId: booking.id,
                bookingNumber: booking.booking_number,
                milestone: milestone
                    ? { ...milestone, pause_otp: requiresPayment ? null : otp }
                    : null,
                requiresPayment,
                sessionAmount: resolvedSessionAmount,
                workedHours: summary.workedHours,
                workedMinutes: summary.workedMinutes,
                pauseOtp: requiresPayment ? null : otp,
                reason: cleanReason,
                reasonCode: cleanReasonCode,
            };
            io.of('/customer').to(booking.customer_id).emit('booking:pause_requested', customerPayload);
            io.of('/customer').to(`booking:${booking.id}`).emit('booking:pause_requested', customerPayload);
            io.of('/partner').to((booking as any).partner?.user_id || partnerId).emit('booking:pause_requested', {
                ...customerPayload,
                pauseOtp: null,
                milestone: safeMilestoneForPartner,
            });
            const updatedFresh = await prisma.booking.findUnique({
                where: { id: bookingId },
                include: { customer: true, partner: { include: { user: true } } },
            });
            if (updatedFresh) this.broadcastBookingUpdate(updatedFresh);
        } catch (sockErr) {
            logger.warn(`Socket broadcast failed on generatePauseOTP ${bookingId}:`, sockErr);
        }

        return {
            otp,
            milestone: milestone ? { ...milestone, pause_otp: null } : null,
            summary: {
                ...summary,
                sessionAmount: resolvedSessionAmount,
                requiresPayment,
                paymentStatus: resolvedPaymentStatus,
            },
        };
    }

    async cancelPauseRequest(bookingId: string, partnerId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { pause_milestones: { where: { status: 'PENDING_OTP' } } } as any,
        });
        if (!booking) throw new NotFoundError('Booking not found');
        if (booking.partner_id !== partnerId) throw new UnauthorizedError('Not assigned to this booking');

        const pendingList = (booking as any).pause_milestones || [];
        const paidPending = pendingList.find((m: any) => m.payment_status === 'COMPLETED' && Number(m.paid_amount || 0) > 0);
        if (paidPending) {
            throw new BadRequestError('Customer has already paid for this hold session. Please ask the customer for their Pause PIN to place the order on hold.');
        }

        if (pendingList.length > 0 && typeof (prisma as any).bookingPauseMilestone?.updateMany === 'function') {
            await (prisma as any).bookingPauseMilestone.updateMany({
                where: { booking_id: bookingId, status: 'PENDING_OTP', payment_status: { not: 'COMPLETED' } },
                data: { status: 'CANCELLED', pause_otp: null },
            });
        }

        await prisma.booking.update({
            where: { id: bookingId },
            data: { pause_otp: null } as any,
        });

        try {
            const io = getIO();
            io.of('/customer').to(booking.customer_id).emit('booking:pause_cancelled', { bookingId });
            io.of('/customer').to(`booking:${bookingId}`).emit('booking:pause_cancelled', { bookingId });
        } catch {}

        return { message: 'Hold request cancelled. Job timer continues.', bookingId };
    }

    /**
     * Verify Pause OTP (after enforcing customer completed-hours payment when due) and place job on hold
     */
    async verifyPauseJob(bookingId: string, partnerId: string, otp: string, images: string[] = [], reason?: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                customer: true,
                pause_milestones: { orderBy: { created_at: 'desc' } },
            } as any,
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Booking must be in progress to be paused');
        }

        const pendingMilestone = ((booking as any).pause_milestones || []).find((m: any) => m.status === 'PENDING_OTP') || null;
        if (
            pendingMilestone &&
            Number(pendingMilestone.session_amount || 0) > 0 &&
            pendingMilestone.payment_status !== 'COMPLETED'
        ) {
            throw new BadRequestError(
                `Online payment of ₹${Number(pendingMilestone.session_amount).toFixed(0)} for completed hours is pending in the Customer App. Ask customer to pay first before entering Pause PIN.`
            );
        }

        if (!booking.pause_otp || booking.pause_otp !== String(otp || '').trim()) {
            throw new BadRequestError('Invalid Pause OTP. Please ask the customer for the correct verification code.');
        }

        const mergedImages = (Array.isArray(images) && images.length > 0)
            ? images
            : (pendingMilestone?.pause_images || []);
        const resolvedReason = reason?.trim() || pendingMilestone?.pause_reason || 'Order on hold (Multi-day / materials)';

        let milestone: any;
        if (pendingMilestone) {
            milestone = await prisma.bookingPauseMilestone.update({
                where: { id: pendingMilestone.id },
                data: {
                    status: 'PAUSED',
                    paused_at: new Date(),
                    pause_otp: otp,
                    pause_reason: resolvedReason,
                    ...(mergedImages.length > 0 ? { pause_images: mergedImages } : {}),
                } as any,
            });
        } else {
            milestone = await prisma.bookingPauseMilestone.create({
                data: {
                    booking_id: bookingId,
                    partner_id: partnerId,
                    status: 'PAUSED',
                    paused_at: new Date(),
                    pause_otp: otp,
                    pause_reason: resolvedReason,
                    pause_images: mergedImages,
                    payment_status: 'NOT_REQUIRED',
                } as any,
            });
        }

        // Temporarily hold partner BUSY during immediate post-hold choice popup so flash alerts don't overlap the modal
        if (typeof prisma.servicePartner?.update === 'function') {
            await prisma.servicePartner
                .update({
                    where: { id: partnerId },
                    data: { availability_status: 'BUSY' },
                })
                .catch(() => undefined);
        }

        // Update booking status to PAUSED (stays pending in Order History for resumption)
        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                status: 'PAUSED',
                is_paused: true,
                pause_otp: null,
            },
            include: {
                pause_milestones: { orderBy: { created_at: 'desc' } },
                customer: true,
                partner: { include: { user: true } }
            }
        });

        await prisma.bookingPartner.updateMany({
            where: { booking_id: bookingId, partner_id: partnerId },
            data: { status: 'PAUSED' }
        });

        await prisma.bookingStatusHistory.create({
            data: {
                booking_id: bookingId,
                status: 'PAUSED',
                changed_by: partnerId,
                notes: `Order placed on hold (${resolvedReason}). Worked ${milestone.worked_hours || 0}h, collected ₹${milestone.paid_amount || 0}.`
            }
        });

        this.broadcastBookingUpdate(updatedBooking);

        try {
            const io = getIO();
            const pausedEvt = {
                bookingId: updatedBooking.id,
                bookingNumber: updatedBooking.booking_number,
                status: 'PAUSED',
                milestone,
            };
            io.of('/customer').to(booking.customer_id).emit('booking:paused', pausedEvt);
            io.of('/customer').to(`booking:${updatedBooking.id}`).emit('booking:paused', pausedEvt);
        } catch {}

        try {
            await this.notificationService.createNotification(
                booking.customer_id,
                'GENERAL',
                'Order On Hold',
                `Booking #${booking.booking_number} is now on hold (${resolvedReason}). It stays saved so work can resume cleanly with PIN verification.`,
                { bookingId: booking.id }
            );
        } catch (error) {
            logger.error('Failed to notify customer on pause:', error);
        }

        return {
            message: 'Job placed on hold successfully.',
            booking: updatedBooking,
            milestone
        };
    }

    /**
     * Record partner's post-hold availability choice (Go for Next Order | Wait & Resume | Go Offline)
     */
    async setPostHoldAction(
        bookingId: string,
        partnerId: string,
        action: 'NEXT_JOB' | 'WAIT_RESUME' | 'OFFLINE'
    ) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { pause_milestones: { orderBy: { created_at: 'desc' } } } as any,
        });
        if (!booking) throw new NotFoundError('Booking not found');
        if (booking.partner_id !== partnerId) throw new UnauthorizedError('Not assigned to this booking');

        const partner = await prisma.servicePartner.findUnique({ where: { id: partnerId } });
        if (!partner) throw new NotFoundError('Service partner not found');

        let nextAvailability: 'AVAILABLE' | 'BUSY' | 'OFFLINE' = 'BUSY';
        if (action === 'NEXT_JOB') {
            const activeApproved = getActiveApprovedCategories(partner as any);
            if (partner.kyc_status !== 'APPROVED' || activeApproved.length === 0) {
                throw new BadRequestError('Work category approval is required to go online for flash jobs.');
            }
            const blockingCount = typeof (prisma.booking as any)?.count === 'function'
                ? await prisma.booking.count({
                    where: {
                        id: { not: bookingId },
                        partner_id: partnerId,
                        status: { in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] },
                    },
                })
                : 0;
            if (blockingCount > 0) {
                throw new BadRequestError('You already have another active job running.');
            }
            nextAvailability = 'AVAILABLE';
        } else if (action === 'OFFLINE') {
            nextAvailability = 'OFFLINE';
        }

        const latestPausedMilestone = ((booking as any).pause_milestones || []).find((m: any) => m.status === 'PAUSED') || null;
        if (latestPausedMilestone && typeof (prisma as any).bookingPauseMilestone?.update === 'function') {
            await (prisma as any).bookingPauseMilestone.update({
                where: { id: latestPausedMilestone.id },
                data: { post_hold_action: action },
            });
        }

        const updatedPartner = await prisma.servicePartner.update({
            where: { id: partnerId },
            data: {
                availability_status: nextAvailability,
                last_location_update: new Date(),
                ...(nextAvailability === 'OFFLINE' ? { went_offline_at: new Date() } : { went_offline_at: null }),
            },
        });

        return {
            bookingId,
            action,
            availabilityStatus: updatedPartner.availability_status,
            message:
                action === 'NEXT_JOB'
                    ? 'You are now Online for flash jobs while your held order stays saved in Order History.'
                    : action === 'WAIT_RESUME'
                        ? 'Waiting on held order. New flash job alerts paused until you resume or go online.'
                        : 'You are now Offline. Your held order remains saved in Order History to resume later.',
        };
    }

    /**
     * Generate OTP for resuming a paused service
     */
    async generateResumeOTP(bookingId: string, partnerId: string): Promise<string> {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { customer: true }
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'PAUSED') {
            throw new BadRequestError('Booking must be in PAUSED status to generate a Resume OTP');
        }

        // Guard against active concurrent flash jobs before resuming a held order
        if (typeof (prisma.booking as any)?.findFirst === 'function') {
            const activeOther = await prisma.booking.findFirst({
                where: {
                    id: { not: bookingId },
                    partner_id: partnerId,
                    status: { in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] },
                },
                select: { id: true, booking_number: true },
            });
            if (activeOther) {
                throw new BadRequestError(
                    `Please finish or hold your current active order (#${activeOther.booking_number}) before resuming this held order.`
                );
            }
        }

        const otp = generateOTP(4);

        await prisma.booking.update({
            where: { id: bookingId },
            data: { resume_otp: otp } as any,
        });

        if (booking.customer?.email) {
            try {
                await this.emailService.sendResumeOTPEmail(
                    booking.customer.email,
                    otp,
                    booking.booking_number,
                    booking.customer.full_name
                );
            } catch (err) {
                logger.error('Failed to send resume OTP email:', err);
            }
        }

        try {
            await this.notificationService.createNotification(
                booking.customer_id,
                'GENERAL',
                'Job Resume Verification OTP',
                `Partner is ready to resume work on booking #${booking.booking_number}. Resume OTP: ${otp}.`,
                { bookingId: booking.id, otp, type: 'RESUME_OTP' }
            );
        } catch (error) {
            logger.error('Failed to create resume notification:', error);
        }

        this.broadcastBookingUpdate(await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { customer: true, partner: { include: { user: true } } },
        }));

        return otp;
    }

    /**
     * Verify Resume OTP and transition job back to IN_PROGRESS with check-in photos
     */
    async verifyResumeJob(bookingId: string, partnerId: string, otp: string, images: string[] = []) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { customer: true }
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'PAUSED') {
            throw new BadRequestError('Booking must be PAUSED to resume');
        }

        if (typeof (prisma.booking as any)?.findFirst === 'function') {
            const activeOther = await prisma.booking.findFirst({
                where: {
                    id: { not: bookingId },
                    partner_id: partnerId,
                    status: { in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] },
                },
                select: { id: true, booking_number: true },
            });
            if (activeOther) {
                throw new BadRequestError(
                    `Please finish or hold your current active order (#${activeOther.booking_number}) before resuming this held order.`
                );
            }
        }

        if (!booking.resume_otp || booking.resume_otp !== otp) {
            throw new BadRequestError('Invalid Resume OTP. Please ask the customer for the correct verification code.');
        }

        // Find active milestone
        const latestMilestone = await prisma.bookingPauseMilestone.findFirst({
            where: { booking_id: bookingId, resumed_at: null, status: 'PAUSED' } as any,
            orderBy: { created_at: 'desc' }
        });

        if (latestMilestone) {
            await prisma.bookingPauseMilestone.update({
                where: { id: latestMilestone.id },
                data: {
                    status: 'RESUMED',
                    resumed_at: new Date(),
                    resume_otp: otp,
                    resume_images: images || [],
                } as any
            });
        }

        // Mark partner BUSY on the resumed order
        if (typeof prisma.servicePartner?.update === 'function') {
            await prisma.servicePartner
                .update({
                    where: { id: partnerId },
                    data: { availability_status: 'BUSY' },
                })
                .catch(() => undefined);
        }

        // Transition booking back to IN_PROGRESS
        const updatedBooking = await prisma.booking.update({
            where: { id: bookingId },
            data: {
                status: 'IN_PROGRESS',
                is_paused: false,
                resume_otp: null,
            },
            include: {
                pause_milestones: { orderBy: { created_at: 'desc' } },
                customer: true,
                partner: { include: { user: true } }
            }
        });

        await prisma.bookingPartner.updateMany({
            where: { booking_id: bookingId, partner_id: partnerId },
            data: { status: 'IN_PROGRESS' }
        });

        await prisma.bookingStatusHistory.create({
            data: {
                booking_id: bookingId,
                status: 'IN_PROGRESS',
                changed_by: partnerId,
                notes: 'Job resumed by partner with customer verification code'
            }
        });

        this.broadcastBookingUpdate(updatedBooking);

        try {
            const io = getIO();
            io.of('/customer').to(booking.customer_id).emit('booking:resumed', { bookingId: booking.id, status: 'IN_PROGRESS' });
            io.of('/customer').to(`booking:${booking.id}`).emit('booking:resumed', { bookingId: booking.id, status: 'IN_PROGRESS' });
        } catch {}

        try {
            await this.notificationService.createNotification(
                booking.customer_id,
                'GENERAL',
                'Job Resumed',
                `Technician has resumed work on booking #${booking.booking_number}.`,
                { bookingId: booking.id }
            );
        } catch (error) {
            logger.error('Failed to notify customer on resume:', error);
        }

        return {
            message: 'Job resumed successfully. Status updated to IN_PROGRESS.',
            booking: updatedBooking
        };
    }

    /**
     * Update partner's real-time location
     */
    async updatePartnerLocation(partnerId: string, latitude: number, longitude: number) {
        await prisma.servicePartner.update({
            where: { id: partnerId },
            data: {
                current_latitude: latitude,
                current_longitude: longitude,
                last_location_update: new Date(),
            },
        });

        // Broadcast location update via Socket.IO
        try {
            const io = getIO();
            const partner = await prisma.servicePartner.findUnique({
                where: { id: partnerId },
                include: { bookings: { where: { status: { in: ['PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS'] } } } },
            });

            if (partner && partner.bookings.length > 0) {
                // Notify customers of active bookings
                partner.bookings.forEach(booking => {
                    io.of('/customer').to(booking.customer_id).emit('partner:location_update', {
                        bookingId: booking.id,
                        latitude,
                        longitude,
                        timestamp: new Date(),
                    });
                });
            }
        } catch (error) {
            logger.warn('Failed to broadcast location update:', error);
        }

        return { message: 'Location updated successfully', latitude, longitude };
    }

    /**
     * Calculate distance between two coordinates (in km)
     */
    private calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const R = 6371; // Radius of the Earth in km
        const dLat = this.deg2rad(lat2 - lat1);
        const dLon = this.deg2rad(lon2 - lon1);
        const a =
            Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(this.deg2rad(lat1)) *
            Math.cos(this.deg2rad(lat2)) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
    }

    private deg2rad(deg: number): number {
        return deg * (Math.PI / 180);
    }

    async completeBooking(bookingId: string, partnerId: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true, package: true } },
                pause_milestones: true,
                invoice: true,
            } as any,
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.partner_id !== partnerId) {
            throw new UnauthorizedError('Not assigned to this booking');
        }

        if (booking.status !== 'IN_PROGRESS') {
            throw new BadRequestError('Booking must be in progress to complete');
        }

        // Record active working duration (excluding paused intervals between multi-day/multi-shift work)
        const { actualDurationMinutes, overtimeCharge } = this.computeDurationAndOvertime(booking);
        const alreadyAddedOvertime = Number((booking as any).overtime_charge || 0);
        const incrementalOvertime = Math.max(0, overtimeCharge - alreadyAddedOvertime);
        const finalTotalAmount = round2(Number(booking.total_amount || 0) + incrementalOvertime);

        if (incrementalOvertime > 0) {
            logger.info(`Booking ${booking.booking_number} completed with overtime charge: ₹${incrementalOvertime}`);
        }

        // Calculate unpaid balance from verified digital payments in Customer App (no offline cash auto-settlement)
        const completedPayments = await prisma.payment.findMany({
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
        const rawUnpaid = round2(Math.max(0, finalTotalAmount - totalBasePaid));
        const unpaidRemaining = (booking.payment_status === 'COMPLETED' || rawUnpaid <= 0.5) ? 0 : rawUnpaid;

        await prisma.booking.update({
            where: { id: bookingId },
            data: {
                actual_duration: actualDurationMinutes,
                overtime_charge: overtimeCharge,
                total_amount: finalTotalAmount,
                remaining_amount: unpaidRemaining,
                ...(unpaidRemaining === 0 ? { payment_status: 'COMPLETED' } : {}),
                completion_otp: null,
                start_otp: null,
            } as any
        });

        // Cancel any stray unverified PENDING_OTP hold requests cleanly
        if (
            ((booking as any).pause_milestones || []).some((m: any) => m.status === 'PENDING_OTP') &&
            typeof (prisma as any).bookingPauseMilestone?.updateMany === 'function'
        ) {
            await (prisma as any).bookingPauseMilestone.updateMany({
                where: { booking_id: bookingId, status: 'PENDING_OTP', payment_status: { not: 'COMPLETED' } },
                data: { status: 'CANCELLED', pause_otp: null },
            });
        }

        // Update partner stats
        await prisma.servicePartner.update({
            where: { id: partnerId },
            data: {
                total_bookings: { increment: 1 },
                completed_bookings: { increment: 1 },
            },
        });

        // Transition status & execute WalletService.distributeEarnings (85% partner share + tax/TDS audit)
        const completedBookingResult = await this.updateBookingStatus(
            bookingId,
            'COMPLETED',
            partnerId,
            'Service completed'
        );

        // Restore partner availability to AVAILABLE unless they went OFFLINE or have another active job
        await this.restoreAvailabilityIfNoActiveJobs(partnerId);

        // Fetch fresh stamped booking values and write final Invoice with accurate gst_amount & customer_gst_amount
        const settledBooking = await prisma.booking.findUnique({ where: { id: bookingId } }) as any;
        const discountTotal = round2(
            Number(settledBooking?.discount_amount || 0) + Number(settledBooking?.wallet_promo_discount || 0)
        );
        const invoiceTax = round2(
            Number(settledBooking?.customer_gst_amount || 0) + Number(settledBooking?.gst_amount || 0)
        );
        const invoiceSubtotal = round2(Math.max(0, finalTotalAmount + discountTotal - Number(settledBooking?.customer_gst_amount || 0)));

        if ((booking as any).invoice) {
            await prisma.invoice.update({
                where: { booking_id: bookingId },
                data: {
                    subtotal: invoiceSubtotal,
                    tax_amount: invoiceTax,
                    discount_amount: discountTotal,
                    total_amount: finalTotalAmount,
                    issued_at: new Date(),
                } as any,
            });
        } else {
            await prisma.invoice.create({
                data: {
                    invoice_number: `INV${Date.now()}`,
                    booking_id: bookingId,
                    subtotal: invoiceSubtotal,
                    tax_amount: invoiceTax,
                    discount_amount: discountTotal,
                    total_amount: finalTotalAmount,
                } as any,
            });
        }

        return completedBookingResult;
    }

    async cancelBooking(
        bookingId: string,
        userId: string,
        role: string,
        reason: string,
        options?: {
            isEmergency?: boolean;
            proofImages?: string[];
            latitude?: number;
            longitude?: number;
        }
    ) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
        });
        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        // Check if user can cancel
        const partner = await prisma.servicePartner.findUnique({
            where: { user_id: userId },
            include: { user: true }
        });

        // Also check if user is an assigned booking partner
        const isBookingPartner = partner ? await prisma.bookingPartner.findFirst({
            where: {
                booking_id: bookingId,
                partner_id: partner.id,
                status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] }
            }
        }) : null;

        const isAdmin = role === 'ADMIN' || role === 'SUPER_ADMIN';
        const isPartnerActor =
            !isAdmin &&
            booking.customer_id !== userId &&
            (role === 'SERVICE_PARTNER' || role === 'PARTNER' || Boolean(partner && (booking.partner_id === partner.id || isBookingPartner)));

        const canCancel =
            booking.customer_id === userId ||
            booking.partner_id === partner?.id ||
            Boolean(isBookingPartner) ||
            isAdmin;

        if (!canCancel) {
            throw new UnauthorizedError('You cannot cancel this booking');
        }

        // Check if cancellation is allowed
        if (booking.status === 'COMPLETED' || booking.status === 'CANCELLED') {
            throw new BadRequestError('Cannot cancel booking in current status');
        }

        // Customer cancellation rule: allowed with 100% advance refund ONLY before any partner accepts
        if (role === 'CUSTOMER') {
            const postAcceptanceStatuses = [
                'PARTNER_ACCEPTED',
                'PARTNER_ARRIVED',
                'BEFORE_PHOTOS_UPLOADED',
                'IN_PROGRESS',
                'AFTER_PHOTOS_UPLOADED',
                'PAUSED',
                'COMPLETED',
            ];
            if (booking.partner_accepted_at || postAcceptanceStatuses.includes(booking.status)) {
                throw new BadRequestError(
                    'Cannot cancel the booking once it has been accepted by a partner, and the advance payment is non-refundable.'
                );
            }
        }

        // Partner cancellation rule: mandatory photo proof at ALL distances + configurable geofence block for non-emergency
        if (isPartnerActor) {
            if (['IN_PROGRESS', 'PAUSED', 'COMPLETED', 'CANCELLED'].includes(booking.status)) {
                throw new BadRequestError(
                    'Cannot cancel an active in-progress or paused job directly. Please use Hold Order or Complete Job.'
                );
            }

            const proofImages = Array.isArray(options?.proofImages)
                ? options!.proofImages
                      .map((u) => (typeof u === 'string' ? u.trim() : ''))
                      .filter((u) => u.length >= 5)
                : [];

            if (proofImages.length === 0) {
                throw new BadRequestError(
                    'Please upload at least 1 proof photo before cancelling this booking.'
                );
            }

            const blockDistanceKm = await new PlatformSettingsService()
                .getPartnerCancelBlockDistanceKm()
                .catch(() => 1.0);

            const partnerLat =
                typeof options?.latitude === 'number' && Number.isFinite(options.latitude)
                    ? options.latitude
                    : partner?.current_latitude ?? null;
            const partnerLng =
                typeof options?.longitude === 'number' && Number.isFinite(options.longitude)
                    ? options.longitude
                    : partner?.current_longitude ?? null;

            const distanceKm =
                partnerLat !== null &&
                partnerLng !== null &&
                booking.service_latitude !== null &&
                booking.service_longitude !== null
                    ? parseFloat(
                          SpatialHexHelper.haversineDistance(
                              partnerLat,
                              partnerLng,
                              booking.service_latitude,
                              booking.service_longitude
                          ).toFixed(3)
                      )
                    : null;

            const insideBlockRadius =
                (blockDistanceKm > 0 && distanceKm !== null && distanceKm <= blockDistanceKm) ||
                booking.status === 'PARTNER_ARRIVED';

            const isEmergency = Boolean(options?.isEmergency);
            if (insideBlockRadius && !isEmergency) {
                throw new BadRequestError(
                    `You are within ${blockDistanceKm} km of the customer location. Regular cancellation is disabled; only verified emergencies with photo proof are permitted.`
                );
            }

            const partnerName = partner?.user?.full_name || 'Service Partner';

            // 1. Record partner cancellation + proof photos + distance on BookingPartner
            if (partner) {
                const updatedRows = await prisma.bookingPartner.updateMany({
                    where: {
                        booking_id: bookingId,
                        partner_id: partner.id,
                        status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] },
                    },
                    data: {
                        status: 'CANCELLED_BY_PARTNER',
                        cancellation_reason: reason,
                        cancelled_at: new Date(),
                        cancellation_proof_images: proofImages,
                        is_emergency_cancellation: isEmergency,
                        cancel_distance_km: distanceKm,
                    } as any,
                });

                if (updatedRows.count === 0) {
                    await prisma.bookingPartner.upsert({
                        where: {
                            booking_id_partner_id: {
                                booking_id: bookingId,
                                partner_id: partner.id,
                            },
                        },
                        update: {
                            status: 'CANCELLED_BY_PARTNER',
                            cancellation_reason: reason,
                            cancelled_at: new Date(),
                            cancellation_proof_images: proofImages,
                            is_emergency_cancellation: isEmergency,
                            cancel_distance_km: distanceKm,
                        } as any,
                        create: {
                            booking_id: bookingId,
                            partner_id: partner.id,
                            is_lead: true,
                            status: 'CANCELLED_BY_PARTNER',
                            cancellation_reason: reason,
                            cancelled_at: new Date(),
                            cancellation_proof_images: proofImages,
                            is_emergency_cancellation: isEmergency,
                            cancel_distance_km: distanceKm,
                        } as any,
                    });
                }

                // Restore cancelling partner's availability so they are not stuck BUSY
                await prisma.servicePartner.update({
                    where: { id: partner.id },
                    data: {
                        availability_status: 'AVAILABLE',
                    },
                }).catch((err) => {
                    logger.warn(`Could not restore partner ${partner.id} availability after cancel:`, err);
                });
            }

            // 2. Check remaining active partners for multi-partner jobs
            const remainingPartners = await prisma.bookingPartner.findMany({
                where: {
                    booking_id: bookingId,
                    status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] },
                    ...(partner ? { partner_id: { not: partner.id } } : {}),
                },
                include: {
                    partner: { include: { user: true } },
                },
            });

            let updatedBooking;
            const requiredCount = booking.required_partners_count || 1;
            const distNote = distanceKm !== null ? `${distanceKm.toFixed(2)} km away` : 'distance unavailable';

            if (remainingPartners.length > 0) {
                const leadPartner = remainingPartners[0];
                updatedBooking = await prisma.booking.update({
                    where: { id: bookingId },
                    data: {
                        partner_id: leadPartner.partner_id,
                        assigned_partners_count: remainingPartners.length,
                        reassignment_count: { increment: 1 },
                        needs_reassignment: true,
                        reassignment_reason: `Partner ${partnerName} cancelled (${isEmergency ? 'Emergency' : 'Standard'}, ${distNote}): ${reason}`,
                        status_history: {
                            create: {
                                status: booking.status,
                                changed_by: userId,
                                notes: `Partner ${partnerName} cancelled (${distNote}, ${proofImages.length} proof photo(s)): ${reason}. (${remainingPartners.length}/${requiredCount} partners remain).`,
                            },
                        },
                    },
                    include: {
                        customer: true,
                        items: { include: { service: true } },
                        assigned_partners: { include: { partner: { include: { user: true } } } },
                    },
                });
            } else {
                // Single partner or all partners cancelled: Reset cleanly and re-dispatch
                updatedBooking = await prisma.booking.update({
                    where: { id: bookingId },
                    data: {
                        partner_id: null,
                        partner_assigned_at: null,
                        partner_accepted_at: null,
                        assigned_partners_count: 0,
                        retry_count: 0,
                        current_search_radius: 2.0,
                        reassignment_count: { increment: 1 },
                        needs_reassignment: true,
                        reassignment_reason: `Partner ${partnerName} cancelled (${isEmergency ? 'Emergency' : 'Standard'}, ${distNote}): ${reason}`,
                        status: 'SEARCHING_PARTNER',
                        status_history: {
                            create: {
                                status: 'SEARCHING_PARTNER',
                                changed_by: userId,
                                notes: `Partner ${partnerName} cancelled (${distNote}, ${proofImages.length} proof photo(s)): ${reason}. System automatically searching for next available partner.`,
                            },
                        },
                    },
                    include: {
                        customer: true,
                        items: { include: { service: true } },
                        assigned_partners: { include: { partner: { include: { user: true } } } },
                    },
                });
            }

            // Realtime socket & push notifications to Customer & Admin
            try {
                const io = getIO();

                io.of('/customer').to(updatedBooking.customer_id).emit('booking:partner_reassigned', {
                    bookingId: updatedBooking.id,
                    bookingNumber: updatedBooking.booking_number,
                    reason: 'Your assigned partner had to cancel with verified proof. We are immediately assigning the next nearest available partner.',
                    requiredPartnersCount: requiredCount,
                    assignedPartnersCount: remainingPartners.length,
                    needsReassignment: true,
                });

                io.of('/admin').emit('admin:emergency_reassignment', {
                    bookingId: updatedBooking.id,
                    bookingNumber: updatedBooking.booking_number,
                    cancelledPartnerName: partnerName,
                    reason,
                    isEmergency,
                    distanceKm,
                    proofImages,
                    remainingPartnersCount: remainingPartners.length,
                    requiredPartnersCount: requiredCount,
                    needsReassignment: true,
                    timestamp: new Date().toISOString(),
                });

                await this.notificationService.createNotification(
                    updatedBooking.customer_id,
                    'GENERAL',
                    'Switching to another partner',
                    `Your previous partner had to cancel (${isEmergency ? 'emergency' : 'unavailable'}). We are automatically connecting your booking to the next available partner right away.`,
                    { bookingId: updatedBooking.id }
                );

                this.broadcastBookingUpdate(updatedBooking);
            } catch (error) {
                logger.error('Failed to notify customer/admin of partner cancellation:', error);
            }

            // Switch immediately to next available partner (excluding cancelling partner)
            this.findAndNotifyPartners(bookingId).catch((err) =>
                logger.error(`Re-assignment error after partner cancel for ${bookingId}:`, err)
            );

            return updatedBooking;
        }

        // Calculate refund amount excluding any already-worked & settled hold milestones
        const completedPayments = await prisma.payment.findMany({
            where: {
                booking_id: bookingId,
                payment_status: 'COMPLETED',
            },
        });
        const totalBasePaid = completedPayments.reduce((sum: number, p: any) => {
            const gResp = p.gateway_response as any;
            const baseAmt = (gResp && typeof gResp.base_amount === 'number') ? gResp.base_amount : p.amount;
            return sum + Number(baseAmt || 0);
        }, 0);
        const settledMilestonePaid = (typeof (prisma as any).bookingPauseMilestone?.findMany === 'function')
            ? await (prisma as any).bookingPauseMilestone
                .findMany({ where: { booking_id: bookingId, payment_status: 'COMPLETED' }, select: { paid_amount: true } })
                .then((rows: any[]) => (rows || []).reduce((s: number, r: any) => s + Number(r.paid_amount || 0), 0))
                .catch(() => 0)
            : 0;
        const refundablePool = Math.max(0, totalBasePaid - settledMilestonePaid);

        let refundAmount = 0;
        if (refundablePool > 0 && (booking.payment_status === 'COMPLETED' || booking.payment_status === 'PARTIAL')) {
            if (['PENDING', 'SEARCHING_PARTNER', 'PARTNER_NOT_FOUND', 'PARTNER_ASSIGNED', 'BOOKED'].includes(booking.status) && !booking.partner_accepted_at) {
                // Full 100% refund of advance/paid pool before partner acceptance
                refundAmount = refundablePool;
            } else {
                const serviceStartRef = (booking as any).scheduled_date_time || booking.scheduled_date;
                const hoursUntilService = (new Date(serviceStartRef).getTime() - Date.now()) / (1000 * 60 * 60);

                if (hoursUntilService > 24) {
                    refundAmount = refundablePool * 0.9; // 90% refund of unworked paid pool
                } else if (hoursUntilService > 2) {
                    refundAmount = refundablePool * 0.5; // 50% refund of unworked paid pool
                }
            }
            refundAmount = parseFloat(refundAmount.toFixed(2));
        }

        if (refundAmount > 0) {
            const { PaymentService } = await import('./payment.service');
            const paymentService = new PaymentService();
            await paymentService.processRefund(bookingId, refundAmount, `Cancellation refund: ${reason}`, userId);
        }

        // Release reserved promo wallet credits if booking is cancelled cleanly
        const promoUsed = Number((booking as any).wallet_promo_discount || 0);
        if (promoUsed > 0) {
            try {
                const { WalletService } = await import('./wallet.service');
                await new WalletService().restorePromoWalletForBooking(booking.customer_id, bookingId, promoUsed);
            } catch (promoErr) {
                logger.warn(`Failed restoring promo credits on booking cancellation ${bookingId}:`, promoErr);
            }
        }

        return await this.updateBookingStatus(
            bookingId,
            'CANCELLED',
            userId,
            reason
        );
    }

    async rateBooking(bookingId: string, customerId: string, rating: number, review?: string) {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: { partner: true },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (booking.customer_id !== customerId) {
            throw new UnauthorizedError('Only the customer can rate this booking');
        }

        if (booking.status !== 'COMPLETED') {
            throw new BadRequestError('Can only rate completed bookings');
        }

        if (!booking.partner_id) {
            throw new BadRequestError('No partner assigned to rate');
        }

        // Delegate to ReviewService for the new canonical flow (backward compat)
        const { ReviewService } = await import('./review.service');
        const reviewService = new ReviewService();
        await reviewService.submitReview(bookingId, customerId, 'CUSTOMER', {
            rating,
            comment: review,
            type: 'CUSTOMER_TO_PARTNER',
        });

        // Update booking status to RATED
        await this.updateBookingStatus(
            bookingId,
            'RATED',
            customerId,
            'Customer provided rating'
        );

        return { message: 'Rating submitted successfully' };
    }

    /**
     * Notify all partners that a job has been taken/claimed
     */
    private broadcastJobTaken(bookingId: string, categoryId: string) {
        try {
            const io = getIO();
            // In a production environment, you'd use a room based on categoryId 
            // for more efficient broadcasting. For now, we broadcast to all partners 
            // and the app will filter by bookingId.
            io.of('/partner').emit('job_taken', {
                bookingId,
                categoryId,
                timestamp: new Date()
            });
            logger.info(`Broadcasted job_taken for booking ${bookingId} to partners`);
        } catch (error) {
            logger.warn('Failed to broadcast job_taken event:', error);
        }
    }
}
