import { describe, expect, it } from 'vitest';

import { vi } from 'vitest';

import {
  deriveWorkspaceAutomationEvent,
  publishWorkspaceAutomationEvent,
} from '../api/src/routes/workspace-records/workspace-records.handlers.js';

import type { FastifyInstance } from 'fastify';

describe('workspace automation event bridge', () => {
  it('publishes contact.created only after a persisted contact is created', () => {
    expect(deriveWorkspaceAutomationEvent({
      resource: 'contacts',
      operation: 'create',
      record: { id: 'contact-1', name: 'Cliente' },
    })).toEqual({ event: 'contact.created', entityId: 'contact-1' });
  });

  it('publishes deal.won only on the transition into the won stage', () => {
    expect(deriveWorkspaceAutomationEvent({
      resource: 'deals',
      operation: 'update',
      previous: { id: 'deal-1', columnId: 'proposal' },
      record: { id: 'deal-1', columnId: 'won', columnTitle: 'Fechado ganho' },
    })).toEqual({ event: 'deal.won', entityId: 'deal-1' });

    expect(deriveWorkspaceAutomationEvent({
      resource: 'deals',
      operation: 'update',
      previous: { id: 'deal-1', columnId: 'won' },
      record: { id: 'deal-1', columnId: 'won', notes: 'Atualizado' },
    })).toBeUndefined();
  });

  it('does not invent events for unrelated records or updates', () => {
    expect(deriveWorkspaceAutomationEvent({
      resource: 'contacts',
      operation: 'update',
      previous: { id: 'contact-1', name: 'Antes' },
      record: { id: 'contact-1', name: 'Depois' },
    })).toBeUndefined();
    expect(deriveWorkspaceAutomationEvent({
      resource: 'tasks',
      operation: 'create',
      record: { id: 'task-1', title: 'Tarefa' },
    })).toBeUndefined();
  });

  it('publishes inventory.low_stock only when a product crosses its configured minimum', () => {
    expect(deriveWorkspaceAutomationEvent({
      resource: 'products',
      operation: 'update',
      previous: { id: 'product-1', stock: 8, minStock: 5 },
      record: { id: 'product-1', stock: 5, minStock: 5 },
    })).toEqual({ event: 'inventory.low_stock', entityId: 'product-1' });

    expect(deriveWorkspaceAutomationEvent({
      resource: 'products',
      operation: 'update',
      previous: { id: 'product-1', stock: 5, minStock: 5 },
      record: { id: 'product-1', stock: 4, minStock: 5 },
    })).toBeUndefined();

    expect(deriveWorkspaceAutomationEvent({
      resource: 'products',
      operation: 'create',
      record: { id: 'product-2', stock: 2, minimumStock: 3 },
    })).toEqual({ event: 'inventory.low_stock', entityId: 'product-2' });
  });

  it('dispatches the derived event with a stable tenant-scoped command', async () => {
    const executeEvent = vi.fn().mockResolvedValue({
      event: 'contact.created',
      duplicate: false,
      matchedRules: 1,
      successfulRuns: 1,
      failedRuns: 0,
    });
    const app = {
      automation: { executeEvent },
      log: { error: vi.fn() },
    } as unknown as FastifyInstance;

    await publishWorkspaceAutomationEvent(app, {
      scope: { tenantId: 'tenant-1', companyId: 'company-1' },
      resource: 'contacts',
      operation: 'create',
      record: { id: 'contact-1', name: 'Cliente' },
      actorId: 'user-1',
      requestId: 'request-1',
    });

    expect(executeEvent).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', companyId: 'company-1' },
      {
        event: 'contact.created',
        idempotencyKey: 'workspace:contact.created:contact-1',
        payload: { entityId: 'contact-1' },
        actorId: 'user-1',
      },
    );
  });
});
