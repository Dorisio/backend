import { PrismaClient } from '@prisma/client';
import { Horizon, Keypair, Networks } from '@stellar/stellar-sdk';
import { config } from '../../config/env';
import { logger } from '../../utils/logger';
import { redisConnection } from '../stellar-submission-queue';
import { createStellarSubmissionWorker } from '../stellar/submit-transaction';
import {
  createConfirmationQueue,
  createConfirmationWorker,
  scheduleConfirmationPolling,
} from '../stellar/confirmation-poller';
import {
  createWebhookDeliveryQueue,
  createWebhookDeliveryWorker,
  scheduleWebhookDelivery,
} from './webhook-delivery';

const NETWORK_PASSPHRASES = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
  standalone: Networks.STANDALONE,
} as const;

async function main() {
  if (!config.STELLAR_SERVER_SECRET_KEY) {
    throw new Error('STELLAR_SERVER_SECRET_KEY is required to run the Stellar workers');
  }

  const prisma = new PrismaClient();
  const horizon = new Horizon.Server(config.STELLAR_HORIZON_URL, {
    allowHttp: config.STELLAR_NETWORK === 'standalone',
  });
  const connection = redisConnection();

  const submissionWorker = createStellarSubmissionWorker(
    {
      prisma,
      horizon,
      signer: Keypair.fromSecret(config.STELLAR_SERVER_SECRET_KEY),
      networkPassphrase: NETWORK_PASSPHRASES[config.STELLAR_NETWORK],
    },
    connection
  );

  const confirmationQueue = createConfirmationQueue(connection);
  await scheduleConfirmationPolling(
    confirmationQueue,
    config.STELLAR_CONFIRMATION_POLL_INTERVAL_MS
  );
  const confirmationWorker = createConfirmationWorker({ prisma, horizon }, connection);
  const webhookDeliveryQueue = createWebhookDeliveryQueue(connection);
  await scheduleWebhookDelivery(webhookDeliveryQueue, 1_000);
  const webhookDeliveryWorker = createWebhookDeliveryWorker({ prisma }, connection);

  for (const worker of [submissionWorker, confirmationWorker, webhookDeliveryWorker]) {
    worker.on('failed', (job, error) => {
      logger.warn({ queue: worker.name, jobId: job?.id, error: error.message }, 'Job failed');
    });
  }

  const shutdown = async () => {
    await Promise.all([
      submissionWorker.close(),
      confirmationWorker.close(),
      webhookDeliveryWorker.close(),
    ]);
    await confirmationQueue.close();
    await webhookDeliveryQueue.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  logger.info('Stellar workers started');
}

main().catch((error) => {
  logger.error(error);
  process.exit(1);
});
