import { Prisma, type PrismaClient } from '@prisma/client';

export const TIP_CONFIRMED_EVENT = 'tip.confirmed';

type TransactionPrisma = Pick<PrismaClient, 'tip' | '$transaction'> &
  Partial<Pick<PrismaClient, 'tipMedia' | 'payout'>>;

export interface SubmittedTip {
  id: string;
  transactionHash: string | null;
  version: number;
  fromUserId: string;
  creatorId: string;
  amount: number;
  assetCode: string;
  assetIssuer: string | null;
}

export class TransactionService {
  constructor(private readonly prisma: TransactionPrisma) {}

  async createTip(data: Prisma.TipUncheckedCreateInput) {
    const [tip] = await this.prisma.$transaction([
      this.prisma.tip.create({ data }),
    ]);
    return tip;
  }

  async createTips(data: Prisma.TipUncheckedCreateInput[]) {
    return this.prisma.$transaction(data.map((entry) => this.prisma.tip.create({ data: entry })));
  }

  async createTipWithMedia(
    data: Prisma.TipUncheckedCreateInput,
    mediaIds: string[]
  ) {
    if (!this.prisma.tipMedia) {
      throw new Error('tipMedia is required for createTipWithMedia');
    }
    return this.prisma.$transaction(async (tx) => {
      const tip = await tx.tip.create({ data });
      if (mediaIds.length > 0) {
        await tx.tipMedia.updateMany({
          where: { id: { in: mediaIds }, userId: data.fromUserId, status: 'ready', tipId: null },
          data: { tipId: tip.id, attachedAt: new Date() },
        });
      }
      return tip;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async createPayout(data: Prisma.PayoutUncheckedCreateInput) {
    const payoutModel = this.prisma.payout;
    if (!payoutModel) {
      throw new Error('payout is required for createPayout');
    }
    const [createdPayout] = await this.prisma.$transaction([
      payoutModel.create({ data }),
    ]);
    return createdPayout;
  }

  async markTipFailed(tipId: string) {
    const [tip] = await this.prisma.$transaction([
      this.prisma.tip.update({ where: { id: tipId }, data: { status: 'failed' } }),
    ]);
    return tip;
  }

  async confirmTip(tip: SubmittedTip, ledger: number, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.tip.updateMany({
        where: { id: tip.id, status: 'processing', version: tip.version },
        data: { status: 'confirmed', version: { increment: 1 } },
      });
      if (count === 0) return false;

      await tx.referral.updateMany({
        where: { refereeId: tip.fromUserId, status: 'pending' },
        data: { status: 'converted', convertedAt: now },
      });

      const webhooks = await tx.webhook.findMany({
        where: {
          creatorId: tip.creatorId,
          active: true,
          events: { has: TIP_CONFIRMED_EVENT },
        },
        select: { id: true },
      });
      if (webhooks.length > 0) {
        const payload = JSON.stringify({
          event: TIP_CONFIRMED_EVENT,
          tipId: tip.id,
          creatorId: tip.creatorId,
          amount: tip.amount,
          assetCode: tip.assetCode,
          assetIssuer: tip.assetIssuer,
          transactionHash: tip.transactionHash,
          ledger,
          confirmedAt: now.toISOString(),
        });
        await tx.webhookEvent.createMany({
          data: webhooks.map((webhook) => ({
            webhookId: webhook.id,
            eventType: TIP_CONFIRMED_EVENT,
            payload,
          })),
        });
      }
      return true;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async failTip(tip: SubmittedTip): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.tip.updateMany({
        where: { id: tip.id, status: 'processing', version: tip.version },
        data: { status: 'failed', version: { increment: 1 } },
      });
      return count > 0;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}
