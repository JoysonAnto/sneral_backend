import prisma from '../config/database';
import { BadRequestError, ForbiddenError, NotFoundError } from '../utils/errors';

const CLOSED_BOOKING_STATUSES = new Set([
    'COMPLETED',
    'CANCELLED',
    'CANCELED',
    'REJECTED',
    'EXPIRED',
]);

export interface BookingCommunicationContext {
    booking: any;
    peerUserId: string;
    isCustomer: boolean;
    isPartner: boolean;
    isBusinessPartner: boolean;
    isAdmin: boolean;
}

/**
 * Verifies whether the acting user is a valid participant for a booking conversation/call
 * and resolves the counterpart user's ID (User.id).
 * When requireActiveBooking is true, rejects unpaid PENDING or closed bookings.
 */
export async function verifyBookingCommunicationAccess(params: {
    bookingId: string;
    actorUserId: string;
    actorRole?: string;
    requireActiveBooking?: boolean;
}): Promise<BookingCommunicationContext> {
    const { bookingId, actorUserId, actorRole, requireActiveBooking = false } = params;

    if (!bookingId) {
        throw new BadRequestError('Booking ID is required');
    }

    const booking = await prisma.booking.findUnique({
        where: { id: bookingId },
        include: {
            partner: { select: { id: true, user_id: true } },
            assigned_partners: {
                where: { status: { notIn: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] } },
                include: { partner: { select: { id: true, user_id: true } } },
            },
        },
    });

    if (!booking) {
        throw new NotFoundError('Booking not found');
    }

    const isAdmin = actorRole === 'ADMIN' || actorRole === 'SUPER_ADMIN' || actorRole === 'SUPER-ADMIN';
    const isCustomer = booking.customer_id === actorUserId;

    let partnerUserId: string | null = (booking as any).partner?.user_id || null;
    if (!partnerUserId && booking.partner_id) {
        const sp = await prisma.servicePartner.findUnique({
            where: { id: booking.partner_id },
            select: { user_id: true },
        });
        partnerUserId = sp?.user_id || null;
    }

    const assignedPartners = Array.isArray((booking as any).assigned_partners)
        ? (booking as any).assigned_partners
        : [];
    const matchingSecondary = assignedPartners.find((ap: any) => ap.partner?.user_id === actorUserId);

    let isPartner = Boolean((partnerUserId && partnerUserId === actorUserId) || matchingSecondary);
    if (!isPartner && actorRole === 'SERVICE_PARTNER' && booking.partner_id) {
        const actingPartner = await prisma.servicePartner.findUnique({
            where: { user_id: actorUserId },
            select: { id: true, user_id: true },
        });
        if (actingPartner && actingPartner.id === booking.partner_id) {
            isPartner = true;
            partnerUserId = actingPartner.user_id;
        }
    }

    if (!partnerUserId && assignedPartners.length > 0) {
        partnerUserId = assignedPartners[0]?.partner?.user_id || null;
    }

    let isBusinessPartner = false;
    if (actorRole === 'BUSINESS_PARTNER' && (booking as any).business_partner_id) {
        const bp = await prisma.businessPartner.findUnique({
            where: { user_id: actorUserId },
            select: { id: true },
        });
        isBusinessPartner = bp?.id === (booking as any).business_partner_id;
    }

    if (!isCustomer && !isPartner && !isBusinessPartner && !isAdmin) {
        throw new ForbiddenError('You are not a participant in this booking');
    }

    const upperStatus = String(booking.status || '').toUpperCase();
    if (requireActiveBooking) {
        if (CLOSED_BOOKING_STATUSES.has(upperStatus)) {
            throw new ForbiddenError('Messaging and calling are closed for completed or cancelled bookings');
        }
        const awaitingAdvance =
            upperStatus === 'PENDING' &&
            String(booking.payment_status || '').toUpperCase() === 'PENDING' &&
            Number((booking as any).advance_amount || 0) > 0;
        if (awaitingAdvance) {
            throw new ForbiddenError('Booking advance payment must be completed before messaging or calling');
        }
    }

    const peerUserId = isCustomer ? partnerUserId : booking.customer_id;
    if (!peerUserId) {
        throw new BadRequestError('No partner is assigned to this booking yet');
    }

    return {
        booking,
        peerUserId,
        isCustomer,
        isPartner,
        isBusinessPartner,
        isAdmin,
    };
}
