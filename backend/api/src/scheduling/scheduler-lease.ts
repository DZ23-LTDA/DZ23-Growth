import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../database/index.js';

export type SchedulerLeaseHandle = {
  key: string;
  holderId: string;
  fencingToken: string;
  expiresAt: Date;
};

export type SchedulerLeaseStore = {
  claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined>;
  renew(handle: SchedulerLeaseHandle, leaseMs: number): Promise<boolean>;
  release(handle: SchedulerLeaseHandle): Promise<boolean>;
};

export type SchedulerLeaseExecution = SchedulerLeaseHandle & {
  checkpoint(): Promise<void>;
};

export class PostgresSchedulerLeaseStore implements SchedulerLeaseStore {
  constructor(private readonly database: DatabaseService) {}

  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const result = await this.database.getClient().execute(sql`
      INSERT INTO scheduler_leases (lease_key, holder_id, fencing_token, expires_at, updated_at)
      VALUES (${key}, ${holderId}, 1, clock_timestamp() + (${leaseMs} * interval '1 millisecond'), clock_timestamp())
      ON CONFLICT (lease_key) DO UPDATE
      SET holder_id = EXCLUDED.holder_id,
          fencing_token = scheduler_leases.fencing_token + 1,
          expires_at = EXCLUDED.expires_at,
          updated_at = clock_timestamp()
      WHERE scheduler_leases.expires_at <= clock_timestamp()
      RETURNING lease_key, holder_id, fencing_token::text, expires_at
    `);
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      key: String(row.lease_key),
      holderId: String(row.holder_id),
      fencingToken: String(row.fencing_token),
      expiresAt: new Date(String(row.expires_at)),
    };
  }

  async release(handle: SchedulerLeaseHandle): Promise<boolean> {
    const result = await this.database.getClient().execute(sql`
      UPDATE scheduler_leases
      SET expires_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE lease_key = ${handle.key}
        AND holder_id = ${handle.holderId}
        AND fencing_token = ${handle.fencingToken}::bigint
      RETURNING lease_key
    `);
    return result.rows.length === 1;
  }

  async renew(handle: SchedulerLeaseHandle, leaseMs: number): Promise<boolean> {
    const result = await this.database.getClient().execute(sql`
      UPDATE scheduler_leases
      SET expires_at = clock_timestamp() + (${leaseMs} * interval '1 millisecond'), updated_at = clock_timestamp()
      WHERE lease_key = ${handle.key}
        AND holder_id = ${handle.holderId}
        AND fencing_token = ${handle.fencingToken}::bigint
        AND expires_at > clock_timestamp()
      RETURNING lease_key
    `);
    return result.rows.length === 1;
  }
}

export class SchedulerLeaseCoordinator {
  private readonly holderId: string;

  constructor(
    private readonly store: SchedulerLeaseStore,
    private readonly leaseMs = 20 * 60_000,
    holderId = randomUUID(),
    private readonly clock: () => number = Date.now,
  ) {
    this.holderId = holderId;
  }

  async run<T>(key: string, task: (lease: SchedulerLeaseExecution) => Promise<T>, leaseMs = this.leaseMs): Promise<{ acquired: false } | { acquired: true; value: T }> {
    const handle = await this.store.claim(key, this.holderId, leaseMs);
    if (!handle) return { acquired: false };
    let lost = false;
    let renewal: Promise<void> | undefined;
    const renewEveryMs = Math.max(10, Math.floor(leaseMs / 3));
    let nextRenewAt = this.clock() + renewEveryMs;
    const renew = async (force = false): Promise<void> => {
      if (lost) return;
      if (!force && this.clock() < nextRenewAt) return;
      if (renewal) return renewal;
      renewal = (async () => {
        try {
          lost = !(await this.store.renew(handle, leaseMs));
          if (!lost) nextRenewAt = this.clock() + renewEveryMs;
        } catch {
          lost = true;
        } finally {
          renewal = undefined;
        }
      })();
      return renewal;
    };
    const heartbeat = setInterval(() => void renew(true), renewEveryMs);
    heartbeat.unref();
    const lease: SchedulerLeaseExecution = {
      ...handle,
      checkpoint: async () => {
        await renew();
        if (lost) throw new Error(`SCHEDULER_LEASE_LOST:${key}`);
      },
    };
    try {
      return { acquired: true, value: await task(lease) };
    } finally {
      clearInterval(heartbeat);
      await this.store.release(handle);
    }
  }
}
