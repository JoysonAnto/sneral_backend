import { Request, Response, NextFunction } from 'express';
import { LocationTrackingService } from '../services/location-tracking.service';
import { successResponse } from '../utils/response';
import { BadRequestError, UnauthorizedError } from '../utils/errors';
import prisma from '../config/database';

export class LocationTrackingController {
    private locationService: LocationTrackingService;

    constructor() {
        this.locationService = new LocationTrackingService();
    }

    // Partner updates their location (auto-called when online)
    updateLocation = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const partner = await import('../config/database').then(m =>
                m.default.servicePartner.findUnique({
                    where: { user_id: req.user!.userId }
                })
            );

            if (!partner) {
                throw new Error('Service partner profile not found');
            }

            const lat = req.body.latitude ?? req.body.lat;
            const lng = req.body.longitude ?? req.body.lng;
            const { accuracy, bookingId } = req.body;

            if (lat === undefined || lng === undefined) {
                throw new BadRequestError('Latitude and longitude coordinates are required');
            }

            const location = await this.locationService.recordPartnerLocation(
                partner.id,
                Number(lat),
                Number(lng),
                accuracy,
                bookingId
            );

            res.json(successResponse(location, 'Location updated successfully'));
        } catch (error) {
            next(error);
        }
    };

    // Get partner's own location history
    getMyLocationHistory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const partner = await import('../config/database').then(m =>
                m.default.servicePartner.findUnique({
                    where: { user_id: req.user!.userId }
                })
            );

            if (!partner) {
                throw new Error('Service partner profile not found');
            }

            const { startDate, endDate, limit } = req.query;

            const history = await this.locationService.getPartnerLocationHistory(
                partner.id,
                startDate ? new Date(startDate as string) : undefined,
                endDate ? new Date(endDate as string) : undefined,
                limit ? parseInt(limit as string) : 100
            );

            res.json(successResponse(history, 'Location history retrieved'));
        } catch (error) {
            next(error);
        }
    };

    // Admin: Get all online partners with locations
    getAllOnlinePartners = async (_req: Request, res: Response, next: NextFunction) => {
        try {
            const partners = await this.locationService.getAllOnlinePartners();
            res.json(successResponse(partners, 'Online partners retrieved'));
        } catch (error) {
            next(error);
        }
    };

    // Admin: Get location history for specific partner
    getPartnerLocationHistory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { partnerId } = req.params;
            const { startDate, endDate, limit } = req.query;

            const history = await this.locationService.getPartnerLocationHistory(
                partnerId,
                startDate ? new Date(startDate as string) : undefined,
                endDate ? new Date(endDate as string) : undefined,
                limit ? parseInt(limit as string) : 100
            );

            res.json(successResponse(history, 'Partner location history retrieved'));
        } catch (error) {
            next(error);
        }
    };

    // Admin: Get location history for a booking
    getBookingLocationHistory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId } = req.params;
            const history = await this.locationService.getBookingLocationHistory(bookingId);
            res.json(successResponse(history, 'Booking location history retrieved'));
        } catch (error) {
            next(error);
        }
    };

    // Admin: Get activity logs for a booking
    getBookingActivityLogs = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId } = req.params;
            const logs = await this.locationService.getBookingActivityLogs(bookingId);
            res.json(successResponse(logs, 'Activity logs retrieved'));
        } catch (error) {
            next(error);
        }
    };

    // Admin: Get all activity logs with filters
    getAllActivityLogs = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { startDate, endDate, actorType, action, limit, page } = req.query;

            const result = await this.locationService.getAllActivityLogs({
                startDate: startDate ? new Date(startDate as string) : undefined,
                endDate: endDate ? new Date(endDate as string) : undefined,
                actorType: actorType as string,
                action: action as string,
                limit: limit ? parseInt(limit as string) : 50,
                page: page ? parseInt(page as string) : 1,
            });

            res.json(successResponse(result.logs, 'Activity logs retrieved', result.pagination));
        } catch (error) {
            next(error);
        }
    };

    /**
     * Customer: Get current location of assigned partner for a booking
     */
    getCustomerBookingTracking = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId } = req.params;
            const userId = req.user!.userId;

            // Fetch booking with partner details
            const booking = await prisma.booking.findUnique({
                where: { id: bookingId },
                include: {
                    reviews: {
                        select: {
                            id: true,
                            rating: true,
                            type: true,
                        },
                    },
                    partner: {
                        include: {
                            user: {
                                select: {
                                    id: true,
                                    full_name: true,
                                    phone_number: true,
                                    profile: { select: { avatar_url: true } },
                                }
                            }
                        }
                    }
                }
            });

            if (!booking) {
                throw new BadRequestError('Booking not found');
            }

            // Verify booking belongs to customer
            if (booking.customer_id !== userId) {
                throw new UnauthorizedError('Unauthorized to track this booking');
            }

            if (!booking.partner_id || !booking.partner) {
                return res.json(successResponse({
                    status: booking.status,
                    partner: null,
                    location: null,
                    arrivalPromiseMinutes: 30,
                }, 'Partner not yet assigned'));
            }

            // Return partner's current location and tracking info (omit location when GPS is unavailable)
            const hasPartnerCoords =
                booking.partner.current_latitude != null &&
                booking.partner.current_longitude != null;
            const acceptedAt = (booking as any).partner_accepted_at || (booking as any).partner_assigned_at || null;
            const arrivalDeadline = acceptedAt
                ? new Date(new Date(acceptedAt).getTime() + 30 * 60 * 1000).toISOString()
                : null;
            const partnerPhoto =
                (booking.partner as any).profile_image ||
                (booking.partner.user as any)?.profile?.avatar_url ||
                null;

            const customerReview = Array.isArray((booking as any).reviews)
                ? (booking as any).reviews.find((r: any) => !r?.type || r.type === 'CUSTOMER_TO_PARTNER') || null
                : null;

            const trackingInfo = {
                status: booking.status,
                startedAt: (booking as any).started_at || null,
                started_at: (booking as any).started_at || null,
                partnerAcceptedAt: (booking as any).partner_accepted_at || null,
                partnerAssignedAt: (booking as any).partner_assigned_at || null,
                arrivalPromiseMinutes: 30,
                arrivalDeadline,
                estimatedDuration: (booking as any).estimated_duration ?? 60,
                extraHours: (booking as any).extra_hours ?? 0,
                extraHoursAmount: (booking as any).extra_hours_amount ?? 0,
                hourlyRate: (booking as any).hourly_rate ?? null,
                totalAmount: Number((booking as any).total_amount ?? 0),
                remainingAmount: Number((booking as any).remaining_amount ?? 0),
                hasRated: Boolean(customerReview),
                rating: customerReview?.rating ?? null,
                review: customerReview,
                reviews: (booking as any).reviews || [],
                partner: {
                    id: booking.partner.id,
                    user_id: booking.partner.user_id,
                    userId: booking.partner.user_id,
                    name: booking.partner.user.full_name,
                    phone: booking.partner.user.phone_number,
                    rating: (booking.partner as any).rating ?? 4.8,
                    photo: partnerPhoto,
                    availability: booking.partner.availability_status,
                },
                location: hasPartnerCoords
                    ? {
                        latitude: booking.partner.current_latitude,
                        longitude: booking.partner.current_longitude,
                        lastUpdate: booking.partner.last_location_update,
                    }
                    : null,
            };

            return res.json(successResponse(trackingInfo, 'Tracking info retrieved'));
        } catch (error) {
            return next(error);
        }
    };

    /**
     * Public: Get nearby partners for discovery map
     */
    getNearbyPartners = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { lat, lng, radius } = req.query;

            if (!lat || !lng) {
                throw new BadRequestError('Latitude and Longitude are required');
            }

            const partners = await this.locationService.getPublicNearbyPartners(
                parseFloat(lat as string),
                parseFloat(lng as string),
                radius ? parseFloat(radius as string) : 10
            );

            res.json(successResponse(partners, 'Nearby partners retrieved'));
        } catch (error) {
            next(error);
        }
    };
}
