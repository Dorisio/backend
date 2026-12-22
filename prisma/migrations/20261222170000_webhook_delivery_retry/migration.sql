ALTER TYPE "WebhookEventStatus" ADD VALUE 'dead_letter';

ALTER TABLE "WebhookEvent"
  ADD COLUMN "nextRetryAt" TIMESTAMP(3);

CREATE INDEX "idx_webhookEvent_retry"
  ON "WebhookEvent"("status", "nextRetryAt", "createdAt");
