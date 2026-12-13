import request from 'supertest';
import app from '../../src/app';
import prisma from '../../src/config/database';
import { BookingService } from '../../src/services/booking.service';
import { BookingController } from '../../src/controllers/booking.controller';
import { LocationTrackingController } from '../../src/controllers/location-tracking.controller';
import { LocationTrackingService } from '../../src/services/location-tracking.service';
import { verifyBookingCommunicationAccess } from '../../src/services/communication-auth.service';
import { WalletService } from '../../src/services/wallet.service';
import { PartnerService } from '../../src/services/partner.service';
import { PayoutService } from '../../src/services/payout.service';
import * as socketServer from '../../src/socket/socket.server';
import { generateAccessToken } from '../../src/utils/jwt.helper';

describe('Booking Extensions, 10-Photo Cap, Tracking 30m, Call Auth & Wallet Fixes', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    describe('1. Photo Upload Limit (10 max) & Pause/Resume Photos Key Fix', () => {
        it('rejects more than 10 photos on uploadBeforePhotos and accepts 10', async () => {
            const controller = new BookingController();
            jest
                .spyOn(prisma.servicePartner, 'findUnique')
                .mockResolvedValue({ id: 'sp-1', user_id: 'u-sp-1' } as any);
            const uploadSpy = jest
                .spyOn((controller as any).bookingService, 'uploadBeforeServicePhotos')
                .mockResolvedValue({ count: 10 });

            const tooManyRes: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            await controller.uploadBeforePhotos(
                {
                    params: { id: 'bk-1' },
                    user: { userId: 'u-sp-1', role: 'SERVICE_PARTNER' },
                    body: { imageUrls: Array.from({ length: 11 }, (_, i) => `https://cdn/${i}.jpg`) },
                } as any,
                tooManyRes,
                jest.fn()
            );
            expect(tooManyRes.status).toHaveBeenCalledWith(400);
            expect(uploadSpy).not.toHaveBeenCalled();

            const validRes: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            await controller.uploadBeforePhotos(
                {
                    params: { id: 'bk-1' },
                    user: { userId: 'u-sp-1', role: 'SERVICE_PARTNER' },
                    body: { imageUrls: Array.from({ length: 10 }, (_, i) => `https://cdn/${i}.jpg`) },
                } as any,
                validRes,
                jest.fn()
            );
            expect(uploadSpy).toHaveBeenCalledWith(
                'bk-1',
                'sp-1',
                expect.arrayContaining(['https://cdn/0.jpg', 'https://cdn/9.jpg'])
            );
            expect(validRes.json).toHaveBeenCalled();
        });

        it('accepts pause_photos and resume_photos fallback keys in pause/resume verification', async () => {
            const controller = new BookingController();
            jest
                .spyOn(prisma.servicePartner, 'findUnique')
                .mockResolvedValue({ id: 'sp-1', user_id: 'u-sp-1' } as any);
            const pauseSpy = jest
                .spyOn((controller as any).bookingService, 'verifyPauseJob')
                .mockResolvedValue({ ok: true });
            const resumeSpy = jest
                .spyOn((controller as any).bookingService, 'verifyResumeJob')
                .mockResolvedValue({ ok: true });

            await controller.verifyPauseJob(
                {
                    params: { id: 'bk-1' },
                    user: { userId: 'u-sp-1', role: 'SERVICE_PARTNER' },
                    body: { otp: '1234', pause_photos: ['https://cdn/p1.jpg'], reason: 'Paint drying' },
                } as any,
                { json: jest.fn(), status: jest.fn().mockReturnThis() } as any,
                jest.fn()
            );
            expect(pauseSpy).toHaveBeenCalledWith('bk-1', 'sp-1', '1234', ['https://cdn/p1.jpg'], 'Paint drying');

            await controller.verifyResumeJob(
                {
                    params: { id: 'bk-1' },
                    user: { userId: 'u-sp-1', role: 'SERVICE_PARTNER' },
                    body: { otp: '5678', resume_photos: ['https://cdn/r1.jpg'] },
                } as any,
                { json: jest.fn(), status: jest.fn().mockReturnThis() } as any,
                jest.fn()
            );
            expect(resumeSpy).toHaveBeenCalledWith('bk-1', 'sp-1', '5678', ['https://cdn/r1.jpg']);
        });
    });

    describe('2. Extend Hours (+1/+3/+5/+8) & Combined Invoice', () => {
        it('extends IN_PROGRESS booking by 3 hours, resets COMPLETED payment to PARTIAL, and broadcasts', async () => {
            const service = new BookingService();
            const emitMock = jest.fn();
            const fakeIo: any = {
                of: jest.fn(() => ({
                    to: jest.fn(() => ({ emit: emitMock })),
                    emit: emitMock,
                })),
            };
            jest.spyOn(socketServer, 'getIO').mockReturnValue(fakeIo);

            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-ext',
                booking_number: 'BKEXT1',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'IN_PROGRESS',
                payment_status: 'COMPLETED',
                total_amount: 500,
                remaining_amount: 0,
                estimated_duration: 60,
                extra_hours: 0,
                extra_hours_amount: 0,
                hourly_rate: 400,
                partner: { id: 'sp-1', user_id: 'u-sp-1', user: { full_name: 'Raj' } },
                assigned_partners: [],
                items: [{ quantity: 1, service: { base_price: 400, duration: 60 }, package: null }],
                customer: { id: 'cust-1', full_name: 'Anita' },
            } as any);

            const updateBookingMock = jest.fn().mockResolvedValue({
                id: 'bk-ext',
                status: 'IN_PROGRESS',
                payment_status: 'PARTIAL',
                total_amount: 1700,
                remaining_amount: 1200,
                estimated_duration: 240,
                extra_hours: 3,
                extra_hours_amount: 1200,
                customer_id: 'cust-1',
                partner: { id: 'sp-1', user_id: 'u-sp-1', user: { full_name: 'Raj' } },
            });
            const createActivityMock = jest.fn().mockResolvedValue({});
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    booking: { update: updateBookingMock },
                    bookingActivityLog: { create: createActivityMock },
                })
            );
            jest
                .spyOn((service as any).notificationService, 'createNotification')
                .mockResolvedValue({} as any);

            const result = await service.extendBookingHours('bk-ext', 'u-sp-1', 'SERVICE_PARTNER', 3);

            expect(result.addedHours).toBe(3);
            expect(result.extraCharge).toBe(1200);
            expect(result.totalAmount).toBe(1700);
            expect(result.remainingAmount).toBe(1200);
            expect(result.paymentStatus).toBe('PARTIAL');
            expect(updateBookingMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        extra_hours: 3,
                        extra_hours_amount: 1200,
                        estimated_duration: 240,
                        total_amount: 1700,
                        remaining_amount: 1200,
                        payment_status: 'PARTIAL',
                    }),
                })
            );
            expect(emitMock).toHaveBeenCalledWith(
                'booking:hours_extended',
                expect.objectContaining({ bookingId: 'bk-ext', addedHours: 3, extraCharge: 1200 })
            );
        });

        it('rejects non-preset hours (e.g. 2) on extendBookingHours', async () => {
            const service = new BookingService();
            await expect(
                service.extendBookingHours('bk-1', 'u-sp-1', 'SERVICE_PARTNER', 2)
            ).rejects.toThrow('Extra hours must be one of 1, 3, 5, or 8');
        });
    });

    describe('3. 30-Min Promise Metadata, Live Location Broadcast & Multi-Partner Comms Auth', () => {
        it('returns partner user_id and 30-min arrivalDeadline in getCustomerBookingTracking', async () => {
            const acceptedAt = new Date('2026-12-13T10:00:00.000Z');
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-track',
                customer_id: 'cust-1',
                partner_id: 'sp-1',
                status: 'PARTNER_ACCEPTED',
                partner_accepted_at: acceptedAt,
                partner_assigned_at: acceptedAt,
                estimated_duration: 60,
                extra_hours: 0,
                extra_hours_amount: 0,
                partner: {
                    id: 'sp-1',
                    user_id: 'u-sp-1',
                    rating: 4.9,
                    profile_image: 'https://cdn/avatar.jpg',
                    availability_status: 'AVAILABLE',
                    current_latitude: 13.08,
                    current_longitude: 80.27,
                    last_location_update: new Date(),
                    user: { id: 'u-sp-1', full_name: 'Suresh', phone_number: '9999999999', profile: null },
                },
            } as any);

            const controller = new LocationTrackingController();
            const res: any = { json: jest.fn() };
            await controller.getCustomerBookingTracking(
                { params: { bookingId: 'bk-track' }, user: { userId: 'cust-1' } } as any,
                res,
                jest.fn()
            );

            const payload = res.json.mock.calls[0][0].data;
            expect(payload.partner.user_id).toBe('u-sp-1');
            expect(payload.arrivalPromiseMinutes).toBe(30);
            expect(payload.arrivalDeadline).toBe('2026-12-13T10:30:00.000Z');
        });

        it('broadcasts partner:location_update to active customer bookings even when bookingId is omitted', async () => {
            const emitMock = jest.fn();
            const fakeIo: any = {
                of: jest.fn(() => ({
                    to: jest.fn(() => ({ emit: emitMock })),
                })),
            };
            jest.spyOn(socketServer, 'getIO').mockReturnValue(fakeIo);
            jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({} as any);
            jest.spyOn(prisma.partnerLocationHistory, 'create').mockResolvedValue({ recorded_at: new Date() } as any);
            jest.spyOn(prisma.booking, 'findMany').mockResolvedValue([
                {
                    id: 'bk-live',
                    customer_id: 'cust-1',
                    status: 'PARTNER_ACCEPTED',
                    service_latitude: 13.0827,
                    service_longitude: 80.2707,
                } as any,
            ]);

            await new LocationTrackingService().recordPartnerLocation('sp-1', 13.0828, 80.2708, 10);

            expect(emitMock).toHaveBeenCalledWith(
                'partner:location_update',
                expect.objectContaining({ bookingId: 'bk-live', partnerId: 'sp-1' })
            );
        });

        it('authorizes secondary BookingPartner members in verifyBookingCommunicationAccess', async () => {
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: 'bk-multi',
                customer_id: 'cust-1',
                partner_id: 'sp-lead',
                status: 'SEARCHING_PARTNER',
                payment_status: 'PARTIAL',
                advance_amount: 200,
                partner: { id: 'sp-lead', user_id: 'u-lead' },
                assigned_partners: [
                    { partner_id: 'sp-2', status: 'ACCEPTED', partner: { id: 'sp-2', user_id: 'u-sp-2' } },
                ],
            } as any);

            const ctx = await verifyBookingCommunicationAccess({
                bookingId: 'bk-multi',
                actorUserId: 'u-sp-2',
                actorRole: 'SERVICE_PARTNER',
                requireActiveBooking: true,
            });
            expect(ctx.isPartner).toBe(true);
            expect(ctx.peerUserId).toBe('cust-1');
        });
    });

    describe('4. Wallet Payment Validation, Promo Cap & Partner Payout Integrity', () => {
        it('accepts type FINAL and sub-rupee amount on POST /api/v1/payments without 400 validation failure', async () => {
            const token = generateAccessToken({ userId: 'cust-1', email: 'c@test.com', role: 'CUSTOMER' });
            jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({ id: 'cust-1', role: 'CUSTOMER', is_active: true } as any);
            jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
                id: '11111111-1111-4111-8111-111111111111',
                customer_id: 'cust-1',
                status: 'CANCELLED',
            } as any);

            const res = await request(app)
                .post('/api/v1/payments')
                .set('Authorization', `Bearer ${token}`)
                .send({
                    bookingId: '11111111-1111-4111-8111-111111111111',
                    amount: 0.5,
                    method: 'WALLET',
                    type: 'FINAL',
                });

            // Reaches service logic ("Cannot pay for a cancelled or expired booking") rather than failing Express validation
            expect(res.status).toBe(400);
            expect(res.body?.error?.message).toContain('cancelled or expired');
        });

        it('prevents double 20% promo deduction when booking already used wallet_promo_discount', async () => {
            const updateWallet = jest.fn().mockResolvedValue({ balance: 800, promo_balance: 100, withdrawable_balance: 700 });
            const createTx = jest.fn().mockResolvedValue({ id: 'tx-1' });
            jest.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
                fn({
                    wallet: {
                        findUnique: jest.fn().mockResolvedValue({
                            balance: 1000,
                            promo_balance: 100,
                            withdrawable_balance: 900,
                            locked_balance: 0,
                            on_hold_balance: 0,
                        }),
                        update: updateWallet,
                    },
                    booking: {
                        findUnique: jest.fn().mockResolvedValue({ wallet_promo_discount: 50 }),
                    },
                    transaction: { create: createTx },
                })
            );

            const walletService = new WalletService();
            jest.spyOn(walletService, 'getPromoUsageConfig').mockResolvedValue({ maxPromoPercent: 20, kycRequired: false });

            await walletService.processBookingPayment('cust-1', 'bk-promo', 200);

            expect(createTx).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        metadata: expect.objectContaining({
                            promo_used: 0,
                            withdrawable_used: 200,
                        }),
                    }),
                })
            );
        });

        it('locks funds on requestInstantPayout and unlocks safely on REJECTED without double decrement', async () => {
            const partnerWalletUpdate = jest.fn().mockResolvedValue({ balance: 1000, locked_balance: 600 });
            jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn: any) =>
                fn({
                    wallet: {
                        findUnique: jest.fn().mockResolvedValue({ balance: 1000, locked_balance: 0, on_hold_balance: 0 }),
                        update: partnerWalletUpdate,
                    },
                    transaction: { create: jest.fn().mockResolvedValue({ id: 'tx-lock-1' }) },
                    withdrawalRequest: { create: jest.fn().mockResolvedValue({ id: 'wr-1', amount: 600 }) },
                })
            );
            jest.spyOn(prisma.servicePartner, 'findUnique').mockResolvedValue({
                id: 'sp-1',
                user_id: 'u-sp-1',
                upi_id: 'partner@upi',
                payout_methods: [{ id: 'pm-1', type: 'UPI', upi_id: 'partner@upi', is_default: true }],
            } as any);

            const partnerService = new PartnerService();
            const reqRes = await partnerService.requestInstantPayout('u-sp-1', 600);
            expect(reqRes.new_balance).toBe(1000); // Locked, not prematurely deducted
            expect(partnerWalletUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({ locked_balance: { increment: 600 } }),
                })
            );

            const rejectWalletUpdate = jest.fn().mockResolvedValue({ balance: 1000, locked_balance: 0 });
            const rejectTxUpdate = jest.fn().mockResolvedValue({});
            jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn: any) =>
                fn({
                    withdrawalRequest: { update: jest.fn().mockResolvedValue({ id: 'wr-1', status: 'REJECTED' }) },
                    wallet: {
                        findUnique: jest.fn().mockResolvedValue({ balance: 1000, locked_balance: 600, pending_payout: 600 }),
                        update: rejectWalletUpdate,
                    },
                    transaction: { update: rejectTxUpdate, create: jest.fn() },
                })
            );
            jest.spyOn(prisma.withdrawalRequest, 'findUnique').mockResolvedValue({
                id: 'wr-1',
                user_id: 'u-sp-1',
                amount: 600,
                status: 'PENDING',
                transaction_id: 'tx-lock-1',
            } as any);

            await new PayoutService().processWithdrawal('wr-1', 'admin-1', 'REJECTED', 'Invalid IFSC');
            expect(rejectWalletUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({ locked_balance: { decrement: 600 } }),
                })
            );
            expect(rejectTxUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: { id: 'tx-lock-1' },
                    data: expect.objectContaining({ status: 'CANCELLED', category: 'REVERSAL' }),
                })
            );
        });
    });
});
