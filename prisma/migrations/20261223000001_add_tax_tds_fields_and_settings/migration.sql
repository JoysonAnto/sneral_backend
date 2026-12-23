-- Add itemized tax/TDS columns on bookings & index on transactions(booking_id)
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "customer_gst_amount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "tds_amount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "commission_rate_applied" DOUBLE PRECISION;

CREATE INDEX IF NOT EXISTS "transactions_booking_id_idx" ON "transactions"("booking_id");

-- Disable system-seeded default GST so 100% customer collection yields exact 85% partner share (0% tax until configured in Admin Portal)
UPDATE "platform_settings"
SET "value" = 'false', "description" = 'Default GST on platform commission disabled until configured', "updated_at" = NOW()
WHERE "key" = 'gst_enabled' AND ("updated_by" IS NULL OR "updated_by" = 'system');

UPDATE "platform_settings"
SET "value" = '0', "description" = 'Default GST rate (0%) until configured', "updated_at" = NOW()
WHERE "key" = 'gst_rate' AND ("updated_by" IS NULL OR "updated_by" = 'system');

UPDATE "platform_settings"
SET "value" = 'GST (0% - Not Configured)', "updated_at" = NOW()
WHERE "key" = 'gst_label' AND ("updated_by" IS NULL OR "updated_by" = 'system');
