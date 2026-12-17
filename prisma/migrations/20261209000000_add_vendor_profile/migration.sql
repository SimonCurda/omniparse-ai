-- CreateTable: deterministic vendor profiles — per-user learned "static facts"
-- per vendor (VAT ID, IBAN, IČO, address…), built algorithmically from
-- extractions + corrections (no AI calls). See the VendorProfile model comment
-- in schema.prisma for the weighted-voting design.
CREATE TABLE "VendorProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "matchKey" TEXT NOT NULL,
    "vatId" TEXT,
    "vat" JSONB,
    "iban" JSONB,
    "ico" JSONB,
    "email" JSONB,
    "phone" JSONB,
    "address" JSONB,
    "candidates" JSONB,
    "amountStats" JSONB,
    "invoiceCount" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorProfile_userId_matchKey_key" ON "VendorProfile"("userId", "matchKey");

-- CreateIndex
CREATE INDEX "VendorProfile_userId_vatId_idx" ON "VendorProfile"("userId", "vatId");

-- AddForeignKey
ALTER TABLE "VendorProfile" ADD CONSTRAINT "VendorProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
