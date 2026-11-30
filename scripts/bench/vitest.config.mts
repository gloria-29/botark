import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { rendererAlias } from '../../vite.shared.mts'

export default defineConfig({
  resolve: {
    alias: {
      ...rendererAlias,
      '@main': resolve('src/main')
    }
  },
  test: {
    include: ['scripts/bench/**/*.bench.test.{ts,tsx}'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})
