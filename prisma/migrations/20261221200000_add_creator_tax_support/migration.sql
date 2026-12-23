-- AddColumn
-- Per-transaction tax liability captured at tip creation time.
ALTER TABLE "Tip" ADD COLUMN "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Tip" ADD COLUMN "taxRateBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Tip" ADD COLUMN "taxJurisdiction" TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE "Tip" ADD COLUMN "taxCalculationRef" TEXT;

-- CreateIndex
CREATE INDEX "Tip_creatorId_taxJurisdiction_createdAt_idx" ON "Tip"("creatorId", "taxJurisdiction", "createdAt");

-- CreateTable
CREATE TABLE "TaxReport" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "jurisdiction" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "grossAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "transactionCount" INTEGER NOT NULL DEFAULT 0,
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaxReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TaxReport_creatorId_jurisdiction_periodStart_periodEnd_key" ON "TaxReport"("creatorId", "jurisdiction", "periodStart", "periodEnd");

-- CreateIndex
CREATE INDEX "TaxReport_creatorId_periodStart_idx" ON "TaxReport"("creatorId", "periodStart");

-- AddForeignKey
ALTER TABLE "TaxReport" ADD CONSTRAINT "TaxReport_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "Creator"("id") ON DELETE CASCADE ON UPDATE CASCADE;
