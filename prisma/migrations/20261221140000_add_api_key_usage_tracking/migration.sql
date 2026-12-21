-- AddColumn
-- Status code and server-side latency for per-key usage analytics and billing.
ALTER TABLE "ApiKeyUsageEvent" ADD COLUMN "statusCode" INTEGER;
ALTER TABLE "ApiKeyUsageEvent" ADD COLUMN "latencyMs" INTEGER;
