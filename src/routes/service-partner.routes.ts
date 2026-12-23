import { Router } from 'express';
import { PartnerController } from '../controllers/partner.controller';
import { authenticateToken, authorize } from '../middleware/auth.middleware';
import prisma from '../config/database';
import { successResponse } from '../utils/response';
import { ServiceController } from '../controllers/service.controller';

const router = Router();
const partnerController = new PartnerController();
const serviceController = new ServiceController();

// All routes require authentication
router.use(authenticateToken);

/**
 * @swagger
 * /partner/availability:
 *   patch:
 *     summary: Set status to ONLINE or OFFLINE
 *     tags: [Service & Availability]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [ONLINE, OFFLINE]
 *     responses:
 *       200:
 *         description: Availability updated
 */
router.patch(
    '/availability',
    authorize('SERVICE_PARTNER'),
    partnerController.updateAvailability
);

/**
 * @swagger
 * /partner/stats:
 *   get:
 *     summary: Quick summary for dashboard (Current Job, Today Earnings, Rating)
 *     tags: [Partner Dashboard]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Dashboard stats returned
 */
router.get(
    '/stats',
    authorize('SERVICE_PARTNER'),
    partnerController.getDashboardStats
);

/**
 * @swagger
 * /partner/me/availability:
 *   patch:
 *     summary: Set status to ONLINE or OFFLINE (alias)
 *     tags: [Service & Availability]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Availability updated
 */
router.patch(
    '/me/availability',
    authorize('SERVICE_PARTNER'),
    partnerController.updateAvailability
);

router.get(
    '/earnings-pamphlet',
    authorize('SERVICE_PARTNER'),
    serviceController.getPartnerEarningsPamphlet
);

/**
 * @swagger
 * /partner/services:
 *   get:
 *     summary: List services currently offered by the partner
 *     tags: [Service & Availability]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of partner services
 */
router.get(
    '/services',
    authorize('SERVICE_PARTNER'),
    async (req, res, next) => {
        try {
            const userId = (req as any).user.userId;
            console.log(`🔍 [DEBUG] Fetching services for Partner UserID: ${userId}`);

            const servicePartner = await prisma.servicePartner.findUnique({
                where: { user_id: userId },
                include: {
                    services: {
                        include: {
                            service: {
                                include: {
                                    category: true,
                                    packages: {
                                        where: { is_active: true },
                                        orderBy: { hours: 'asc' },
                                    },
                                },
                            },
                        },
                    },
                },
            });

            if (!servicePartner) {
                console.log(`❌ [DEBUG] Service partner not found for UserID: ${userId}`);
                return res.status(404).json({ success: false, message: 'Service partner not found' });
            }

            console.log(`✅ [DEBUG] Found ${servicePartner.services.length} services for partner ${servicePartner.id}`);
            return res.json(successResponse(servicePartner.services, 'Services retrieved successfully'));
        } catch (error) {
            console.error('🔥 [DEBUG] Error in /partner/services:', error);
            return next(error);
        }
    }
);

/**
 * @swagger
 * /partner/services/sync:
 *   post:
 *     summary: Link new services from the platform to the partner profile
 *     tags: [Service & Availability]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               serviceIds:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Services synced
 */
router.post(
    '/services/sync',
    authorize('SERVICE_PARTNER'),
    async (req, res, next) => {
        try {
            const userId = (req as any).user.userId;
            const { serviceIds } = req.body;

            const servicePartner = await prisma.servicePartner.findUnique({
                where: { user_id: userId }
            });

            if (!servicePartner) {
                return res.status(404).json({ success: false, message: 'Service partner not found' });
            }

            // Delete existing services
            await prisma.partnerService.deleteMany({
                where: { partner_id: servicePartner.id }
            });

            // Add new services
            if (serviceIds && serviceIds.length > 0) {
                await prisma.partnerService.createMany({
                    data: serviceIds.map((serviceId: string) => ({
                        partner_id: servicePartner.id,
                        service_id: serviceId,
                        is_available: true
                    }))
                });
            }

            // Get updated services
            const updatedServices = await prisma.partnerService.findMany({
                where: { partner_id: servicePartner.id },
                include: {
                    service: {
                        include: {
                            category: true
                        }
                    }
                }
            });

            return res.json(successResponse(updatedServices, 'Services synced successfully'));
        } catch (error) {
            return next(error);
        }
    }
);

// Payout Methods & Wallet
router.get('/payout-methods', authorize('SERVICE_PARTNER'), partnerController.getPayoutMethods);
router.post('/payout-methods', authorize('SERVICE_PARTNER'), partnerController.addPayoutMethod);
router.patch('/payout-methods/:id/default', authorize('SERVICE_PARTNER'), partnerController.setDefaultPayoutMethod);
router.delete('/payout-methods/:id', authorize('SERVICE_PARTNER'), partnerController.deletePayoutMethod);
router.post('/wallet/instant-payout', authorize('SERVICE_PARTNER'), partnerController.requestInstantPayout);

// Preferences (Destination Mode, Auto-Transfer, Minimum Threshold)
router.patch('/preferences', authorize('SERVICE_PARTNER'), partnerController.updatePreferences);

// Referral Program
router.get('/referral', authorize('SERVICE_PARTNER'), partnerController.getReferralInfo);

// Merchandise Store
router.get('/merchandise', authorize('SERVICE_PARTNER'), partnerController.getMerchandiseKits);
router.post('/merchandise/order', authorize('SERVICE_PARTNER'), partnerController.orderMerchandiseKit);
router.get('/merchandise/my-orders', authorize('SERVICE_PARTNER'), partnerController.getMerchandiseOrders);

// High Demand Surge Areas
router.get('/high-demand-areas', authorize('SERVICE_PARTNER'), partnerController.getHighDemandAreas);

// Direct / Walk-In Job Creation by Partner
router.post('/direct-job', authorize('SERVICE_PARTNER'), partnerController.createDirectJob);

// Daily Milestone Rewards Progress
router.get('/rewards/today', authorize('SERVICE_PARTNER'), partnerController.getTodayRewards);

// Referral Program Stats
router.get('/referral/stats', authorize('SERVICE_PARTNER'), partnerController.getReferralStats);

export default router;
