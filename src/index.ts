import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { config } from './config/env';
import { graphqlPlugin } from './graphql';
import { logger } from './utils/logger';
import { healthRoutes } from './routes/health';
import { getRequestBodyLimitBytes, registerBodyLimitErrorHandler } from './lib/body-limit';
import { corsPlugin } from './lib/cors';
import { creatorDiscoveryRoutes } from './routes/creators-discover';
import { webhookRoutes } from './routes/webhooks-incoming';
import { assetsRoutes } from './routes/assets';
import { refundRoutes } from './routes/refunds';
import { disputesRoutes } from './routes/disputes';
import { emailChangeRoutes } from './routes/email-change';
import { teamRoutes } from './routes/teams';
import { creatorOperationsRoutes } from './routes/creator-operations';
import { adminJobRoutes } from './routes/admin-jobs';
import { invoiceRoutes } from './routes/invoices';
import { tipsRoutes } from './routes/tips';
import { meRoutes } from './routes/me';
import { creatorRegistrationRoutes } from './routes/creators-register';
import { authRoutes } from './routes/auth';
import { settingsRoutes } from './routes/settings';
import { developerRoutes } from './routes/developers';
import { taxRoutes } from './routes/tax';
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
import { installSensitiveQueryAudit } from './lib/sensitive-query-audit';
import { initializeCronJobs } from './lib/cron-jobs';
import { installDatabaseCircuitBreaker } from './lib/database-circuit-breaker';
import { installRequestId, requestIdGenReqId } from './plugins/request-id';
import { installRequestLogging } from './plugins/request-logging';
import { apiKeyUsageTracking } from './lib/api-usage';

const app = Fastify({
  logger: true,
  // Access logs come from installRequestLogging below: one structured entry
  // per request, health checks excluded, sensitive body fields redacted.
  disableRequestLogging: true,
  bodyLimit: getRequestBodyLimitBytes(),
  genReqId: requestIdGenReqId,
});

registerBodyLimitErrorHandler(app);
installRequestId(app);
installRequestLogging(app);
app.register(corsPlugin);

// Health, readiness and liveness probes
app.register(healthRoutes());

const prisma = new PrismaClient();
installSensitiveQueryAudit(prisma);
installDatabaseCircuitBreaker(prisma);

// Platform hooks: endpoint profiling, TTL cache, tip idempotency, wallet flag
// enforcement, and per-API-key usage attribution for the developer dashboard.
const usageTracking = apiKeyUsageTracking(prisma);
app.addHook('onRequest', profilingOnRequestHook());
app.addHook('onRequest', usageTracking.onRequest);
app.addHook('preHandler', cacheRequestHook);
app.addHook('preHandler', idempotencyHook(prisma));
app.addHook('preHandler', walletFlagGuard(prisma));
app.addHook('onSend', cacheSendHook);
app.addHook('onResponse', profilingOnResponseHook());
app.addHook('onResponse', usageTracking.onResponse);

// Public creator discovery feed
const createAuditedPrismaClient = (): PrismaClient => {
  const client = new PrismaClient();
  installSensitiveQueryAudit(client);
  installDatabaseCircuitBreaker(client);
  return client;
};

app.register(creatorDiscoveryRoutes(createAuditedPrismaClient()));
app.register(webhookRoutes(createAuditedPrismaClient()));
app.register(assetsRoutes(createAuditedPrismaClient()));
app.register(refundRoutes(createAuditedPrismaClient()));
app.register(disputesRoutes(createAuditedPrismaClient()));
app.register(emailChangeRoutes(createAuditedPrismaClient()));
app.register(teamRoutes(createAuditedPrismaClient()));
app.register(creatorOperationsRoutes(createAuditedPrismaClient()));
app.register(adminJobRoutes(prisma));
app.register(invoiceRoutes(createAuditedPrismaClient()));
app.register(authRoutes(createAuditedPrismaClient()));
app.register(settingsRoutes(createAuditedPrismaClient()));
app.register(developerRoutes(createAuditedPrismaClient()));
app.register(taxRoutes(createAuditedPrismaClient()));
app.register(platformRoutes(prisma));
app.register(profilingRoutes(prisma));

// Start server
const start = async () => {
  try {
    await initializeCronJobs(prisma);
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