import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@spndr/core': path.join(root, 'packages/core/src/index.ts'),
      '@spndr/daemon': path.join(root, 'packages/daemon/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'scripts/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.smoke.test.ts'],
    testTimeout: 20_000,
    fileParallelism: false,
  },
});
