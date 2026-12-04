import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/helpers.ts'],
    // comparten la misma base, van en serie
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
