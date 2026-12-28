-- Add partner cancellation proof & geofence telemetry columns
ALTER TABLE "booking_partners"
  ADD COLUMN IF NOT EXISTS "cancellation_proof_images" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "is_emergency_cancellation" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "cancel_distance_km" DOUBLE PRECISION;

-- Add gateway refund tracking columns on payments
ALTER TABLE "payments"
  ADD COLUMN IF NOT EXISTS "refund_id" TEXT,
  ADD COLUMN IF NOT EXISTS "refund_gateway" TEXT;

-- Seed default partner cancel block distance (1 km) if not already set
INSERT INTO "platform_settings" ("id", "key", "value", "description", "updated_by", "created_at", "updated_at")
VALUES (
  'default_partner_cancel_block_distance_km',
  'partner_cancel_block_distance_km',
  '1',
  'Partner regular cancellation block geofence radius in kilometers (emergency with proof still allowed)',
  'system',
  NOW(),
  NOW()
)
ON CONFLICT ("key") DO NOTHING;
