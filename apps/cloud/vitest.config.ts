import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * the shell's tests: component + page wiring, in jsdom. the @ alias
 * mirrors tsconfig so test imports resolve exactly like app imports.
 * run with `npm test` (vitest run -- single pass, CI-shaped).
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  test: {
    // globals on: @testing-library/react hooks its per-test cleanup
    // (unmount) into the global afterEach -- without it, renders from
    // one test leak into the next and queries find duplicates.
    globals: true,
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
