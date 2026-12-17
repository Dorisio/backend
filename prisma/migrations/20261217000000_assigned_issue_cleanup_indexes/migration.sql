-- Cleanup sweeps for issues #334, #337, #338, and #346.
CREATE INDEX IF NOT EXISTS "AuthAttempt_createdAt_idx" ON "AuthAttempt"("createdAt");
CREATE INDEX IF NOT EXISTS "BlacklistedToken_expiresAt_idx" ON "BlacklistedToken"("expiresAt");
CREATE INDEX IF NOT EXISTS "BlacklistedRefreshToken_expiresAt_idx" ON "BlacklistedRefreshToken"("expiresAt");
CREATE INDEX IF NOT EXISTS "TipMedia_status_createdAt_idx" ON "TipMedia"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "Subscription_status_nextChargeAt_idx" ON "Subscription"("status", "nextChargeAt");
