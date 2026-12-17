import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

export function assetsRoutes(prisma: Pick<PrismaClient, 'stellarAsset'>) {
  return async (app: FastifyInstance) => {
    app.get('/api/v1/assets', async () => {
      const assets = await prisma.stellarAsset.findMany({
        where: { enabled: true },
        orderBy: [{ priority: 'desc' }, { code: 'asc' }],
        select: {
          id: true,
          code: true,
          issuer: true,
          name: true,
          decimals: true,
          priority: true,
          feeBps: true,
        },
      });
      return { data: assets };
    });
  };
}
