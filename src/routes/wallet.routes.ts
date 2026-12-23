import { Router } from 'express';
import { WalletController } from '../controllers/wallet.controller';
import { authenticateToken, authorize } from '../middleware/auth.middleware';
import { body } from 'express-validator';
import { validate } from '../middleware/validate.middleware';

const router = Router();
const walletController = new WalletController();

// All routes require authentication
router.use(authenticateToken);

/**
 * @swagger
 * /wallet:
 *   get:
 *     summary: View current balance, total earnings, and withdrawal limits
 *     tags: [Wallet & Payouts]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wallet balance returned
 */
router.get('/', walletController.getBalance);
router.get('/balance', walletController.getBalance);

/**
 * @swagger
 * /wallet/stats:
 *   get:
 *     summary: Wallet summary (total earned, payouts, balance)
 *     tags: [Wallet & Payouts]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wallet stats returned
 */
router.get('/stats', walletController.getStats);

/**
 * @swagger
 * /wallet/add-money:
 *   post:
 *     summary: Top up wallet balance
 *     tags: [Wallet & Payouts]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Money added successfully
 */
router.post(
    '/add-money',
    validate([
        body('amount')
            .notEmpty()
            .isFloat({ min: 10 })
            .withMessage('Amount must be at least ₹10'),
        body('method')
            .optional()
            .isIn(['UPI', 'CARD', 'NET_BANKING', 'CASHFREE'])
            .withMessage('Invalid payment method'),
    ]),
    walletController.addMoney
);

router.post(
    '/topup/initiate',
    validate([
        body('amount')
            .notEmpty()
            .isFloat({ min: 10 })
            .withMessage('Amount must be at least ₹10'),
    ]),
    walletController.initiateTopup
);

router.post(
    '/topup/verify',
    validate([
        body('orderId')
            .notEmpty()
            .withMessage('Cashfree orderId is required'),
    ]),
    walletController.verifyTopup
);

// Customer RBI KYC endpoints for wallet top-up and withdrawal
router.get('/kyc/status', walletController.getKycStatus);

router.post(
    '/kyc/verify-pan',
    validate([
        body('pan')
            .notEmpty()
            .matches(/^[A-Za-z]{5}[0-9]{4}[A-Za-z]{1}$/)
            .withMessage('Valid 10-character PAN number is required'),
        body('name').optional().isString().trim(),
    ]),
    walletController.verifyPan
);

router.post(
    '/kyc/aadhaar/generate-otp',
    validate([
        body('aadhaarNumber')
            .if((_, { req }) => !req.body?.aadhaar_number)
            .notEmpty()
            .withMessage('Valid 12-digit Aadhaar number is required')
            .matches(/^\d{12}$/)
            .withMessage('Valid 12-digit Aadhaar number is required'),
        body('aadhaar_number')
            .optional()
            .matches(/^\d{12}$/)
            .withMessage('Valid 12-digit Aadhaar number is required'),
    ]),
    walletController.generateAadhaarOtp
);

router.post(
    '/kyc/aadhaar/verify-otp',
    validate([
        body('otp').notEmpty().withMessage('OTP is required'),
        body('refId')
            .if((_, { req }) => !req.body?.ref_id)
            .notEmpty()
            .withMessage('Aadhaar OTP refId is required'),
        body('ref_id').optional().isString().trim(),
    ]),
    walletController.verifyAadhaarOtp
);

/**
 * @swagger
 * /wallet/withdraw:
 *   post:
 *     summary: Withdraw added/earned balance from wallet to UPI or Bank
 *     tags: [Wallet & Payouts]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Withdrawal successful
 */
router.post(
    '/withdraw',
    authorize('CUSTOMER', 'SERVICE_PARTNER', 'BUSINESS_PARTNER'),
    validate([
        body('amount')
            .notEmpty()
            .isFloat({ min: 1 })
            .withMessage('Withdrawal amount must be at least ₹1'),
        body('bankAccountId')
            .optional()
            .isUUID()
            .withMessage('Invalid bank account ID'),
        body('payoutMethod')
            .optional()
            .isIn(['UPI', 'BANK'])
            .withMessage('Payout method must be UPI or BANK'),
        body('upiId').optional().isString().trim(),
        body('accountHolderName').optional().isString().trim(),
        body('accountNumber').optional().isString().trim(),
        body('ifscCode').optional().isString().trim(),
        body('bankName').optional().isString().trim(),
    ]),
    walletController.withdraw
);

/**
 * @swagger
 * /wallet/transactions:
 *   get:
 *     summary: Detailed ledger of all credits (jobs) and debits (commissions)
 *     tags: [Wallet & Payouts]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Transaction history
 */
router.get('/transactions', walletController.getTransactions);
router.get('/transactions/:id', walletController.getTransactionById);

export default router;
