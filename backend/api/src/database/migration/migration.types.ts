export type MigrationLedgerStatus = 'applied' | 'failed';

export type AppliedMigration = {
  filename: string;
  checksum: string;
  appliedAt: string;
  executionTimeMs: number;
  status: MigrationLedgerStatus;
  error: string | null;
};

export type MigrationRunItem = {
  filename: string;
  checksum: string;
  status: 'applied' | 'skipped' | 'failed';
  executionTimeMs: number;
  error?: string;
};

export type MigrationStatus = {
  directory: string;
  pending: number;
  applied: number;
  total: number;
  migrations: string[];
  pendingMigrations?: string[];
  appliedMigrations?: string[];
  results?: MigrationRunItem[];
  error?: string;
};

export type MigrationValidationResult = {
  valid: boolean;
  directory: string;
  migrationCount: number;
  errors: string[];
};
