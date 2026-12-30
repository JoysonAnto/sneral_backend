import { Router } from 'express';
import { BookingController } from '../controllers/booking.controller';
import { authenticateToken, authorize, checkPermission } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { body } from 'express-validator';
import {
    createBookingValidator,
    updateBookingStatusValidator,
    assignPartnerValidator,
    cancelBookingValidator,
    rateBookingValidator,
    rejectBookingValidator,
} from '../validators/booking.validator';

const router = Router();
const bookingController = new BookingController();

/**
 * @swagger
 * tags:
 *   name: Bookings
 *   description: Lifecycle management for service orders
 */

// Public signed-token PDF download (also accepts Bearer JWT directly)
router.get('/:id/invoice/pdf', bookingController.downloadInvoicePDF);

// All remaining routes require authentication
router.use(authenticateToken);

/**
 * @swagger
 * /bookings:
 *   get:
 *     summary: Retrieve all bookings for the authenticated user/partner
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of bookings retrieved
 */
router.get('/', (req: any, res, next) => {
    // Customers and Partners can see their own bookings. Admins/SuperAdmins are permitted by default.
    if (['CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER', 'ADMIN', 'SUPER_ADMIN', 'SUPER-ADMIN'].includes(req.user?.role)) {
        return next();
    }
    return checkPermission('BOOKING_VIEW')(req, res, next);
}, bookingController.getAll);

/**
 * @swagger
 * /bookings:
 *   post:
 *     summary: Create a new booking request
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - items
 *               - serviceAddress
 *               - serviceLatitude
 *               - serviceLongitude
 *             properties:
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     serviceId: { type: string }
 *                     quantity: { type: number }
 *               scheduledDate: { type: string, format: date-time }
 *               serviceAddress: { type: string }
 *               serviceLatitude: { type: number }
 *               serviceLongitude: { type: number }
 *     responses:
 *       201:
 *         description: Booking created successfully
 */
router.post(
    '/',
    authorize('CUSTOMER'),
    validate(createBookingValidator),
    bookingController.create
);

/**
 * @swagger
 * /bookings/{id}:
 *   get:
 *     summary: Get details of a specific booking
 *     tags: [Bookings]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Booking details retrieved
 */
router.get('/:id', (req: any, res, next) => {
    if (['CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER', 'ADMIN', 'SUPER_ADMIN'].includes(req.user?.role)) {
        return next();
    }
    return checkPermission('BOOKING_VIEW')(req, res, next);
}, bookingController.getById);

/**
 * @swagger
 * /bookings/{id}/status:
 *   patch:
 *     summary: Update the status of a booking manually
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Status updated
 */
router.patch(
    '/:id/status',
    (req: any, res, next) => {
        if (req.user?.role === 'SERVICE_PARTNER') return next();
        return checkPermission('BOOKING_MANAGE')(req, res, next);
    },
    validate(updateBookingStatusValidator),
    bookingController.updateStatus
);

/**
 * @swagger
 * /bookings/{id}/assign:
 *   post:
 *     summary: Assign a specific partner to a booking
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Partner assigned
 */
router.post(
    '/:id/assign',
    (req: any, res, next) => {
        if (req.user?.role === 'BUSINESS_PARTNER') return next();
        return checkPermission('BOOKING_MANAGE')(req, res, next);
    },
    validate(assignPartnerValidator),
    bookingController.assignPartner
);

router.get(
    '/:id/dispatch-candidates',
    (req: any, res, next) => {
        if (req.user?.role === 'BUSINESS_PARTNER') return next();
        return checkPermission('BOOKING_MANAGE')(req, res, next);
    },
    bookingController.getDispatchCandidates
);

router.post(
    '/:id/wake-up-partner',
    (req: any, res, next) => {
        if (req.user?.role === 'BUSINESS_PARTNER') return next();
        return checkPermission('BOOKING_MANAGE')(req, res, next);
    },
    bookingController.sendWakeUpAlert
);

router.post(
    '/:id/assign-override',
    (req: any, res, next) => {
        if (req.user?.role === 'BUSINESS_PARTNER') return next();
        return checkPermission('BOOKING_MANAGE')(req, res, next);
    },
    bookingController.forceOnlineAndAssign
);

/**
 * @swagger
 * /bookings/{id}/accept:
 *   post:
 *     summary: Accept a booking invite
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Booking accepted
 */
router.post(
    '/:id/accept',
    authorize('SERVICE_PARTNER'),
    bookingController.acceptBooking
);

