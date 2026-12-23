-- Add partner category re-verification fields and category link on KycDocument
ALTER TABLE "service_partners"
  ADD COLUMN IF NOT EXISTS "approved_categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "pending_categories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "identity_kyc_approved" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "availability_before_category_lock" "PartnerAvailability";

ALTER TABLE "kyc_documents"
  ADD COLUMN IF NOT EXISTS "category_id" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'kyc_documents_category_id_fkey'
  ) THEN
    ALTER TABLE "kyc_documents"
      ADD CONSTRAINT "kyc_documents_category_id_fkey"
      FOREIGN KEY ("category_id") REFERENCES "categories"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "kyc_documents_category_id_idx" ON "kyc_documents"("category_id");

-- Backfill existing approved ServicePartners so zero active partners are disrupted
UPDATE "service_partners"
SET
  "identity_kyc_approved" = TRUE,
  "approved_categories" = ARRAY(
    SELECT DISTINCT x
    FROM unnest(
      COALESCE("skill_categories", ARRAY[]::TEXT[]) ||
      CASE WHEN "category_id" IS NOT NULL THEN ARRAY["category_id"] ELSE ARRAY[]::TEXT[] END
    ) AS x
    WHERE x IS NOT NULL AND x <> ''
  )
WHERE "kyc_status" = 'APPROVED'
  AND ("identity_kyc_approved" = FALSE OR array_length("approved_categories", 1) IS NULL);
