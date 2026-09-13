import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // Every suite drives the same real git checkout at .rescue-workspace/. Running files in
    // parallel means one run's `git checkout` lands in the middle of another's test execution,
    // so files are serialized. Slower, but the tests exercise the real workspace rather than a
    // per-test copy of it, which is the point.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
});
