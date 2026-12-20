import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  CHARGE_STATUS_VALUES,
  ChargeStatusSchema,
  DisputeStatusSchema,
  PAYOUT_STATUS_VALUES,
  PAYMENT_STATUS_VALUES,
  PayoutStatusSchema,
  PaymentStatusSchema,
  REFERRAL_COMMISSION_STATUS_VALUES,
  REFERRAL_STATUS_VALUES,
  REFUND_STATUS_VALUES,
  REPORT_APPEAL_STATUS_VALUES,
  REPORT_STATUS_VALUES,
  ReferralCommissionStatusSchema,
  ReferralStatusSchema,
  RefundStatusSchema,
  ReportAppealStatusSchema,
  ReportStatusSchema,
  SCHEDULED_DELETION_STATUS_VALUES,
  SCHEDULED_PAYMENT_STATUS_VALUES,
  STATUS_ENUM_SCHEMAS,
  SUBSCRIPTION_STATUS_VALUES,
  ScheduledDeletionStatusSchema,
  ScheduledPaymentStatusSchema,
  SubscriptionStatusSchema,
  TEAM_MEMBER_STATUS_VALUES,
  TEAM_PAYOUT_STATUS_VALUES,
  TIP_MEDIA_PROCESSING_STATUS_VALUES,
  TIP_MEDIA_STATUS_VALUES,
  TIP_STATUS_VALUES,
  TeamMemberStatusSchema,
  TeamPayoutStatusSchema,
  TipMediaProcessingStatusSchema,
  TipMediaStatusSchema,
  TipStatusSchema,
  VERIFICATION_REQUEST_STATUS_VALUES,
  VerificationRequestStatusSchema,
  WEBHOOK_EVENT_STATUS_VALUES,
  WebhookEventStatusSchema,
  parseStatusOrReply,
  validateStatusEnum,
} from './status-enums';
import { refundRoutes } from '../routes/refunds';
import { ErrorCodes } from '../utils/errors';

