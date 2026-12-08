-- Add optional iOS PushKit VoIP token and device platform metadata for reliable call wake-up
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "voip_token" TEXT,
  ADD COLUMN IF NOT EXISTS "device_type" TEXT;
