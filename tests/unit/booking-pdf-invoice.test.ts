import prisma from '../../src/config/database';
import { BookingService } from '../../src/services/booking.service';
import { pdfGeneratorService } from '../../src/services/pdf-generator.service';

describe('Branded Snearal GST PDF Invoice & Signed Download Tokens', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.spyOn(prisma.platformSettings, 'findMany').mockResolvedValue([
            { key: 'commission_rate', value: '0.15' },
            { key: 'customer_gst_enabled', value: 'true' },
            { key: 'customer_gst_rate', value: '0.18' },
            { key: 'gst_enabled', value: 'false' },
            { key: 'tds_enabled', value: 'false' },
        ] as any);
    });

    it('generates and validates HMAC-signed PDF download tokens strictly per bookingId', () => {
        const svc = new BookingService();
        const token = svc.createInvoicePdfToken('bk-invoice-1', 60);

        expect(svc.verifyInvoicePdfToken('bk-invoice-1', token)).toBe(true);
        expect(svc.verifyInvoicePdfToken('bk-other', token)).toBe(false);
        expect(svc.verifyInvoicePdfToken('bk-invoice-1', `${token}tampered`)).toBe(false);
        expect(svc.verifyInvoicePdfToken('bk-invoice-1', '1.invalid')).toBe(false);
    });

    it('returns full booking, customer, partner, GST CGST/SGST breakdown, and payment ledger in getBookingInvoice', async () => {
        jest.spyOn(prisma.booking, 'findUnique').mockResolvedValue({
            id: 'bk-invoice-1',
            booking_number: 'SN1001',
            customer_id: 'cust-1',
            status: 'COMPLETED',
            payment_status: 'COMPLETED',
            scheduled_date: new Date('2026-12-30T09:00:00Z'),
            scheduled_time: '09:00 AM',
            started_at: new Date('2026-12-30T09:05:00Z'),
            completed_at: new Date('2026-12-30T11:05:00Z'),
            service_address: '23/1, Bengaluru, 560016',
            total_amount: 1180,
            customer_gst_amount: 180,
            extra_hours: 1,
            extra_hours_amount: 200,
            material_cost: 0,
            overtime_charge: 0,
            discount_amount: 0,
            estimated_duration: 120,
            actual_duration: 120,
            items: [
                {
                    quantity: 1,
                    unit_price: 800,
                    total_price: 800,
                    service: { name: 'Elder Caregiver Partner', base_price: 800, duration: 60 },
                    package: null,
                },
            ],
            customer: {
                id: 'cust-1',
                full_name: 'Vikram Singh',
                email: 'vikram@snearal.com',
                phone_number: '9999999999',
            },
            partner: {
                id: 'sp-99',
                user_id: 'u-sp-99',
                user: { id: 'u-sp-99', full_name: 'Ramesh Kumar', phone_number: '8888888888' },
            },
            assigned_partners: [],
            payments: [
                {
                    id: 'pay-1',
                    amount: 354,
                    payment_method: 'CASHFREE',
                    payment_status: 'COMPLETED',
                    transaction_id: 'TXN_ADV_1',
                    paid_at: new Date('2026-12-30T08:30:00Z'),
                    created_at: new Date('2026-12-30T08:30:00Z'),
                    gateway_response: { type: 'ADVANCE', base_amount: 354 },
                },
                {
                    id: 'pay-2',
                    amount: 826,
                    payment_method: 'WALLET',
                    payment_status: 'COMPLETED',
                    transaction_id: 'TXN_FIN_2',
                    paid_at: new Date('2026-12-30T11:00:00Z'),
                    created_at: new Date('2026-12-30T11:00:00Z'),
                    gateway_response: { type: 'FINAL', base_amount: 826 },
                },
            ],
            invoice: { invoice_number: 'INV-SN1001', issued_at: new Date('2026-12-30T11:06:00Z') },
        } as any);

        const svc = new BookingService();
        const invoice = await svc.getBookingInvoice('bk-invoice-1', 'cust-1', 'CUSTOMER');

        expect(invoice.invoiceNumber).toBe('INV-SN1001');
        expect(invoice.customer?.name).toBe('Vikram Singh');
        expect(invoice.partner?.name).toBe('Ramesh Kumar');
        expect(invoice.payments).toHaveLength(2);
        expect(invoice.breakdown.totalPaid).toBe(1180);
        expect(invoice.gstBreakdown.cgstRate).toBe(9);
        expect(invoice.gstBreakdown.cgstAmount).toBe(90);
        expect(invoice.gstBreakdown.sgstAmount).toBe(90);

        const html = pdfGeneratorService.generateBookingInvoiceHTML(invoice);
        expect(html).toContain('INV-SN1001');
        expect(html).toContain('Vikram Singh');
        expect(html).toContain('Ramesh Kumar');
        expect(html).toContain('Elder Caregiver Partner');
        expect(html).toContain('CGST (9%)');
        expect(html).toContain('TXN_ADV_1');
        expect(html).toContain('TXN_FIN_2');
        expect(html).not.toContain('undefined');
        expect(html).not.toContain('NaN');
    });

    it('sends actual application/pdf binary attachment in sendBookingInvoicePDFEmail', async () => {
        const { EmailService: RealEmailService } = jest.requireActual('../../src/services/email.service');
        const sendMailSpy = jest.fn().mockResolvedValue({ messageId: 'msg-pdf-1' });
        const emailSvc = new RealEmailService() as any;
        emailSvc.transporter = { sendMail: sendMailSpy };

        const fakePdf = Buffer.from('%PDF-1.4 sample pdf binary');
        const res = await emailSvc.sendBookingInvoicePDFEmail(
            'vikram@snearal.com',
            'Vikram Singh',
            'SN1001',
            'INV-SN1001',
            fakePdf
        );

        expect(res.success).toBe(true);
        expect(sendMailSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                to: 'vikram@snearal.com',
                attachments: [
                    expect.objectContaining({
                        filename: 'SNEARAL-Invoice-SN1001.pdf',
                        content: fakePdf,
                        contentType: 'application/pdf',
                    }),
                ],
            })
        );
    });
});
