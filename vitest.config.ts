import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  test: {
    include: ['src/**/*.test.ts', 'web/src/**/*.test.{ts,tsx}', 'extension/**/*.test.ts'],
    environmentMatchGlobs: [['web/**', 'jsdom'], ['extension/**', 'jsdom']],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'web/src/**/*.{ts,tsx}', 'extension/src/**/*.ts'],
      exclude: ['**/*.test.*', '**/*.d.ts', 'src/core/types.ts', 'src/core/ports.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: 'reports/coverage',
    },
  },
});