router.post(
    '/:id/retry-search',
    authorize('CUSTOMER'),
    bookingController.retrySearch
);

/**
 * @swagger
 * /bookings/{id}/reject:
 *   post:
 *     summary: Reject a booking invite
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Booking rejected
 */
router.post(
    '/:id/reject',
    authorize('SERVICE_PARTNER'),
    validate(rejectBookingValidator),
    bookingController.rejectBooking
);

/**
 * @swagger
 * /bookings/{id}/arrive:
 *   post:
 *     summary: Mark partner as arrived at destination
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Arrival recorded
 */
router.post(
    '/:id/arrive',
    authorize('SERVICE_PARTNER'),
    bookingController.arriveAtLocation
);

/**
 * @swagger
 * /bookings/{id}/start:
 *   post:
 *     summary: Initiate service work (starts timer)
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Service started
 */
router.post(
    '/:id/start',
    authorize('SERVICE_PARTNER'),
    bookingController.startBooking
);

/**
 * @swagger
 * /bookings/{id}/complete:
 *   post:
 *     summary: Request service completion and payment release
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Completion request sent
 */
router.post(
    '/:id/complete',
    authorize('SERVICE_PARTNER'),
    bookingController.completeBooking
);

/**
 * @swagger
 * /bookings/{id}/cancel:
 *   post:
 *     summary: Cancel a booking with reason
 *     tags: [Bookings]
 *   patch:
 *     summary: Cancel a booking with reason (supports both POST and PATCH)
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Booking cancelled
 */
router.route('/:id/cancel')
    .post(
        authorize('CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER', 'ADMIN', 'SUPER_ADMIN'),
        validate(cancelBookingValidator),
        bookingController.cancel
    )
    .patch(
        authorize('CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER', 'ADMIN', 'SUPER_ADMIN'),
        validate(cancelBookingValidator),
        bookingController.cancel
    );


/**
 * @swagger
 * /bookings/{id}/rate:
 *   post:
 *     summary: "[Deprecated] Use POST /bookings/{id}/reviews instead"
 *     description: Legacy endpoint kept for backward compatibility. Prefer /reviews.
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Rating recorded
 */
router.post(
    '/:id/rate',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    validate(rateBookingValidator),
    bookingController.rate
);


/**
 * @swagger
 * /bookings/{id}/before-photos:
 *   post:
 *     summary: Upload evidence photos before starting work
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Photos uploaded successfully
 */
router.post(
    '/:id/before-photos',
    authorize('SERVICE_PARTNER'),
    bookingController.uploadBeforePhotos
);

/**
 * @swagger
 * /bookings/{id}/after-photos:
 *   post:
 *     summary: Upload evidence photos of completed work
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Photos uploaded successfully
 */
router.post(
    '/:id/after-photos',
    authorize('SERVICE_PARTNER'),
    bookingController.uploadAfterPhotos
);

router.post(
    '/:id/voice-messages',
    bookingController.sendVoiceMessage
);

router.get(
    '/:id/voice-messages',
    bookingController.getVoiceMessages
);

/**
 * @swagger
 * /bookings/{id}/generate-start-otp:
 *   post:
 *     summary: Generate Start OTP for the partner
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: OTP generated
 */
router.post(
    '/:id/generate-start-otp',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    bookingController.generateStartOTP
);

/**
 * @swagger
 * /bookings/{id}/generate-otp:
 *   post:
 *     summary: Generate Completion OTP for the partner
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: OTP generated
 */
router.post(
    '/:id/generate-otp',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    bookingController.generateCompletionOTP
);

/**
 * @swagger
 * /bookings/{id}/verify-otp:
 *   post:
 *     summary: Verify Completion OTP (Partner Action)
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: OTP verified and payment processed
 */
router.post(
    '/:id/verify-otp',
    authorize('SERVICE_PARTNER'),
    bookingController.verifyCompletionOTP
);

router.get(
    '/:id/pause-preview',
    authorize('SERVICE_PARTNER'),
    bookingController.getPausePreview
);

/**
 * @swagger
 * /bookings/{id}/pause-request:
 *   post:
 *     summary: Request Pause OTP for multi-day job progression (Partner Action)
 *     tags: [Bookings]
 */
router.post(
    '/:id/pause-request',
    authorize('SERVICE_PARTNER'),
    bookingController.generatePauseOTP
);

