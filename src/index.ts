import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { logger } from './utils/logger';
import { DEFAULT_BODY_LIMIT_BYTES } from './config/body-limit';
import { creatorDiscoveryRoutes } from './routes/creators-discover';
import { webhookRoutes } from './routes/webhooks-incoming';
import { assetsRoutes } from './routes/assets';
import { refundRoutes } from './routes/refunds';
import { emailChangeRoutes } from './routes/email-change';

const app = Fastify({
  logger: true,
  bodyLimit: DEFAULT_BODY_LIMIT_BYTES,
});

app.setErrorHandler((error, _request, reply) => {
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return reply.status(413).send({
      error: 'PAYLOAD_TOO_LARGE',
      message: 'The request payload is too large',
    });
  }
  return reply.status(error.statusCode && error.statusCode >= 400 ? error.statusCode : 500).send({
    error: error.message,
  });
});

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

// Public creator discovery feed
app.register(creatorDiscoveryRoutes(new PrismaClient()));
app.register(webhookRoutes(new PrismaClient()));
app.register(assetsRoutes(new PrismaClient()));
app.register(refundRoutes(new PrismaClient()));
app.register(emailChangeRoutes(new PrismaClient()));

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
