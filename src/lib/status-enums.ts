import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { formatError, type ApiErrorResponse } from '../types/response';
import { ErrorCodes } from '../utils/errors';

/**
 * Canonical status enum values and Zod validation schemas (issue #318).
 *
 * Every status field defined in `prisma/schema.prisma` has a matching
 * constant tuple and Zod enum schema here so routes and services validate
 * status inputs consistently and reject invalid values with 400 Bad Request.
 */

export const PAYMENT_STATUS_VALUES = [
  'pending',
  'requires_action',
  'processing',
  'succeeded',
  'failed',
  'canceled',
  'refunded',
  'partially_refunded',
  'disputed',
] as const;

export const REFUND_STATUS_VALUES = ['pending', 'succeeded', 'failed'] as const;

export const TIP_STATUS_VALUES = [
  'pending',
  'processing',
  'confirmed',
  'completed',
  'succeeded',
  'failed',
  'refunded',
  'canceled',
] as const;

export const PAYOUT_STATUS_VALUES = [
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled',
] as const;

export const WEBHOOK_EVENT_STATUS_VALUES = [
  'pending',
  'delivered',
  'failed',
  'dead_letter',
] as const;

export const VERIFICATION_REQUEST_STATUS_VALUES = [
  'submitted',
  'approved',
  'rejected',
  'expired',
] as const;

export const REFERRAL_STATUS_VALUES = ['pending', 'converted', 'rewarded', 'fraud'] as const;

export const REFERRAL_COMMISSION_STATUS_VALUES = ['pending', 'paid', 'failed'] as const;

export const TIP_MEDIA_STATUS_VALUES = [
  'pending',
  'uploaded',
  'scanning',
  'ready',
  'rejected',
  'failed',
] as const;

export const TIP_MEDIA_PROCESSING_STATUS_VALUES = [
  'pending',
  'done',
  'skipped',
  'failed',
] as const;

export const REPORT_STATUS_VALUES = [
  'reported',
  'investigating',
  'resolved',
  'dismissed',
] as const;

export const REPORT_APPEAL_STATUS_VALUES = ['pending', 'accepted', 'rejected'] as const;

export const TEAM_MEMBER_STATUS_VALUES = ['active', 'removed'] as const;

export const TEAM_PAYOUT_STATUS_VALUES = [
  'pending',
  'processing',
  'completed',
  'failed',
] as const;

export const SUBSCRIPTION_STATUS_VALUES = [
  'ACTIVE',
  'PAUSED',
  'CANCELLED',
  'EXPIRED',
] as const;

export const CHARGE_STATUS_VALUES = ['PENDING', 'SUCCEEDED', 'FAILED'] as const;

export const SCHEDULED_DELETION_STATUS_VALUES = [
  'pending',
  'cancelled',
  'completed',
] as const;

export const SCHEDULED_PAYMENT_STATUS_VALUES = [
  'active',
  'paused',
  'cancelled',
  'completed',
  'failed',
] as const;

export const PaymentStatusSchema = z.enum(PAYMENT_STATUS_VALUES);
export const RefundStatusSchema = z.enum(REFUND_STATUS_VALUES);
export const TipStatusSchema = z.enum(TIP_STATUS_VALUES);
export const PayoutStatusSchema = z.enum(PAYOUT_STATUS_VALUES);
export const WebhookEventStatusSchema = z.enum(WEBHOOK_EVENT_STATUS_VALUES);
export const VerificationRequestStatusSchema = z.enum(VERIFICATION_REQUEST_STATUS_VALUES);
export const ReferralStatusSchema = z.enum(REFERRAL_STATUS_VALUES);
export const ReferralCommissionStatusSchema = z.enum(REFERRAL_COMMISSION_STATUS_VALUES);
export const TipMediaStatusSchema = z.enum(TIP_MEDIA_STATUS_VALUES);
export const TipMediaProcessingStatusSchema = z.enum(TIP_MEDIA_PROCESSING_STATUS_VALUES);
export const ReportStatusSchema = z.enum(REPORT_STATUS_VALUES);
export const DisputeStatusSchema = ReportStatusSchema;
export const ReportAppealStatusSchema = z.enum(REPORT_APPEAL_STATUS_VALUES);
export const TeamMemberStatusSchema = z.enum(TEAM_MEMBER_STATUS_VALUES);
export const TeamPayoutStatusSchema = z.enum(TEAM_PAYOUT_STATUS_VALUES);
export const SubscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUS_VALUES);
export const ChargeStatusSchema = z.enum(CHARGE_STATUS_VALUES);
export const ScheduledDeletionStatusSchema = z.enum(SCHEDULED_DELETION_STATUS_VALUES);
export const ScheduledPaymentStatusSchema = z.enum(SCHEDULED_PAYMENT_STATUS_VALUES);

