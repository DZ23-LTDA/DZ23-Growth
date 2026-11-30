export type DatabaseProvider = 'drizzle';

export const databaseFoundation = {
  provider: 'drizzle' satisfies DatabaseProvider,
  status: 'not-configured',
} as const;
