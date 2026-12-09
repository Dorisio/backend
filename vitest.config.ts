import { defineConfig } from 'vitest/config';
import dotenv from 'dotenv';

dotenv.config({ path: 'env/.env.test' });

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: [
      'src/**/*.test.ts',
      'src/**/__tests__/**/*.test.ts',
      'prisma/**/__tests__/**/*.test.ts',
    ],
    exclude: ['node_modules', 'dist'],
    testTimeout: 30000,
    hookTimeout: 30000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'src/**/*.test.ts', 'src/**/__tests__/**'],
    },
  },
});
