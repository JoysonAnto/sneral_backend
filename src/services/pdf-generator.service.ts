import puppeteer from 'puppeteer';
import prisma from '../config/database';

export class PDFGeneratorService {
    async generateInvoicePDF(invoiceId: string): Promise<Buffer> {
        // Fetch invoice with all related data
        const invoice = await prisma.offlineInvoice.findUnique({
            where: { id: invoiceId },
            include: {
                customer: true,
                items: {
                    include: {
                        service: true,
                    },
                },
                payments: true,
                business_partner: {
                    include: {
                        user: true,
                    },
                },
            },
        });

        if (!invoice) {
            throw new Error('Invoice not found');
        }

        const html = this.generateInvoiceHTML(invoice);

        // Generate PDF using puppeteer
        const browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
        });

        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'networkidle0' });

        const pdf = await page.pdf({
            format: 'A4',
            printBackground: true,
            margin: {
                top: '20mm',
                right: '15mm',
                bottom: '20mm',
                left: '15mm',
            },
        });

        await browser.close();

        return Buffer.from(pdf);
    }

    private generateInvoiceHTML(invoice: any): string {
        const businessPartner = invoice.business_partner;
        const customer = invoice.customer;
        const items = invoice.items;

        return `
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: 'Arial', sans-serif;
            color: #333;
            line-height: 1.6;
        }
        .invoice-container {
            max-width: 800px;
            margin: 0 auto;
            padding: 40px;
        }
        .header {
            display: flex;
            justify-content: space-between;
            align-items: start;
            margin-bottom: 40px;
            border-bottom: 3px solid #8b5cf6;
            padding-bottom: 20px;
        }
        .company-info h1 {
            color: #8b5cf6;
            font-size: 32px;
            margin-bottom: 10px;
        }
        .company-info p {
            color: #666;
            font-size: 14px;
        }
        .invoice-info {
            text-align: right;
        }
        .invoice-number {
            font-size: 24px;
            font-weight: bold;
            color: #8b5cf6;
            margin-bottom: 10px;
        }
        .invoice-status {
            display: inline-block;
            padding: 5px 15px;
            border-radius: 20px;
            font-size: 12px;
            font-weight: bold;
            ${invoice.status === 'PAID' ? 'background: #10b981; color: white;' :
                invoice.status === 'SENT' ? 'background: #3b82f6; color: white;' :
                    invoice.status === 'OVERDUE' ? 'background: #ef4444; color: white;' :
                        'background: #e5e7eb; color: #6b7280;'}
        }
        .addresses {
            display: flex;
            justify-content: space-between;
            margin-bottom: 40px;
        }
        .address-block {
            flex: 1;
        }
        .address-block h3 {
            color: #8b5cf6;
            font-size: 14px;
            margin-bottom: 10px;
            text-transform: uppercase;
        }
        .address-block p {
            font-size: 14px;
            margin-bottom: 5px;
        }
        .items-table {
            width: 100%;
            border-collapse: collapse;
            margin-bottom: 30px;
        }
        .items-table thead {
            background: #f3f4f6;
        }
        .items-table th {
            padding: 15px;
            text-align: left;
            font-size: 12px;
            font-weight: bold;
            color: #6b7280;
            text-transform: uppercase;
            border-bottom: 2px solid #e5e7eb;
        }
        .items-table td {
            padding: 15px;
            border-bottom: 1px solid #e5e7eb;
            font-size: 14px;
        }
        .items-table .text-right {
            text-align: right;
        }
        .totals {
            margin-left: auto;
            width: 300px;
        }
        .total-row {
            display: flex;
            justify-content: space-between;
            padding: 10px 0;
            font-size: 14px;
        }
        .total-row.subtotal {
            border-top: 1px solid #e5e7eb;
        }
        .total-row.grand-total {
            border-top: 2px solid #8b5cf6;
            font-size: 18px;
            font-weight: bold;
            color: #8b5cf6;
            padding-top: 15px;
            margin-top: 10px;
        }
        .notes {
            margin-top: 40px;
            padding: 20px;
            background: #f9fafb;
            border-left: 4px solid #8b5cf6;
        }
        .notes h3 {
            color: #8b5cf6;
            margin-bottom: 10px;
            font-size: 14px;
        }
        .notes p {
            font-size: 13px;
            color: #666;
        }
        .footer {
            margin-top: 50px;
            padding-top: 20px;
            border-top: 1px solid #e5e7eb;
            text-align: center;
            color: #9ca3af;
            font-size: 12px;
        }
        .payment-info {
            margin-top: 30px;
            padding: 15px;
            background: #fef3c7;
            border-left: 4px solid #f59e0b;
        }
        .payment-info h3 {
            color: #d97706;
            margin-bottom: 10px;
            font-size: 14px;
        }
    </style>
</head>
<body>
    <div class="invoice-container">
        <!-- Header -->
        <div class="header">
            <div class="company-info">
                ${businessPartner.logo_url ? `<img src="${businessPartner.logo_url}" alt="Logo" style="max-height: 60px; margin-bottom: 10px;">` : `<h1>${businessPartner.business_name || 'Your Business'}</h1>`}
                ${businessPartner.logo_url ? `<p><strong>${businessPartner.business_name}</strong></p>` : ''}
                <p>${businessPartner.address || ''}</p>
                <p>${businessPartner.city || ''} ${businessPartner.state || ''} ${businessPartner.postal_code || ''}</p>
                <p>${businessPartner.user.email}</p>
                <p>${businessPartner.user.phone_number}</p>
            </div>
            <div class="invoice-info">
                <div class="invoice-number">INVOICE</div>
                <div class="invoice-number">${invoice.invoice_number}</div>
                <div class="invoice-status">${invoice.status}</div>
            </div>
        </div>

        <!-- Addresses -->
        <div class="addresses">
            <div class="address-block">
                <h3>Bill To:</h3>
                <p><strong>${customer.name}</strong></p>
                ${customer.company_name ? `<p>${customer.company_name}</p>` : ''}
                ${customer.email ? `<p>${customer.email}</p>` : ''}
                <p>${customer.phone_number}</p>
                ${customer.address ? `<p>${customer.address}</p>` : ''}
                ${customer.city || customer.state ? `<p>${customer.city || ''} ${customer.state || ''} ${customer.postal_code || ''}</p>` : ''}
                ${customer.gst_number ? `<p>GST: ${customer.gst_number}</p>` : ''}
            </div>
            <div class="address-block">
                <h3>Invoice Details:</h3>
                <p><strong>Invoice Date:</strong> ${new Date(invoice.invoice_date).toLocaleDateString()}</p>
                <p><strong>Due Date:</strong> ${new Date(invoice.due_date).toLocaleDateString()}</p>
                ${invoice.sent_at ? `<p><strong>Sent Date:</strong> ${new Date(invoice.sent_at).toLocaleDateString()}</p>` : ''}
            </div>
        </div>

        <!-- Items Table -->
        <table class="items-table">
            <thead>
                <tr>
                    <th>Description</th>
                    <th class="text-right">Qty</th>
                    <th class="text-right">Unit Price</th>
                    <th class="text-right">Amount</th>
                </tr>
            </thead>
            <tbody>
                ${items.map((item: any) => `
                    <tr>
                        <td>${item.description}</td>
                        <td class="text-right">${item.quantity}</td>
                        <td class="text-right">₹${item.unit_price.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                        <td class="text-right">₹${item.total_price.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                    </tr>
                `).join('')}
            </tbody>
        </table>

        <!-- Totals -->
        <div class="totals">
            <div class="total-row subtotal">
                <span>Subtotal:</span>
                <span>₹${invoice.subtotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
            </div>
            ${invoice.tax_amount > 0 ? `
                <div class="total-row">
                    <span>Tax (${invoice.tax_rate}%):</span>
                    <span>₹${invoice.tax_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                </div>
            ` : ''}
            ${invoice.discount_amount > 0 ? `
                <div class="total-row">
                    <span>Discount:</span>
                    <span>-₹${invoice.discount_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                </div>
            ` : ''}
            <div class="total-row grand-total">
                <span>Total:</span>
                <span>₹${invoice.total_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
            </div>
            ${invoice.paid_amount > 0 ? `
                <div class="total-row">
                    <span>Paid:</span>
                    <span>₹${invoice.paid_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                </div>
                <div class="total-row" style="font-weight: bold; color: #ef4444;">
                    <span>Balance Due:</span>
                    <span>₹${invoice.balance_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                </div>
            ` : ''}
        </div>

        <!-- Payment Info -->
        ${invoice.balance_amount > 0 ? `
            <div class="payment-info">
                <h3>Payment Instructions</h3>
                <p>${invoice.payment_instructions || 'Please make payment within the due date to avoid late fees.'}</p>
            </div>
        ` : ''}

        <!-- Notes -->
        ${invoice.notes || invoice.terms_conditions ? `
            <div class="notes">
                ${invoice.notes ? `
                    <h3>Notes</h3>
                    <p>${invoice.notes}</p>
                ` : ''}
                ${invoice.terms_conditions ? `
                    <h3>Terms & Conditions</h3>
                    <p>${invoice.terms_conditions}</p>
                ` : ''}
            </div>
        ` : ''}

        <!-- Footer -->
        <div class="footer">
            <p>Thank you for your business!</p>
            <p>This is a computer-generated invoice and does not require a signature.</p>
        </div>
    </div>
</body>
</html>
        `;
    }

    private escapeHtml(value: any): string {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    private formatINR(amount: any): string {
        const num = Number(amount || 0);
        return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }

    private formatDateTime(value: any): string {
        if (!value) return '—';
        const d = new Date(value);
        if (isNaN(d.getTime())) return this.escapeHtml(value);
        return d.toLocaleString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
        });
    }

    /**
     * Generates a complete GST-ready Snearal HTML invoice for an online/app Booking.
     */
    generateBookingInvoiceHTML(inv: any): string {
        const company = inv.company || {};
        const bd = inv.breakdown || {};
        const gst = inv.gstBreakdown || {};
        const customer = inv.customer || {};
        const partner = inv.partner || {};
        const payments = Array.isArray(inv.payments) ? inv.payments : [];
        const items = Array.isArray(inv.items) && inv.items.length > 0
            ? inv.items
            : [{ name: inv.serviceName || 'Home Service', qty: 1, rate: bd.baseServiceAmount || 0, amount: bd.baseServiceAmount || 0 }];

        const isPaid = Number(bd.remainingAmount || 0) <= 0.5 || String(inv.paymentStatus || '').toUpperCase() === 'COMPLETED';
        const statusBadgeBg = isPaid ? '#DCFCE7' : '#FEF3C7';
        const statusBadgeColor = isPaid ? '#166534' : '#92400E';
        const statusBadgeLabel = isPaid ? 'PAID IN FULL' : String(inv.paymentStatus || 'PARTIAL').toUpperCase();

        const itemRows: string[] = [];
        items.forEach((it: any) => {
            itemRows.push(`
                <tr>
                    <td>
                        <div class="item-title">${this.escapeHtml(it.name || 'Home Service')}</div>
                        ${it.subtext ? `<div class="item-sub">${this.escapeHtml(it.subtext)}</div>` : ''}
                    </td>
                    <td class="text-center">${this.escapeHtml(it.sac || '9987')}</td>
                    <td class="text-center">${this.escapeHtml(it.qty ?? 1)}</td>
                    <td class="text-right">${this.formatINR(it.rate ?? it.amount)}</td>
                    <td class="text-right bold">${this.formatINR(it.amount)}</td>
                </tr>
            `);
        });

        if (Number(bd.extraHours || 0) > 0 && Number(bd.extraHoursAmount || 0) > 0) {
            const perHr = Number(bd.extraHoursAmount) / Math.max(1, Number(bd.extraHours));
            itemRows.push(`
                <tr>
                    <td>
                        <div class="item-title">Add-On Extra Hours (+${this.escapeHtml(bd.extraHours)} hr)</div>
                        <div class="item-sub">Extended service duration billed on order</div>
                    </td>
                    <td class="text-center">9987</td>
                    <td class="text-center">${this.escapeHtml(bd.extraHours)} hr</td>
                    <td class="text-right">${this.formatINR(perHr)}</td>
                    <td class="text-right bold">${this.formatINR(bd.extraHoursAmount)}</td>
                </tr>
            `);
        }

        if (Number(bd.overtimeCharge || 0) > 0) {
            itemRows.push(`
                <tr>
                    <td>
                        <div class="item-title">Overtime Charge (Pro-Rata)</div>
                        <div class="item-sub">Calculated pro-rata from 1-hour service rate beyond 15-min grace</div>
                    </td>
                    <td class="text-center">9987</td>
                    <td class="text-center">Pro-rata</td>
                    <td class="text-right">—</td>
                    <td class="text-right bold">${this.formatINR(bd.overtimeCharge)}</td>
                </tr>
            `);
        }

        if (Number(bd.materialCost || 0) > 0) {
            itemRows.push(`
                <tr>
                    <td>
                        <div class="item-title">Materials &amp; Spare Parts</div>
                        <div class="item-sub">Verified materials used during service</div>
                    </td>
                    <td class="text-center">9987</td>
                    <td class="text-center">1</td>
                    <td class="text-right">${this.formatINR(bd.materialCost)}</td>
                    <td class="text-right bold">${this.formatINR(bd.materialCost)}</td>
                </tr>
            `);
        }

        const paymentRowsHtml = payments.length > 0
            ? payments.map((p: any) => `
                <tr>
                    <td>${this.escapeHtml(this.formatDateTime(p.paidAt || p.createdAt))}</td>
                    <td><span class="pay-pill">${this.escapeHtml(p.label || p.paymentMethod || 'ONLINE')}</span></td>
                    <td class="mono">${this.escapeHtml(p.transactionId || p.id || '—')}</td>
                    <td class="text-right bold">${this.formatINR(p.amount)}</td>
                </tr>
            `).join('')
            : `
                <tr>
                    <td colspan="4" class="text-center muted">No completed digital payment records yet</td>
                </tr>
            `;

        const hasGst = Number(bd.customerGstAmount || 0) > 0;
        const cgstRate = Number(gst.cgstRate ?? 0);
        const sgstRate = Number(gst.sgstRate ?? 0);
        const cgstAmount = Number(gst.cgstAmount ?? 0);
        const sgstAmount = Number(gst.sgstAmount ?? 0);

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>Snearal Invoice ${this.escapeHtml(inv.invoiceNumber)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Helvetica Neue', Arial, sans-serif; color: #1E1B2E; background: #FFFFFF; font-size: 12px; line-height: 1.5; }
  .sheet { max-width: 780px; margin: 0 auto; border: 1px solid #E5E7EB; border-radius: 10px; overflow: hidden; }
  .top-banner { background: #310D59; color: #FFFFFF; padding: 26px 32px; display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 4px solid #D4AF37; }
  .brand-title { font-size: 26px; font-weight: 800; letter-spacing: 0.5px; color: #FACC15; }
  .brand-sub { font-size: 11px; color: rgba(255,255,255,0.85); margin-top: 2px; }
  .brand-meta { font-size: 10px; color: rgba(255,255,255,0.75); margin-top: 8px; line-height: 1.45; }
  .inv-right { text-align: right; }
  .inv-label { font-size: 11px; letter-spacing: 2px; text-transform: uppercase; color: #FACC15; font-weight: 700; }
  .inv-num { font-size: 18px; font-weight: 800; margin-top: 3px; color: #FFFFFF; }
  .inv-meta { font-size: 10.5px; color: rgba(255,255,255,0.82); margin-top: 4px; }
  .status-pill { display: inline-block; margin-top: 8px; padding: 4px 12px; border-radius: 999px; font-size: 10px; font-weight: 800; letter-spacing: 0.8px; background: ${statusBadgeBg}; color: ${statusBadgeColor}; }
  .body { padding: 26px 32px; }
  .grid-2 { display: flex; gap: 18px; margin-bottom: 18px; }
  .card { flex: 1; background: #F9FAFB; border: 1px solid #E5E7EB; border-radius: 8px; padding: 14px 16px; }
  .card-title { font-size: 10px; font-weight: 800; letter-spacing: 1px; color: #310D59; text-transform: uppercase; margin-bottom: 6px; border-bottom: 1px solid #E5E7EB; padding-bottom: 4px; }
  .card-name { font-size: 13.5px; font-weight: 700; color: #111827; margin-bottom: 2px; }
  .card p { font-size: 11px; color: #4B5563; margin-top: 2px; }
  .timeline-strip { display: flex; gap: 10px; margin-bottom: 20px; background: #F5F3FF; border: 1px solid #DDD6FE; border-radius: 8px; padding: 10px 14px; }
  .t-col { flex: 1; }
  .t-label { font-size: 9px; font-weight: 800; color: #6D28D9; text-transform: uppercase; letter-spacing: 0.6px; }
  .t-val { font-size: 11px; font-weight: 700; color: #1F2937; margin-top: 2px; }
  .section-title { font-size: 11px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase; color: #310D59; margin: 16px 0 8px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
  th { background: #310D59; color: #FFFFFF; padding: 9px 12px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.6px; text-align: left; }
  td { padding: 10px 12px; border-bottom: 1px solid #E5E7EB; font-size: 11px; vertical-align: top; }
  .item-title { font-weight: 700; color: #111827; }
  .item-sub { font-size: 10px; color: #6B7280; margin-top: 2px; }
  .text-right { text-align: right; }
  .text-center { text-align: center; }
  .bold { font-weight: 700; }
  .muted { color: #6B7280; }
  .mono { font-family: 'Courier New', monospace; font-size: 10px; color: #374151; }
  .pay-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #EDE9FE; color: #310D59; font-weight: 700; font-size: 10px; }
  .summary-wrap { display: flex; justify-content: space-between; gap: 18px; margin-top: 8px; margin-bottom: 18px; }
  .tax-note { flex: 1; background: #FFFBEB; border: 1px solid #FDE68A; border-radius: 8px; padding: 12px 14px; font-size: 10.5px; color: #92400E; }
  .tax-note strong { color: #78350F; display: block; margin-bottom: 4px; font-size: 11px; }
  .totals-box { width: 290px; border: 1px solid #E5E7EB; border-radius: 8px; overflow: hidden; }
  .tot-row { display: flex; justify-content: space-between; padding: 7px 14px; font-size: 11px; border-bottom: 1px solid #F3F4F6; }
  .tot-row.grand { background: #310D59; color: #FFFFFF; font-size: 14px; font-weight: 800; padding: 11px 14px; border-bottom: none; }
  .tot-row.grand .gold { color: #FACC15; }
  .tot-row.paid { background: #ECFDF5; color: #065F46; font-weight: 700; }
  .footer { background: #F9FAFB; border-top: 2px solid #D4AF37; padding: 14px 32px; text-align: center; font-size: 10px; color: #6B7280; }
  .footer strong { color: #310D59; }
</style>
</head>
<body>
  <div class="sheet">
    <div class="top-banner">
      <div>
        <div class="brand-title">${this.escapeHtml(company.name || 'Snearal')}</div>
        <div class="brand-sub">30-Minute Quick Home Service Platform</div>
        <div class="brand-meta">
          ${this.escapeHtml(company.address || 'Bengaluru, Karnataka, India')}<br/>
          GSTIN: <strong>${this.escapeHtml(company.gstin || 'Not Configured / Unregistered')}</strong> &nbsp;|&nbsp; State: ${this.escapeHtml(company.state || 'Karnataka')}<br/>
          Support: ${this.escapeHtml(company.email || 'support@snearal.com')}
        </div>
      </div>
      <div class="inv-right">
        <div class="inv-label">Tax Invoice / Receipt</div>
        <div class="inv-num">${this.escapeHtml(inv.invoiceNumber)}</div>
        <div class="inv-meta">
          Booking #: <strong>${this.escapeHtml(inv.bookingNumber)}</strong><br/>
          Issued: ${this.escapeHtml(this.formatDateTime(inv.issuedAt))}<br/>
          Status: ${this.escapeHtml(inv.status)}
        </div>
        <span class="status-pill">${statusBadgeLabel}</span>
      </div>
    </div>

    <div class="body">
      <div class="grid-2">
        <div class="card">
          <div class="card-title">Billed To (Customer Details)</div>
          <div class="card-name">${this.escapeHtml(customer.name || 'Customer')}</div>
          ${customer.phone ? `<p>Phone: ${this.escapeHtml(customer.phone)}</p>` : ''}
          ${customer.email ? `<p>Email: ${this.escapeHtml(customer.email)}</p>` : ''}
          <p>Address: ${this.escapeHtml(inv.serviceAddress || '—')}</p>
        </div>
        <div class="card">
          <div class="card-title">Service Partner Details</div>
          <div class="card-name">${this.escapeHtml(partner.name || 'Verified Snearal Partner')}</div>
          ${partner.id ? `<p>Partner ID: <span class="mono">${this.escapeHtml(String(partner.id).slice(0, 12).toUpperCase())}</span></p>` : ''}
          ${partner.phone ? `<p>Contact: ${this.escapeHtml(partner.phone)}</p>` : ''}
          <p>Place of Supply: ${this.escapeHtml(inv.placeOfSupply || company.state || 'Karnataka')}</p>
        </div>
      </div>

      <div class="timeline-strip">
        <div class="t-col">
          <div class="t-label">Scheduled</div>
          <div class="t-val">${this.escapeHtml(inv.scheduledDateLabel || '—')} ${this.escapeHtml(inv.scheduledTime || '')}</div>
        </div>
        <div class="t-col">
          <div class="t-label">Started</div>
          <div class="t-val">${this.escapeHtml(this.formatDateTime(inv.startedAt))}</div>
        </div>
        <div class="t-col">
          <div class="t-label">Completed</div>
          <div class="t-val">${this.escapeHtml(this.formatDateTime(inv.completedAt))}</div>
        </div>
        <div class="t-col">
          <div class="t-label">Ordered / Worked</div>
          <div class="t-val">${this.escapeHtml(inv.totalHours || 1)} hr${Number(inv.totalHours || 1) === 1 ? '' : 's'}${inv.actualHoursFormatted ? ` / ${this.escapeHtml(inv.actualHoursFormatted)}` : ''}</div>
        </div>
      </div>

      <div class="section-title">Order &amp; Service Breakdown</div>
      <table>
        <thead>
          <tr>
            <th>Service / Item Description</th>
            <th class="text-center">SAC</th>
            <th class="text-center">Qty / Hrs</th>
            <th class="text-right">Rate</th>
            <th class="text-right">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${itemRows.join('')}
        </tbody>
      </table>

      <div class="summary-wrap">
        <div class="tax-note">
          <strong>GST &amp; Tax Information</strong>
          ${hasGst
            ? `Customer GST applied at <strong>${this.escapeHtml(gst.customerGstRatePercent || 0)}%</strong> on taxable service value.<br/>CGST (${cgstRate}%): ${this.formatINR(cgstAmount)} &nbsp;|&nbsp; SGST (${sgstRate}%): ${this.formatINR(sgstAmount)}`
            : `Tax / GST: <strong>₹0.00 (Not Applicable / Not Configured)</strong>.<br/>No GST has been charged on this order.`}
          <br/><br/>
          <strong>Payment Policy</strong>
          All payments are collected digitally via the Snearal Customer App.
        </div>

        <div class="totals-box">
          <div class="tot-row">
            <span>Subtotal (Before Discount)</span>
            <span>${this.formatINR(bd.subtotalBeforeDiscount ?? bd.baseServiceAmount)}</span>
          </div>
          ${Number(bd.discountAmount || 0) > 0 ? `
          <div class="tot-row" style="color:#059669;">
            <span>Discount / Promo Applied</span>
            <span>- ${this.formatINR(bd.discountAmount)}</span>
          </div>` : ''}
          <div class="tot-row">
            <span>Taxable Value</span>
            <span>${this.formatINR(Number(bd.finalTotalAmount || 0) - Number(bd.customerGstAmount || 0))}</span>
          </div>
          ${hasGst ? `
          <div class="tot-row">
            <span>CGST (${cgstRate}%)</span>
            <span>${this.formatINR(cgstAmount)}</span>
          </div>
          <div class="tot-row">
            <span>SGST (${sgstRate}%)</span>
            <span>${this.formatINR(sgstAmount)}</span>
          </div>` : `
          <div class="tot-row">
            <span>GST / Tax</span>
            <span>₹0.00</span>
          </div>`}
          <div class="tot-row grand">
            <span>Grand Total</span>
            <span class="gold">${this.formatINR(bd.finalTotalAmount)}</span>
          </div>
          <div class="tot-row paid">
            <span>Total Paid</span>
            <span>${this.formatINR(bd.totalPaid)}</span>
          </div>
          ${Number(bd.remainingAmount || 0) > 0 ? `
          <div class="tot-row" style="color:#B45309;font-weight:700;">
            <span>Balance Due</span>
            <span>${this.formatINR(bd.remainingAmount)}</span>
          </div>` : ''}
        </div>
      </div>

      <div class="section-title">Payment Details &amp; Transaction Ledger</div>
      <table>
        <thead>
          <tr>
            <th>Date &amp; Time</th>
            <th>Payment Mode</th>
            <th>Transaction Reference</th>
            <th class="text-right">Amount Paid</th>
          </tr>
        </thead>
        <tbody>
          ${paymentRowsHtml}
        </tbody>
      </table>
    </div>

    <div class="footer">
      <strong>Thank you for choosing Snearal!</strong><br/>
      This is a computer-generated PDF invoice and does not require a physical signature. For billing help, contact ${this.escapeHtml(company.email || 'support@snearal.com')}.
    </div>
  </div>
</body>
</html>`;
    }

    /**
     * Renders an A4 PDF buffer for a Booking Invoice using Puppeteer.
     */
    async generateBookingInvoicePDF(invoiceData: any): Promise<Buffer> {
        const html = this.generateBookingInvoiceHTML(invoiceData);
        const browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox'],
        });
        try {
            const page = await browser.newPage();
            await page.setContent(html, { waitUntil: 'networkidle0' });
            const pdf = await page.pdf({
                format: 'A4',
                printBackground: true,
                margin: {
                    top: '12mm',
                    right: '10mm',
                    bottom: '12mm',
                    left: '10mm',
                },
            });
            return Buffer.from(pdf);
        } finally {
            await browser.close();
        }
    }
}

export const pdfGeneratorService = new PDFGeneratorService();
