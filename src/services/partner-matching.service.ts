import prisma from '../config/database';
import { NotFoundError, BadRequestError } from '../utils/errors';
import logger from '../utils/logger';
import { ServicePartner } from '@prisma/client';
import { SpatialHexHelper } from '../utils/spatial-hex.helper';
import { getActiveApprovedCategories } from '../utils/category-verification';

interface PartnerWithDistance extends ServicePartner {
    distance: number;
    hexDistance: number;
    isHeadingHome: boolean;
    user: {
        id: string;
        full_name: string;
        phone_number: string | null;
    };
}

export class PartnerMatchingService {
    /**
     * Calculate distance between two points using Haversine formula
     * Returns distance in kilometers
     */
    private calculateDistance(
        lat1: number,
        lon1: number,
        lat2: number,
        lon2: number
    ): number {
        return SpatialHexHelper.haversineDistance(lat1, lon1, lat2, lon2);
    }

    /**
     * Find available partners for a booking based on:
     * 1. Multi-skill category competence (primary category, skill_categories, or catalog service)
     * 2. Hexagonal grid spatial indexing and location proximity
     * 3. End-of-Day destination mode ("Go to Home Location")
     * 4. Availability & KYC status
     */
    async findAvailablePartners(bookingId: string, maxRadiusKm?: number): Promise<PartnerWithDistance[]> {
        logger.info(`Finding available partners for booking: ${bookingId} (Max Radius: ${maxRadiusKm || 'standard'} km)`);

        // Get booking details with service and category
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
            },
        });

        if (!booking) {
            throw new NotFoundError('Booking not found');
        }

        if (!booking.items || booking.items.length === 0) {
            throw new BadRequestError('Booking has no service items');
        }

        const serviceItem = booking.items[0];
        const categoryId = serviceItem.service.category_id;
        const bookingLat = booking.service_latitude;
        const bookingLon = booking.service_longitude;

        if (!bookingLat || !bookingLon) {
            throw new BadRequestError('Booking location not specified');
        }

        // Calculate booking hexagonal grid cell and 2-ring neighborhood
        const bookingHex = SpatialHexHelper.latLngToHex(bookingLat, bookingLon);
        const bookingHexNeighbors = SpatialHexHelper.getHexNeighbors(bookingHex, 2);

        logger.info(`Searching for partners in category: ${serviceItem.service.category.name} (${categoryId})`);
        logger.info(`Booking location: ${bookingLat}, ${bookingLon} [Hex Index: ${bookingHex}]`);

        // Exclude partners who already cancelled this specific booking
        const excludedBookingPartners = await prisma.bookingPartner.findMany({
            where: {
                booking_id: bookingId,
                status: { in: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] },
            },
            select: { partner_id: true },
        });
        const excludedPartnerIds = excludedBookingPartners.map((bp) => bp.partner_id);

        // Find all available partners whose APPROVED & active categories include the requested booking category
        const candidatePartners = await prisma.servicePartner.findMany({
            where: {
                ...(excludedPartnerIds.length > 0 ? { id: { notIn: excludedPartnerIds } } : {}),
                OR: [
                    { approved_categories: { has: categoryId } },
                    { services: { some: { service: { category_id: categoryId }, is_available: true } } },
                    { AND: [{ identity_kyc_approved: false }, { category_id: categoryId }, { kyc_status: 'APPROVED' }] },
                ],
                availability_status: 'AVAILABLE',
                partner_status: { notIn: ['SUSPENDED', 'INACTIVE', 'REJECTED'] as any },
                kyc_status: 'APPROVED',
                is_on_hold: false,
                is_blacklisted: false,
                user: {
                    is_active: true
                },
                bookings: {
                    none: {
                        status: {
                            in: ['PARTNER_ASSIGNED', 'PARTNER_ACCEPTED', 'PARTNER_ARRIVED', 'IN_PROGRESS']
                        }
                    }
                }
            },
            include: {
                user: {
                    select: {
                        id: true,
                        full_name: true,
                        phone_number: true,
                    },
                },
            },
        });

        // Double-check strictly against selected ∩ approved_categories so pending/removed categories never leak orders
        const partners = candidatePartners.filter((p) =>
            getActiveApprovedCategories(p as any).includes(categoryId)
        );

        logger.info(`Found ${partners.length} multi-skill competent partners in DB for category: ${categoryId}`);

        // Calculate distance, hex matching, and Destination Mode ("Go to Home Location")
        const partnersWithDistance: PartnerWithDistance[] = partners
            .map((partner) => {
                const partnerLat = partner.current_latitude;
                const partnerLon = partner.current_longitude;

                const distance = (partnerLat && partnerLon) 
                    ? this.calculateDistance(bookingLat, bookingLon, partnerLat, partnerLon)
                    : 999999;

                // Partner's current hex cell
                const partnerHex = partner.h3_index || (partnerLat && partnerLon ? SpatialHexHelper.latLngToHex(partnerLat, partnerLon) : null);
                const isInHexNeighborDisk = partnerHex ? bookingHexNeighbors.includes(partnerHex) : false;

                // Check "Go to Home Location" destination mode
                let isHeadingHome = true;
                if (partner.destination_mode_active && partner.home_latitude && partner.home_longitude && partnerLat && partnerLon) {
                    isHeadingHome = SpatialHexHelper.isTowardsHome(
                        partnerLat,
                        partnerLon,
                        bookingLat,
                        bookingLon,
                        partner.home_latitude,
                        partner.home_longitude
                    );
                }

                return {
                    ...partner,
                    distance,
                    hexDistance: isInHexNeighborDisk ? 0 : 1,
                    isHeadingHome,
                };
            })
            .filter((p): p is PartnerWithDistance => {
                if (!p) return false;
                
                // If partner is in Destination Mode, exclude orders that take them further away from home
                if (p.destination_mode_active && !p.isHeadingHome) {
                    logger.info(`  ❌ Partner ${p.user.full_name} skipped: Order direction does not match residential Home route`);
                    return false;
                }

                if (process.env.NODE_ENV === 'development' && !maxRadiusKm) return true;
                const effectiveRadius = maxRadiusKm || p.service_radius || 15;
                return p.distance <= effectiveRadius;
            })
            .sort((a, b) => {
                // Prioritize destination mode partners whose home route matches
                if (a.destination_mode_active && !b.destination_mode_active) return -1;
                if (!a.destination_mode_active && b.destination_mode_active) return 1;

                // Then sort by distance
                return (a.distance || 0) - (b.distance || 0);
            });

        logger.info(`${partnersWithDistance.length} partners selected for dispatching`);
        partnersWithDistance.forEach(p => {
            logger.info(`  - ${p.user.full_name}: ${p.distance?.toFixed(2)}km away (Destination Mode: ${p.destination_mode_active ? 'ON' : 'OFF'})`);
        });

        return partnersWithDistance;
    }

    /**
     * Find busy partners within maxRadiusKm who are currently in progress
     * and nearing completion (elapsed >= 70% of duration)
     */
    async findBusyPartnersEndingSoon(bookingId: string, maxRadiusKm: number = 12): Promise<PartnerWithDistance[]> {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            include: {
                items: { include: { service: true } }
            }
        });

        if (!booking || !booking.service_latitude || !booking.service_longitude) return [];
        const categoryId = booking.items[0]?.service?.category_id;
        const bLat = booking.service_latitude;
        const bLng = booking.service_longitude;
        const now = Date.now();

        const busyExcluded = await prisma.bookingPartner.findMany({
            where: {
                booking_id: bookingId,
                status: { in: ['CANCELLED_BY_PARTNER', 'REASSIGNED'] },
            },
            select: { partner_id: true },
        });
        const busyExcludedIds = busyExcluded.map((bp) => bp.partner_id);

        const busyCandidates = await prisma.servicePartner.findMany({
            where: {
                ...(busyExcludedIds.length > 0 ? { id: { notIn: busyExcludedIds } } : {}),
                OR: [
                    { approved_categories: { has: categoryId } },
                    { services: { some: { service: { category_id: categoryId }, is_available: true } } },
                    { AND: [{ identity_kyc_approved: false }, { category_id: categoryId }, { kyc_status: 'APPROVED' }] },
                ],
                availability_status: 'BUSY',
                kyc_status: 'APPROVED',
                partner_status: { notIn: ['SUSPENDED', 'INACTIVE', 'REJECTED'] as any },
                is_on_hold: false,
                is_blacklisted: false,
                user: { is_active: true },
                bookings: {
                    some: {
                        status: 'IN_PROGRESS'
                    }
                }
            },
            include: {
                user: { select: { id: true, full_name: true, phone_number: true } },
                bookings: {
                    where: { status: 'IN_PROGRESS' },
                    include: { items: { include: { service: true } } }
                }
            }
        });

        const busyPartners = busyCandidates.filter((p) =>
            getActiveApprovedCategories(p as any).includes(categoryId)
        );

        const qualified: PartnerWithDistance[] = [];

        for (const p of busyPartners) {
            const pLat = p.current_latitude;
            const pLng = p.current_longitude;
            if (!pLat || !pLng) continue;

            const distance = this.calculateDistance(bLat, bLng, pLat, pLng);
            if (distance > maxRadiusKm) continue;

            const activeBooking = p.bookings[0];
            if (!activeBooking) continue;

            const startedTime = activeBooking.started_at ? activeBooking.started_at.getTime() : activeBooking.created_at.getTime();
            const elapsedMins = (now - startedTime) / 60000;
            const estDuration = activeBooking.estimated_duration || 60;
            const percentElapsed = (elapsedMins / estDuration) * 100;

            // Qualified if at least 70% elapsed or within 15 minutes of expected finish
            if (percentElapsed >= 70 || (estDuration - elapsedMins) <= 15) {
                qualified.push({
                    ...p,
                    distance,
                    hexDistance: 0,
                    isHeadingHome: false
                });
            }
        }

        return qualified.sort((a, b) => a.distance - b.distance);
    }

    /**
     * Check if a booking can still be accepted by a partner
     * Returns true if booking is available, false otherwise
     */
    async isBookingAvailable(bookingId: string): Promise<boolean> {
        const booking = await prisma.booking.findUnique({
            where: { id: bookingId },
            select: { status: true, partner_id: true, payment_status: true, advance_amount: true },
        });

        if (!booking) {
            return false;
        }

        // Block bookings awaiting upfront advance part-payment
        if (booking.status === 'PENDING' && booking.payment_status === 'PENDING' && (booking.advance_amount || 0) > 0) {
            return false;
        }

        // Booking is available if it's in SEARCHING_PARTNER or confirmed PENDING status
        // and no partner is assigned yet
        return (
            (booking.status === 'SEARCHING_PARTNER' || booking.status === 'PENDING') &&
            !booking.partner_id
        );
    }

    /**
     * Record partner rejection for tracking
     */
    async recordRejection(
        bookingId: string,
        partnerId: string,
        reason?: string
    ): Promise<void> {
        try {
            // Log rejection (could be stored in a separate table if needed)
            logger.info(`Partner ${partnerId} rejected booking ${bookingId}. Reason: ${reason || 'Not specified'}`);

            // Create notification record (log rejection)
            await prisma.notification.create({
                data: {
                    user_id: partnerId,
                    type: 'GENERAL',
                    title: 'Booking Rejected',
                    message: `You rejected booking. ${reason ? `Reason: ${reason}` : ''}`,
                },
            });
        } catch (error) {
            logger.error('Failed to record rejection:', error);
        }
    }

    /**
     * Get partners who have already been notified about a booking
     * Note: This is a simplified version without metadata filtering
     */
    async getNotifiedPartners(_bookingId: string): Promise<string[]> {
        // For now, return empty array since metadata field doesn't exist in schema
        // In production, you'd want to add a separate booking_notifications table
        return [];
    }
}
