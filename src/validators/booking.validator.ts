import { body, param } from 'express-validator';

export const createBookingValidator = [
    body('items')
        .optional()
        .isArray({ min: 1 })
        .withMessage('Items must be an array with at least one service item'),
    body('items.*.serviceId')
        .if(body('items').exists())
        .notEmpty()
        .withMessage('Service ID is required for each item')
        .isUUID()
        .withMessage('Invalid service ID'),
    body('items.*.quantity')
        .if(body('items').exists())
        .isInt({ min: 1 })
        .withMessage('Quantity must be at least 1'),
    body('serviceId')
        .if(body('items').not().exists())
        .notEmpty()
        .withMessage('Service ID is required if no items array is provided')
        .isUUID()
        .withMessage('Invalid service ID'),
    body('scheduledDate')
        .notEmpty()
        .withMessage('Scheduled date is required')
        .isISO8601()
        .withMessage('Invalid date format'),
    body('scheduledTime')
        .notEmpty()
        .withMessage('Scheduled time is required')
        .matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/)
        .withMessage('Invalid time format (use HH:mm)'),
    body('serviceAddress')
        .notEmpty()
        .withMessage('Service address is required')
        .trim(),
    body('serviceLatitude')
        .exists()
        .withMessage('Service latitude is required')
        .isFloat({ min: -90, max: 90 })
        .withMessage('Invalid latitude'),
    body('serviceLongitude')
        .exists()
        .withMessage('Service longitude is required')
        .isFloat({ min: -180, max: 180 })
        .withMessage('Invalid longitude'),
    body('paymentMethod')
        .optional()
        .isIn(['CARD', 'UPI', 'WALLET', 'NET_BANKING', 'CASHFREE', 'RAZORPAY', 'ONLINE'])
        .withMessage('Cash payment is not supported; use online payment or wallet via the Customer App'),
    body('specialInstructions')
        .optional()
        .trim()
        .isLength({ max: 500 })
        .withMessage('Special instructions too long (max 500 characters)'),
    body('isScheduled')
        .optional()
        .isBoolean()
        .withMessage('isScheduled must be a boolean'),
    body('bookingType')
        .optional()
        .isIn(['instant', 'scheduled'])
        .withMessage('Invalid booking type'),
    body('scheduledDateTime')
        .optional()
        .isISO8601()
        .withMessage('Invalid scheduled date time format'),
    body('couponCode')
        .optional()
        .isString()
        .trim(),
    body('couponId')
        .optional()
        .isUUID()
        .withMessage('Invalid coupon ID'),
];

export const updateBookingStatusValidator = [
    param('id')
        .isUUID()
        .withMessage('Invalid booking ID'),
    body('status')
        .notEmpty()
        .withMessage('Status is required')
        .isIn([
            'PENDING',
            'SEARCHING_PARTNER',
            'PARTNER_ASSIGNED',
            'PARTNER_ACCEPTED',
            'PARTNER_ARRIVED',
            'ARRIVED',
            'IN_PROGRESS',
            'PAUSED',
            'COMPLETED',
            'CANCELLED',
            'RATED',
        ])
        .withMessage('Invalid status'),
    body('notes')
        .optional()
        .trim(),
];

export const assignPartnerValidator = [
    param('id')
        .isUUID()
        .withMessage('Invalid booking ID'),
    body('partnerId')
        .notEmpty()
        .withMessage('Partner ID is required')
        .isUUID()
        .withMessage('Invalid partner ID'),
];

export const cancelBookingValidator = [
    param('id')
        .isUUID()
        .withMessage('Invalid booking ID'),
    body('reason')
        .notEmpty()
        .withMessage('Cancellation reason is required')
        .trim()
        .isLength({ min: 3, max: 500 })
        .withMessage('Reason must be between 3 and 500 characters'),
    body('isEmergency')
        .optional()
        .isBoolean()
        .withMessage('isEmergency must be a boolean'),
    body('proofImages')
        .optional()
        .isArray({ max: 10 })
        .withMessage('proofImages must be an array of up to 10 image URLs'),
    body('proofImages.*')
        .optional()
        .isString()
        .trim()
        .isLength({ min: 5, max: 2000 })
        .withMessage('Each proof image must be a valid URL'),
    body('latitude')
        .optional({ nullable: true })
        .isFloat({ min: -90, max: 90 })
        .withMessage('latitude must be valid'),
    body('longitude')
        .optional({ nullable: true })
        .isFloat({ min: -180, max: 180 })
        .withMessage('longitude must be valid'),
];

export const rateBookingValidator = [
    param('id')
        .isUUID()
        .withMessage('Invalid booking ID'),
    body('rating')
        .notEmpty()
        .withMessage('Rating is required')
        .isInt({ min: 1, max: 5 })
        .withMessage('Rating must be between 1 and 5'),
    body('review')
        .optional()
        .trim()
        .isLength({ max: 1000 })
        .withMessage('Review too long (max 1000 characters)'),
];

export const rejectBookingValidator = [
    param('id')
        .isUUID()
        .withMessage('Invalid booking ID'),
    body('reason')
        .optional()
        .trim()
        .isLength({ max: 500 })
        .withMessage('Reason too long (max 500 characters)'),
];
