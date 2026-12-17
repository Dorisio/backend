import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { logger } from './utils/logger';
import { creatorDiscoveryRoutes } from './routes/creators-discover';

const app = Fastify({
  logger: true,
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
