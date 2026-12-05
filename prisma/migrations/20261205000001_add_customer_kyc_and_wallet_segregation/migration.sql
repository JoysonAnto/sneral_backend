-- Add RBI customer KYC columns to users
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "kyc_status" "KycStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS "kyc_pan_verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "kyc_aadhaar_verified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "kyc_pan_last4" TEXT,
  ADD COLUMN IF NOT EXISTS "kyc_verified_name" TEXT,
  ADD COLUMN IF NOT EXISTS "kyc_reference_id" TEXT,
  ADD COLUMN IF NOT EXISTS "kyc_verified_at" TIMESTAMP(3);

-- Add segregated wallet balance columns to wallets
ALTER TABLE "wallets"
  ADD COLUMN IF NOT EXISTS "withdrawable_balance" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "promo_balance" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Track promotional wallet credit discount applied to a booking
ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "wallet_promo_discount" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Safe backfill for existing wallets:
-- Provider wallets treat existing balance as withdrawable earnings.
UPDATE "wallets"
SET "withdrawable_balance" = "balance"
WHERE "type" = 'PROVIDER' AND "withdrawable_balance" = 0 AND "promo_balance" = 0 AND "balance" > 0;

-- Customer wallets: attribute promotional/referral credits (capped by current balance) to promo_balance
-- and any remaining funded/refunded balance to withdrawable_balance.
UPDATE "wallets" w
SET
  "promo_balance" = LEAST(w."balance", COALESCE((
    SELECT SUM(t."amount")
    FROM "transactions" t
    WHERE t."user_id" = w."user_id"
      AND t."category" = 'CREDIT'
      AND t."status" = 'COMPLETED'
      AND t."type" IN ('REFERRAL_BONUS', 'CASHBACK', 'REWARD_BONUS')
  ), 0)),
  "withdrawable_balance" = GREATEST(0, w."balance" - LEAST(w."balance", COALESCE((
    SELECT SUM(t."amount")
    FROM "transactions" t
    WHERE t."user_id" = w."user_id"
      AND t."category" = 'CREDIT'
      AND t."status" = 'COMPLETED'
      AND t."type" IN ('REFERRAL_BONUS', 'CASHBACK', 'REWARD_BONUS')
  ), 0)))
WHERE w."type" = 'CUSTOMER' AND w."withdrawable_balance" = 0 AND w."promo_balance" = 0 AND w."balance" > 0;
