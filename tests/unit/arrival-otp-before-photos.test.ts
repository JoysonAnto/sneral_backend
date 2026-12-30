import prisma from '../../src/config/database';
import { BookingService } from '../../src/services/booking.service';

describe('Arrival -> Start OTP -> Before Photos flow (Option A)', () => {
    let bookingService: BookingService;

    beforeEach(() => {
        jest.restoreAllMocks();
        bookingService = new BookingService();
        jest.spyOn(bookingService as any, 'broadcastBookingUpdate').mockImplementation(() => {});
        jest.spyOn(bookingService as any, 'sendBookingNotifications').mockResolvedValue(undefined);
        jest.spyOn((bookingService as any).notificationService, 'createNotification').mockResolvedValue({} as any);
    });

    it('auto-generates start_otp when partner marks arrival', async () => {
        const bookingId = 'bk-arrival-1';
        const partnerId = 'sp-1';
        const arrivedBooking = {
            id: bookingId,
            booking_number: 'SN2001',
            customer_id: 'cust-1',
            partner_id: partnerId,
            status: 'PARTNER_ARRIVED',
            service_latitude: 12.9716,
            service_longitude: 77.5946,
            customer: { id: 'cust-1', full_name: 'Vikram Singh', email: null },
            partner: { id: partnerId, user_id: 'u-sp-1', user: { full_name: 'Ramesh Kumar' } },
        };

        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            ...arrivedBooking,
            status: 'PARTNER_ACCEPTED',
        } as any);
        jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({} as any);
        jest.spyOn(bookingService, 'updateBookingStatus').mockResolvedValue(arrivedBooking as any);
        const otpSpy = jest.spyOn(bookingService, 'generateStartOTP').mockResolvedValue('4821');

        const result = await bookingService.arriveAtLocation(bookingId, partnerId, 12.9716, 77.5946);

        expect(otpSpy).toHaveBeenCalledWith(bookingId, false);
        expect((result as any).start_otp).toBe('4821');
        expect((result as any).startOtp).toBe('4821');
    });

    it('still succeeds arrival gracefully if auto-generating start_otp throws', async () => {
        const bookingId = 'bk-arrival-2';
        const partnerId = 'sp-1';
        const arrivedBooking = {
            id: bookingId,
            booking_number: 'SN2002',
            customer_id: 'cust-1',
            partner_id: partnerId,
            status: 'PARTNER_ARRIVED',
            service_latitude: 12.9716,
            service_longitude: 77.5946,
            customer: { id: 'cust-1', full_name: 'Vikram Singh', email: null },
            partner: { id: partnerId, user_id: 'u-sp-1', user: { full_name: 'Ramesh Kumar' } },
        };

        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            ...arrivedBooking,
            status: 'PARTNER_ACCEPTED',
        } as any);
        jest.spyOn(prisma.servicePartner, 'update').mockResolvedValue({} as any);
        jest.spyOn(bookingService, 'updateBookingStatus').mockResolvedValue(arrivedBooking as any);
        jest.spyOn(bookingService, 'generateStartOTP').mockRejectedValue(new Error('transient error'));

        const result = await bookingService.arriveAtLocation(bookingId, partnerId, 12.9716, 77.5946);

        expect(result.status).toBe('PARTNER_ARRIVED');
    });

    it('allows verifying Start OTP first (-> IN_PROGRESS) and uploading before-service photos after', async () => {
        const bookingId = 'bk-seq-1';
        const partnerId = 'sp-1';

        // Step 1: Reject wrong OTP
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValueOnce({
            id: bookingId,
            partner_id: partnerId,
            status: 'PARTNER_ARRIVED',
            start_otp: '1234',
        } as any);

        await expect(bookingService.startBooking(bookingId, partnerId, '9999')).rejects.toThrow(/Invalid Start OTP/i);

        // Step 2: Accept valid OTP -> IN_PROGRESS
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValueOnce({
            id: bookingId,
            partner_id: partnerId,
            status: 'PARTNER_ARRIVED',
            start_otp: '1234',
        } as any);
        jest.spyOn(bookingService, 'updateBookingStatus').mockResolvedValueOnce({
            id: bookingId,
            status: 'IN_PROGRESS',
            started_at: new Date(),
        } as any);

        const started = await bookingService.startBooking(bookingId, partnerId, '1234');
        expect(started.status).toBe('IN_PROGRESS');

        // Step 3: Upload before-service photos while IN_PROGRESS
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValueOnce({
            id: bookingId,
            partner_id: partnerId,
            status: 'IN_PROGRESS',
        } as any);
        const updateSpy = jest.spyOn(prisma.booking, 'update').mockResolvedValueOnce({} as any);

        const urls = ['https://res.cloudinary.com/demo/before1.jpg'];
        const uploadRes = await bookingService.uploadBeforeServicePhotos(bookingId, partnerId, urls);

        expect(updateSpy).toHaveBeenCalledWith({
            where: { id: bookingId },
            data: { before_service_images: urls },
        });
        expect(uploadRes.imageUrls).toEqual(urls);
    });
});
