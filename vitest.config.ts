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
      'packages/*/src/**/*.unit.test.ts',
      'services/*/src/**/*.unit.test.ts',
      'tests/**/*.unit.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.integration.test.ts'],
    environment: 'node',
    globals: false,
    restoreMocks: true,
    clearMocks: true,
  },
});
