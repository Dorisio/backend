CREATE INDEX "TwoFactorEvent_createdAt_idx" ON "TwoFactorEvent"("createdAt");
CREATE INDEX "RoleChange_createdAt_idx" ON "RoleChange"("createdAt");
CREATE INDEX "PaymentEvent_paymentId_createdAt_idx" ON "PaymentEvent"("paymentId", "createdAt");
