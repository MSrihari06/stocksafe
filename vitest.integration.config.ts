import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@stocksafe/common': path.resolve(rootDir, 'packages/common/src/index.ts'),
      '@stocksafe/events': path.resolve(rootDir, 'packages/events/src/index.ts'),
    },
  },
  test: {
    include: [
      'packages/*/test/**/*.integration.test.ts',
      'services/*/test/**/*.integration.test.ts',
      'tests/**/*.integration.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
    globals: false,
    testTimeout: 15000,
    hookTimeout: 15000,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
