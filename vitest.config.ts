import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Only our own tests: the repository folder may hold third-party code that must never run.
  test: { include: ['test/**/*.test.ts'], testTimeout: 15_000 },
});
