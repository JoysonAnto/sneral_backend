import { Request, Response, NextFunction } from 'express';
import { PaymentService } from '../services/payment.service';
import { successResponse } from '../utils/response';
import { Sentry } from '../config/sentry';
import { scrubString } from '../utils/complianceScrubber';

export class PaymentController {
    private paymentService: PaymentService;

    constructor() {
        this.paymentService = new PaymentService();
    }

    createPayment = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.paymentService.createPayment(req.user!.userId, req.body);
            res.status(201).json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    verifyPayment = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { paymentId, razorpayOrderId, razorpayPaymentId, signature } = req.body;
            const result = await this.paymentService.verifyPayment(
                paymentId,
                razorpayOrderId,
                razorpayPaymentId,
                signature,
                req.user!.userId
            );
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    verifyCashfreePayment = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { orderId } = req.body;
            const result = await this.paymentService.verifyCashfreePayment(
                orderId,
                req.user!.userId
            );
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    processRefund = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { bookingId, amount, reason } = req.body;
            const result = await this.paymentService.processRefund(
                bookingId,
                amount,
                reason,
                req.user!.userId
            );
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    getPaymentHistory = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.paymentService.getPaymentHistory(
                req.user!.userId,
                req.query
            );
            res.json(
                successResponse(
                    result.payments,
                    'Payment history retrieved successfully',
                    result.pagination
                )
            );
        } catch (error) {
            next(error);
        }
    };

    handleRazorpayWebhook = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const signature = req.headers['x-razorpay-signature'] as string;
            const result = await this.paymentService.handleRazorpayWebhook(req.body, signature);
            res.json(result);
        } catch (error) {
            next(error);
        }
    };

    handleCashfreeWebhook = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const signature = req.headers['x-webhook-signature'] as string | undefined;
            const timestamp = req.headers['x-webhook-timestamp'] as string | undefined;
            const rawBody = (req as any).rawBody || JSON.stringify(req.body || {});
            const result = await this.paymentService.handleCashfreeWebhook(
                rawBody,
                signature,
                timestamp,
                req.body
            );
            res.json(successResponse(result, 'Cashfree webhook processed'));
        } catch (error) {
            next(error);
        }
    };

    /**
     * Public HTTPS landing endpoint for Cashfree `order_meta.return_url`.
     * Always responds HTTP 200 HTML inside native WebViews to prevent 404/stuck screens.
     */
    handleCashfreeReturn = async (req: Request, res: Response) => {
        const rawOrderId = typeof req.query.order_id === 'string' ? req.query.order_id.trim() : '';
        const safeOrderId = rawOrderId.replace(/[^A-Za-z0-9_-]/g, '');

        let status = 'PENDING';
        let title = 'Checking Payment Status';
        let subtitle = 'Returning to the SNEARAL app to finalize your transaction.';

        try {
            if (safeOrderId) {
                const result = await this.paymentService.reconcileCashfreeOrder(safeOrderId);
                status = result.status;
                if (status === 'PAID') {
                    title = 'Payment Confirmed';
                    subtitle = 'Your payment was received. Returning you to SNEARAL...';
                } else if (status === 'FAILED' || status === 'CANCELLED' || status === 'EXPIRED') {
                    title = 'Payment Not Completed';
                    subtitle = 'Tap below or press Back to return to SNEARAL and retry.';
                } else if (status === 'NOT_FOUND') {
                    title = 'Verification Complete';
                    subtitle = 'Return to the SNEARAL app to check your booking status.';
                }
            }
        } catch (error: any) {
            if (process.env.SENTRY_DSN) {
                Sentry.withScope((scope) => {
                    scope.setLevel('warning');
                    scope.setTag('module', 'cashfree_return');
                    scope.setExtra('orderId', safeOrderId || 'none');
                    scope.setExtra('errorMessage', scrubString(error?.message || 'Cashfree return error'));
                    Sentry.captureException(error);
                });
            }
        }

        const deepLinkUrl = safeOrderId
            ? `client://payment-return?order_id=${encodeURIComponent(safeOrderId)}&status=${encodeURIComponent(status)}`
            : 'client://';
        const badgeColor = status === 'PAID' ? '#16A34A' : status === 'FAILED' || status === 'CANCELLED' ? '#DC2626' : '#6D28D9';

        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SNEARAL - ${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #F8FAFC; color: #0F172A; margin: 0; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 24px; box-sizing: border-box; }
    .card { background: #FFFFFF; border-radius: 16px; padding: 32px 24px; max-width: 400px; width: 100%; text-align: center; box-shadow: 0 10px 25px rgba(15, 23, 42, 0.08); }
    .badge { display: inline-block; padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 700; color: #FFF; background: ${badgeColor}; margin-bottom: 16px; letter-spacing: 0.4px; }
    h1 { font-size: 20px; margin: 0 0 8px; color: #1E1B4B; }
    p { font-size: 14px; color: #475569; margin: 0 0 24px; line-height: 1.5; }
    .btn { display: inline-block; background: #310D59; color: #FFFFFF; text-decoration: none; font-weight: 600; font-size: 15px; padding: 14px 24px; border-radius: 10px; }
    .meta { margin-top: 16px; font-size: 12px; color: #94A3B8; word-break: break-all; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${status}</div>
    <h1>${title}</h1>
    <p>${subtitle}</p>
    <a class="btn" href="${deepLinkUrl}">Return to SNEARAL</a>
    ${safeOrderId ? `<div class="meta">Order Ref: ${safeOrderId}</div>` : ''}
  </div>
  <script>
    setTimeout(function() {
      try { window.location.href = "${deepLinkUrl}"; } catch (e) {}
    }, 600);
  </script>
</body>
</html>`);
    };
}
