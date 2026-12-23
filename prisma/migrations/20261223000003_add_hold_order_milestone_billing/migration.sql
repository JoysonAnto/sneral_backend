-- Hold Order, Milestone Completed-Hours Billing & Immediate Partner Split Support
ALTER TABLE "booking_pause_milestones"
  ALTER COLUMN "paused_at" DROP NOT NULL,
  ALTER COLUMN "paused_at" DROP DEFAULT,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'PAUSED',
  ADD COLUMN IF NOT EXISTS "reason_code" TEXT,
  ADD COLUMN IF NOT EXISTS "session_started_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "worked_minutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "worked_hours" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "hourly_rate" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "session_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "paid_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "partner_share_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "platform_commission_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "gst_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "tds_amount" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "payment_status" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN IF NOT EXISTS "payment_id" TEXT,
  ADD COLUMN IF NOT EXISTS "paid_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "partner_payout_distributed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "post_hold_action" TEXT,
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill existing historical rows accurately
UPDATE "booking_pause_milestones"
SET "status" = CASE
    WHEN "resumed_at" IS NOT NULL THEN 'RESUMED'
    ELSE 'PAUSED'
END
WHERE "status" = 'PAUSED';

CREATE INDEX IF NOT EXISTS "booking_pause_milestones_partner_id_idx" ON "booking_pause_milestones"("partner_id");
CREATE INDEX IF NOT EXISTS "booking_pause_milestones_status_idx" ON "booking_pause_milestones"("status");

ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "pause_milestone_id" TEXT;

CREATE INDEX IF NOT EXISTS "payments_pause_milestone_id_idx" ON "payments"("pause_milestone_id");
