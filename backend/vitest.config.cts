import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json'],
      include: ['api/src/**/*.ts'],
      exclude: [
        'api/src/main.ts',
        'api/src/database/migration/runner.ts',
        'api/src/database/migration/status.ts',
        'api/src/database/migration/validate.ts',
        'api/src/database/seed/runner.ts',
      ],
      thresholds: {
        statements: 70,
        branches: 55,
        functions: 70,
        lines: 70,
      },
    },
  },
});