describe('Status enum validation (issue #318)', () => {
  const enumCases = [
    { name: 'PaymentStatus', schema: PaymentStatusSchema, values: PAYMENT_STATUS_VALUES },
    { name: 'DisputeStatus', schema: DisputeStatusSchema, values: REPORT_STATUS_VALUES },
    { name: 'RefundStatus', schema: RefundStatusSchema, values: REFUND_STATUS_VALUES },
    { name: 'TipStatus', schema: TipStatusSchema, values: TIP_STATUS_VALUES },
    { name: 'PayoutStatus', schema: PayoutStatusSchema, values: PAYOUT_STATUS_VALUES },
    { name: 'WebhookEventStatus', schema: WebhookEventStatusSchema, values: WEBHOOK_EVENT_STATUS_VALUES },
    { name: 'VerificationRequestStatus', schema: VerificationRequestStatusSchema, values: VERIFICATION_REQUEST_STATUS_VALUES },
    { name: 'ReferralStatus', schema: ReferralStatusSchema, values: REFERRAL_STATUS_VALUES },
    { name: 'ReferralCommissionStatus', schema: ReferralCommissionStatusSchema, values: REFERRAL_COMMISSION_STATUS_VALUES },
    { name: 'TipMediaStatus', schema: TipMediaStatusSchema, values: TIP_MEDIA_STATUS_VALUES },
    { name: 'TipMediaProcessingStatus', schema: TipMediaProcessingStatusSchema, values: TIP_MEDIA_PROCESSING_STATUS_VALUES },
    { name: 'ReportStatus', schema: ReportStatusSchema, values: REPORT_STATUS_VALUES },
    { name: 'ReportAppealStatus', schema: ReportAppealStatusSchema, values: REPORT_APPEAL_STATUS_VALUES },
    { name: 'TeamMemberStatus', schema: TeamMemberStatusSchema, values: TEAM_MEMBER_STATUS_VALUES },
    { name: 'TeamPayoutStatus', schema: TeamPayoutStatusSchema, values: TEAM_PAYOUT_STATUS_VALUES },
    { name: 'SubscriptionStatus', schema: SubscriptionStatusSchema, values: SUBSCRIPTION_STATUS_VALUES },
    { name: 'ChargeStatus', schema: ChargeStatusSchema, values: CHARGE_STATUS_VALUES },
    { name: 'ScheduledDeletionStatus', schema: ScheduledDeletionStatusSchema, values: SCHEDULED_DELETION_STATUS_VALUES },
    { name: 'ScheduledPaymentStatus', schema: ScheduledPaymentStatusSchema, values: SCHEDULED_PAYMENT_STATUS_VALUES },
  ] as const;

  it.each(enumCases)('validates all values for $name and rejects invalid ones', ({ schema, values }) => {
    for (const val of values) {
      expect(schema.safeParse(val).success).toBe(true);
    }
    expect(schema.safeParse('invalid_enum_value').success).toBe(false);
    expect(schema.safeParse('').success).toBe(false);
    expect(schema.safeParse(123).success).toBe(false);
    expect(schema.safeParse(null).success).toBe(false);
  });

  it('registers all status enum schemas consistently', () => {
    expect(Object.keys(STATUS_ENUM_SCHEMAS)).toHaveLength(19);
    expect(STATUS_ENUM_SCHEMAS.paymentStatus.safeParse('disputed').success).toBe(true);
    expect(STATUS_ENUM_SCHEMAS.paymentStatus.safeParse('bogus').success).toBe(false);
  });

  it('returns structured VALIDATION_ERROR from validateStatusEnum on invalid input', () => {
    const valid = validateStatusEnum(PaymentStatusSchema, 'succeeded', 'paymentStatus');
    expect(valid).toEqual({ ok: true, value: 'succeeded' });

    const invalid = validateStatusEnum(PaymentStatusSchema, 'unknown_status', 'paymentStatus');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.success).toBe(false);
      expect(invalid.error.error.code).toBe(ErrorCodes.VALIDATION_ERROR);
      expect(invalid.error.error.message).toContain('paymentStatus must be one of:');
    }
  });

  it('returns 400 Bad Request via parseStatusOrReply when invalid enum value is provided', async () => {
    const app = Fastify();
    app.post('/test/status', async (request, reply) => {
      const body = request.body as { paymentStatus?: unknown; disputeStatus?: unknown };
      const paymentStatus = parseStatusOrReply(reply, PaymentStatusSchema, body.paymentStatus, 'paymentStatus');
      if (!paymentStatus) return reply;
      const disputeStatus = parseStatusOrReply(reply, DisputeStatusSchema, body.disputeStatus, 'disputeStatus');
      if (!disputeStatus) return reply;
      return { paymentStatus, disputeStatus };
    });

    const badPayment = await app.inject({
      method: 'POST',
      url: '/test/status',
      payload: { paymentStatus: 'not_a_status', disputeStatus: 'reported' },
    });
    expect(badPayment.statusCode).toBe(400);
    expect(badPayment.json().error.code).toBe(ErrorCodes.VALIDATION_ERROR);

    const badDispute = await app.inject({
      method: 'POST',
      url: '/test/status',
      payload: { paymentStatus: 'disputed', disputeStatus: 'bogus_dispute' },
    });
    expect(badDispute.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'POST',
      url: '/test/status',
      payload: { paymentStatus: 'disputed', disputeStatus: 'investigating' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ paymentStatus: 'disputed', disputeStatus: 'investigating' });

    await app.close();
  });

  it('returns 400 Bad Request on refund webhook when an invalid status enum is provided', async () => {
    const refunds = [{ id: 'ref-1', paymentId: 'pay-1', providerRef: 're_123', status: 'pending' }];
    const prisma: any = {
      refund: {
        findFirst: async ({ where }: any) => refunds.find((r) => r.providerRef === where.providerRef) ?? null,
        update: async ({ where, data }: any) => {
          const r = refunds.find((item) => item.id === where.id)!;
          Object.assign(r, data);
          return r;
        },
      },
      paymentEvent: {
        create: async ({ data }: any) => data,
      },
    };

    const app = Fastify();
    await app.register(refundRoutes(prisma));

    const badRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/refunds',
      payload: {
        type: 'charge.refund.updated',
        data: { object: { id: 're_123', status: 'invalid_refund_status' } },
      },
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.json().error.code).toBe(ErrorCodes.VALIDATION_ERROR);

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/refunds',
      payload: {
        type: 'charge.refund.updated',
        data: { object: { id: 're_123', status: 'succeeded' } },
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(refunds[0].status).toBe('succeeded');

    await app.close();
  });
});