export type PaymentStatusValue = z.infer<typeof PaymentStatusSchema>;
export type RefundStatusValue = z.infer<typeof RefundStatusSchema>;
export type TipStatusValue = z.infer<typeof TipStatusSchema>;
export type PayoutStatusValue = z.infer<typeof PayoutStatusSchema>;
export type WebhookEventStatusValue = z.infer<typeof WebhookEventStatusSchema>;
export type VerificationRequestStatusValue = z.infer<typeof VerificationRequestStatusSchema>;
export type ReferralStatusValue = z.infer<typeof ReferralStatusSchema>;
export type ReferralCommissionStatusValue = z.infer<typeof ReferralCommissionStatusSchema>;
export type TipMediaStatusValue = z.infer<typeof TipMediaStatusSchema>;
export type TipMediaProcessingStatusValue = z.infer<typeof TipMediaProcessingStatusSchema>;
export type ReportStatusValue = z.infer<typeof ReportStatusSchema>;
export type ReportAppealStatusValue = z.infer<typeof ReportAppealStatusSchema>;
export type TeamMemberStatusValue = z.infer<typeof TeamMemberStatusSchema>;
export type TeamPayoutStatusValue = z.infer<typeof TeamPayoutStatusSchema>;
export type SubscriptionStatusValue = z.infer<typeof SubscriptionStatusSchema>;
export type ChargeStatusValue = z.infer<typeof ChargeStatusSchema>;
export type ScheduledDeletionStatusValue = z.infer<typeof ScheduledDeletionStatusSchema>;
export type ScheduledPaymentStatusValue = z.infer<typeof ScheduledPaymentStatusSchema>;

export const STATUS_ENUM_SCHEMAS = {
  paymentStatus: PaymentStatusSchema,
  refundStatus: RefundStatusSchema,
  tipStatus: TipStatusSchema,
  payoutStatus: PayoutStatusSchema,
  webhookEventStatus: WebhookEventStatusSchema,
  verificationRequestStatus: VerificationRequestStatusSchema,
  referralStatus: ReferralStatusSchema,
  referralCommissionStatus: ReferralCommissionStatusSchema,
  tipMediaStatus: TipMediaStatusSchema,
  tipMediaProcessingStatus: TipMediaProcessingStatusSchema,
  reportStatus: ReportStatusSchema,
  disputeStatus: DisputeStatusSchema,
  reportAppealStatus: ReportAppealStatusSchema,
  teamMemberStatus: TeamMemberStatusSchema,
  teamPayoutStatus: TeamPayoutStatusSchema,
  subscriptionStatus: SubscriptionStatusSchema,
  chargeStatus: ChargeStatusSchema,
  scheduledDeletionStatus: ScheduledDeletionStatusSchema,
  scheduledPaymentStatus: ScheduledPaymentStatusSchema,
} as const;

export type EnumValidationResult<T extends string> =
  | { ok: true; value: T }
  | { ok: false; error: ApiErrorResponse };

/**
 * Validate a status value against a Zod enum schema, returning a structured
 * VALIDATION_ERROR payload when invalid.
 */
export function validateStatusEnum<T extends [string, ...string[]]>(
  schema: z.ZodEnum<T>,
  value: unknown,
  fieldName = 'status'
): EnumValidationResult<T[number]> {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }
  const allowed = schema.options.join(', ');
  return {
    ok: false,
    error: formatError(
      `${fieldName} must be one of: ${allowed}`,
      ErrorCodes.VALIDATION_ERROR,
      { field: fieldName, allowed: [...schema.options] }
    ),
  };
}

/**
 * Parse a status value with `validateStatusEnum` and send a 400 Bad Request
 * response if validation fails. Returns `null` when a 400 response was sent.
 */
export function parseStatusOrReply<T extends [string, ...string[]]>(
  reply: FastifyReply,
  schema: z.ZodEnum<T>,
  value: unknown,
  fieldName = 'status'
): T[number] | null {
  const result = validateStatusEnum(schema, value, fieldName);
  if (result.ok === false) {
    reply.status(400).send(result.error);
    return null;
  }
  return result.value;
}
