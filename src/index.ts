import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { logger } from './utils/logger';
import { getRequestBodyLimitBytes, registerBodyLimitErrorHandler } from './lib/body-limit';
import { creatorDiscoveryRoutes } from './routes/creators-discover';
import { webhookRoutes } from './routes/webhooks-incoming';
import { assetsRoutes } from './routes/assets';
import { refundRoutes } from './routes/refunds';
import { emailChangeRoutes } from './routes/email-change';
import { teamRoutes } from './routes/teams';
import { auditContextHook, createAuditedClient } from './lib/audit-log';
import { auditLogRoutes } from './routes/audit-log';
import { auditActorHook } from './utils/actor';
import { creatorOperationsRoutes } from './routes/creator-operations';
import {
  cacheRequestHook,
  cacheSendHook,
  idempotencyHook,
  platformRoutes,
  walletFlagGuard,
} from './routes/platform';
import {
  profilingOnRequestHook,
  profilingOnResponseHook,
  profilingRoutes,
} from './routes/profiling';

const app = Fastify({
  logger: true,
  bodyLimit: getRequestBodyLimitBytes(),
});

registerBodyLimitErrorHandler(app);

// Health check route
app.get('/health', async () => {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  };
});

// Readiness probe
app.get('/readiness', async () => {
  return {
    status: 'ready',
    timestamp: new Date().toISOString(),
  };
});

const prisma = createAuditedClient(new PrismaClient());
app.addHook('onRequest', auditContextHook);
app.addHook('preHandler', auditActorHook(prisma));

// Platform hooks: endpoint profiling, TTL cache, tip idempotency, and wallet flag enforcement.
app.addHook('onRequest', profilingOnRequestHook());
app.addHook('preHandler', cacheRequestHook);
app.addHook('preHandler', idempotencyHook(prisma));
app.addHook('preHandler', walletFlagGuard(prisma));
app.addHook('onSend', cacheSendHook);
app.addHook('onResponse', profilingOnResponseHook());

// Public creator discovery feed
app.register(creatorDiscoveryRoutes(prisma));
app.register(webhookRoutes(prisma));
app.register(assetsRoutes(prisma));
app.register(refundRoutes(prisma));
app.register(emailChangeRoutes(prisma));
app.register(teamRoutes(prisma));
app.register(creatorOperationsRoutes(prisma));
app.register(auditLogRoutes(prisma));
app.register(platformRoutes(prisma));
app.register(profilingRoutes(prisma));

// Start server
const start = async () => {
  try {
    const port = parseInt(process.env.PORT || '3000', 10);
    await app.listen({ port, host: '0.0.0.0' });
    logger.info(`Server running on http://0.0.0.0:${port}`);
  } catch (err) {
    logger.error(err);
    process.exit(1);
  }
};

start();

export default app;
