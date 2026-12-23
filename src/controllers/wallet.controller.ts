import { Request, Response, NextFunction } from 'express';
import { WalletService } from '../services/wallet.service';
import { successResponse } from '../utils/response';

export class WalletController {
    private walletService: WalletService;

    constructor() {
        this.walletService = new WalletService();
    }

    getBalance = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const balance = await this.walletService.getWalletBalance(req.user!.userId);
            res.json(successResponse(balance, 'Wallet balance retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    addMoney = async (req: Request, res: Response, next: NextFunction) => {
        try {
            await this.walletService.addMoney(req.user!.userId, req.body);
            res.status(400).json({
                success: false,
                error: { code: 'BAD_REQUEST', message: 'Use Cashfree checkout via /wallet/topup/initiate to add money' },
            });
        } catch (error) {
            next(error);
        }
    };

    initiateTopup = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.initiateCashfreeTopup(req.user!.userId, req.body.amount);
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    verifyTopup = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.verifyCashfreeTopup(req.user!.userId, req.body.orderId);
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    getKycStatus = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.getCustomerKycStatus(req.user!.userId);
            res.json(successResponse(result, 'Wallet KYC status retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    verifyPan = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.verifyCustomerPan(req.user!.userId, req.body.pan, req.body.name);
            res.json(successResponse(result, 'PAN verified successfully'));
        } catch (error) {
            next(error);
        }
    };

    generateAadhaarOtp = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.generateCustomerAadhaarOtp(req.user!.userId, req.body.aadhaarNumber || req.body.aadhaar_number);
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    verifyAadhaarOtp = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.verifyCustomerAadhaarOtp(req.user!.userId, req.body.refId || req.body.ref_id, req.body.otp);
            res.json(successResponse(result, 'Aadhaar OTP verified successfully'));
        } catch (error) {
            next(error);
        }
    };

    withdraw = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.withdraw(req.user!.userId, req.body);
            res.json(successResponse(result, result.message));
        } catch (error) {
            next(error);
        }
    };

    getTransactions = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await this.walletService.getTransactions(
                req.user!.userId,
                req.query
            );
            res.json(
                successResponse(
                    result.transactions,
                    'Transactions retrieved successfully',
                    result.pagination
                )
            );
        } catch (error) {
            next(error);
        }
    };

    getTransactionById = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const transaction = await this.walletService.getTransactionById(
                req.user!.userId,
                req.params.id
            );
            res.json(successResponse(transaction, 'Transaction details retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };

    getStats = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const data = await this.walletService.getWalletBalance(req.user!.userId);
            res.json(successResponse({
                total_earned: data.totalEarned,
                payouts: data.pendingPayout,
                balance: data.balance
            }, 'Wallet stats retrieved successfully'));
        } catch (error) {
            next(error);
        }
    };
}