router.post(
    '/:id/pause-cancel',
    authorize('SERVICE_PARTNER'),
    bookingController.cancelPauseRequest
);

/**
 * @swagger
 * /bookings/{id}/pause-confirm:
 *   post:
 *     summary: Verify Pause OTP and put job on hold with photos (Partner Action)
 *     tags: [Bookings]
 */
router.post(
    '/:id/pause-confirm',
    authorize('SERVICE_PARTNER'),
    bookingController.verifyPauseJob
);

router.post(
    '/:id/hold-action',
    authorize('SERVICE_PARTNER'),
    validate([
        body('action')
            .notEmpty()
            .isIn(['NEXT_JOB', 'WAIT_RESUME', 'OFFLINE'])
            .withMessage('Action must be NEXT_JOB, WAIT_RESUME, or OFFLINE'),
    ]),
    bookingController.setPostHoldAction
);

/**
 * @swagger
 * /bookings/{id}/resume-request:
 *   post:
 *     summary: Request Resume OTP for continuing multi-day job (Partner Action)
 *     tags: [Bookings]
 */
router.post(
    '/:id/resume-request',
    authorize('SERVICE_PARTNER'),
    bookingController.generateResumeOTP
);

/**
 * @swagger
 * /bookings/{id}/resume-confirm:
 *   post:
 *     summary: Verify Resume OTP and continue job with check-in photos (Partner Action)
 *     tags: [Bookings]
 */
router.post(
    '/:id/resume-confirm',
    authorize('SERVICE_PARTNER'),
    bookingController.verifyResumeJob
);

/**
 * @swagger
 * /bookings/partner/update-location:
 *   post:
 *     summary: Update real-time GPS coordinates of the partner
 *     tags: [Bookings]
 *     responses:
 *       200:
 *         description: Location updated
 */
router.post(
    '/partner/update-location',
    authorize('SERVICE_PARTNER'),
    bookingController.updatePartnerLocation
);

/**
 * @swagger
 * /bookings/{id}/add-materials:
 *   patch:
 *     summary: Add material cost with bill proof image URL (Partner Action)
 *     tags: [Bookings]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - amount
 *             properties:
 *               amount:
 *                 type: number
 *                 description: Material cost to add (commission-free)
 *               billImageUrl:
 *                 type: string
 *                 description: Cloudinary URL of the uploaded bill photo
 *     responses:
 *       200:
 *         description: Material cost recorded. Commission is NOT applied on this amount.
 */
router.patch(
    '/:id/add-materials',
    authorize('SERVICE_PARTNER'),
    bookingController.addMaterialCost
);

router.post(
    '/:id/extend-hours',
    authorize('SERVICE_PARTNER', 'CUSTOMER'),
    validate([
        body('hours').isIn([1, 3, 5, 8]).withMessage('Extra hours must be one of 1, 3, 5, or 8'),
    ]),
    bookingController.extendHours
);

router.get(
    '/:id/invoice',
    authorize('CUSTOMER', 'SERVICE_PARTNER', 'ADMIN', 'SUPER_ADMIN'),
    bookingController.getInvoice
);

router.get(
    '/:id/invoice/pdf-link',
    authorize('CUSTOMER', 'SERVICE_PARTNER', 'ADMIN', 'SUPER_ADMIN'),
    bookingController.getInvoicePdfLink
);

router.post(
    '/:id/invoice/email',
    authorize('CUSTOMER', 'SERVICE_PARTNER', 'ADMIN', 'SUPER_ADMIN'),
    bookingController.emailInvoicePDF
);

router.patch(
    '/:id/final-payment-method',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    bookingController.setFinalPaymentMethod
);

// Move Controller import inside the file or use an existing one if available
import { ReviewController } from '../controllers/review.controller';
const reviewControllerInstance = new ReviewController();

/**
 * @swagger
 * /bookings/reviews/my-reviews:
 *   get:
 *     summary: Get reviews written about the authenticated user
 *     tags: [Bookings, Reviews]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of reviews retrieved
 */
router.get(
    '/reviews/my-reviews',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    reviewControllerInstance.getMyReviews
);

/**
 * @swagger
 * /bookings/{id}/reviews:
 *   post:
 *     summary: Submit a review for a booking
 *     tags: [Bookings, Reviews]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: Review submitted
 */
router.post(
    '/:id/reviews',
    authorize('CUSTOMER', 'SERVICE_PARTNER'),
    reviewControllerInstance.submitReview
);

export default router;

