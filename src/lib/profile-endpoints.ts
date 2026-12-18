import Fastify from 'fastify';
import {
  compareWithBaseline,
  EndpointProfiler,
  loadProfilingTrends,
  saveProfilingSnapshot,
} from './profiling';
import { profilingOnRequestHook, profilingOnResponseHook } from '../routes/profiling';

async function runEndpointProfile(): Promise<void> {
  const iterations = Math.max(10, Number(process.env.PROFILE_ITERATIONS ?? 200));
  const isBaseline = process.argv.includes('--baseline');
  const label = isBaseline ? 'baseline' : 'load-profile';

  const profiler = new EndpointProfiler();
  const app = Fastify();
  app.addHook('onRequest', profilingOnRequestHook());
  app.addHook('onResponse', profilingOnResponseHook(profiler));

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/readiness', async () => ({ status: 'ready' }));
  app.get('/api/v1/assets', async () => ({
    data: [
      { code: 'XLM', issuer: null, decimals: 7 },
      { code: 'USDC', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', decimals: 7 },
    ],
  }));

  const targets = ['/health', '/readiness', '/api/v1/assets'];
  for (let i = 0; i < iterations; i++) {
    for (const url of targets) {
      await app.inject({ method: 'GET', url });
    }
  }

  const summary = profiler.getSummary({ hotPathLimit: 10, p95ThresholdMs: 25 });
  const existingTrends = await loadProfilingTrends();
  const shouldWriteBaseline = isBaseline || existingTrends.baseline === null;
  const saved = await saveProfilingSnapshot(summary, {
    label,
    isBaseline: shouldWriteBaseline,
  });

  const deltas = existingTrends.baseline
    ? compareWithBaseline(existingTrends.baseline.summary, summary)
    : [];

  console.log(
    JSON.stringify(
      {
        iterations,
        snapshotPath: saved.filePath,
        baselinePath: saved.baselinePath,
        hotPaths: summary.hotPaths,
        deltasFromBaseline: deltas,
      },
      null,
      2
    )
  );

  await app.close();
}

runEndpointProfile().catch((err) => {
  console.error('Endpoint profiling failed:', err);
  process.exitCode = 1;
});
