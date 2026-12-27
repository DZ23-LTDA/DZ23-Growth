import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';

import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';

import type { SchedulerLeaseHandle, SchedulerLeaseStore } from '../api/src/scheduling/index.js';

class MemorySchedulerLeaseStore implements SchedulerLeaseStore {
  now = new Date('2026-07-30T12:00:00.000Z');
  renewCalls = 0;
  private leases = new Map<string, SchedulerLeaseHandle>();
  private fences = new Map<string, bigint>();

  async claim(key: string, holderId: string, leaseMs: number): Promise<SchedulerLeaseHandle | undefined> {
    const current = this.leases.get(key);
    if (current && current.expiresAt.getTime() > this.now.getTime()) return undefined;
    const fencingToken = (this.fences.get(key) ?? 0n) + 1n;
    this.fences.set(key, fencingToken);
    const handle = { key, holderId, fencingToken: fencingToken.toString(), expiresAt: new Date(this.now.getTime() + leaseMs) };
    this.leases.set(key, handle);
    return handle;
  }

  async release(handle: SchedulerLeaseHandle): Promise<boolean> {
    const current = this.leases.get(handle.key);
    if (!current || current.holderId !== handle.holderId || current.fencingToken !== handle.fencingToken) return false;
    current.expiresAt = new Date(this.now);
    return true;
  }

  async renew(handle: SchedulerLeaseHandle, leaseMs: number): Promise<boolean> {
    this.renewCalls += 1;
    const current = this.leases.get(handle.key);
    if (!current || current.holderId !== handle.holderId || current.fencingToken !== handle.fencingToken || current.expiresAt.getTime() <= this.now.getTime()) return false;
    current.expiresAt = new Date(this.now.getTime() + leaseMs);
    return true;
  }

  advance(milliseconds: number): void {
    this.now = new Date(this.now.getTime() + milliseconds);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('distributed scheduler lease', () => {
  it('allows only one replica and reclaims an expired lease with a higher fencing token', async () => {
    const store = new MemorySchedulerLeaseStore();
    const replicaA = new SchedulerLeaseCoordinator(store, 1_000, 'replica-a', () => store.now.getTime());
    const replicaB = new SchedulerLeaseCoordinator(store, 1_000, 'replica-b', () => store.now.getTime());
    const firstGate = deferred();
    const reclaimedGate = deferred();
    let firstStarted = false;
    let reclaimedFence = '';

    const firstRun = replicaA.run('automation-scheduler', async () => {
      firstStarted = true;
      await firstGate.promise;
      return 'first';
    });
    await Promise.resolve();
    expect(firstStarted).toBe(true);
    await expect(replicaB.run('automation-scheduler', async () => 'duplicate')).resolves.toEqual({ acquired: false });

    store.advance(1_001);
    const reclaimedRun = replicaB.run('automation-scheduler', async (handle) => {
      reclaimedFence = handle.fencingToken;
      await reclaimedGate.promise;
      return 'reclaimed';
    });
    await Promise.resolve();
    expect(reclaimedFence).toBe('2');

    firstGate.resolve();
    await expect(firstRun).resolves.toEqual({ acquired: true, value: 'first' });
    await expect(replicaA.run('automation-scheduler', async () => 'stale-release-broke-fence')).resolves.toEqual({ acquired: false });

    reclaimedGate.resolve();
    await expect(reclaimedRun).resolves.toEqual({ acquired: true, value: 'reclaimed' });
    await expect(replicaA.run('automation-scheduler', async (handle) => handle.fencingToken)).resolves.toEqual({ acquired: true, value: '3' });
  });

  it('renews ownership at checkpoints before the lease expires', async () => {
    const store = new MemorySchedulerLeaseStore();
    const replicaA = new SchedulerLeaseCoordinator(store, 1_000, 'replica-a', () => store.now.getTime());
    const replicaB = new SchedulerLeaseCoordinator(store, 1_000, 'replica-b', () => store.now.getTime());
    const gate = deferred();
    const checkpointCompleted = deferred();

    const firstRun = replicaA.run('gym-collection-scheduler', async (lease) => {
      store.advance(900);
      await lease.checkpoint();
      checkpointCompleted.resolve();
      await gate.promise;
    });
    await checkpointCompleted.promise;
    store.advance(200);
    await expect(replicaB.run('gym-collection-scheduler', async () => undefined)).resolves.toEqual({ acquired: false });
    gate.resolve();
    await expect(firstRun).resolves.toEqual({ acquired: true, value: undefined });
  });

  it('coalesces frequent checkpoints and renews only after the threshold', async () => {
    const store = new MemorySchedulerLeaseStore();
    const coordinator = new SchedulerLeaseCoordinator(store, 900, 'replica-a', () => store.now.getTime());
    await coordinator.run('automation-scheduler', async (lease) => {
      await lease.checkpoint();
      await lease.checkpoint();
      expect(store.renewCalls).toBe(0);
      store.advance(301);
      await lease.checkpoint();
      expect(store.renewCalls).toBe(1);
      await lease.checkpoint();
      expect(store.renewCalls).toBe(1);
    });
  });

  it('a lease da rotina vale no lugar da lease do programa, e se renova na proporção dela', async () => {
    const store = new MemorySchedulerLeaseStore();
    const replicaA = new SchedulerLeaseCoordinator(store, 600_000, 'replica-a', () => store.now.getTime());
    const replicaB = new SchedulerLeaseCoordinator(store, 600_000, 'replica-b', () => store.now.getTime());
    const [renewed, never] = [deferred(), deferred()];
    void replicaA.run('envios', async (lease) => {
      store.advance(21_000);
      await lease.checkpoint();
      renewed.resolve();
      await never.promise;
    }, 60_000);
    await renewed.promise;
    expect(store.renewCalls).toBe(1);
    store.advance(59_000);
    await expect(replicaB.run('envios', async () => 'cedo')).resolves.toEqual({ acquired: false });
    // A instância caiu: passado o minuto dela, a outra assume, e não depois de 10.
    store.advance(1_001);
    await expect(replicaB.run('envios', async () => 'assumiu')).resolves.toEqual({ acquired: true, value: 'assumiu' });
    never.resolve();
  });

  it('keeps the lease table in the single database baseline', async () => {
    const baseline = await readFile(new URL('../api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql', import.meta.url), 'utf8');
    expect(baseline).toMatch(/^CREATE TABLE public\.scheduler_leases \(/mu);
  });
});
