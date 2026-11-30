import { describe, expect, it } from 'vitest';

import {
  buildPosOutboxEffectKey,
  buildPosOutboxDiagnostic,
  buildPosInventoryOutboxProcessingPlan,
  computeExpectedCashAmount,
} from '../api/src/pos/index.js';
import { finalizeSaleBodySchema } from '../api/src/routes/pos/index.js';

import type {
  PosCashMovement,
  PosCashRegister,
  PosSale,
} from '../api/src/pos/index.js';

describe('POS core', () => {
  it('computes expected cash from initial amount, cash payments and manual cash movements', () => {
    const register: PosCashRegister = {
      id: 'register-1',
      operator: 'Maria',
      openedAt: '2026-07-14T10:00:00.000Z',
      initialAmount: 100,
      status: 'aberto',
    };
    const sales: PosSale[] = [
      {
        id: 'sale-1',
        registerId: 'register-1',
        items: [],
        discount: 0,
        subtotal: 75,
        total: 75,
        payments: [
          { method: 'dinheiro', amount: 50 },
          { method: 'pix', amount: 25 },
        ],
        createdAt: '2026-07-14T10:10:00.000Z',
        status: 'concluida',
        synced: true,
      },
      {
        id: 'sale-2',
        registerId: 'register-1',
        items: [],
        discount: 0,
        subtotal: 20,
        total: 20,
        payments: [{ method: 'dinheiro', amount: 20 }],
        createdAt: '2026-07-14T10:20:00.000Z',
        status: 'cancelada',
        synced: true,
      },
    ];
    const movements: PosCashMovement[] = [
      {
        id: 'movement-1',
        registerId: 'register-1',
        type: 'suprimento',
        amount: 30,
        operator: 'Maria',
        createdAt: '2026-07-14T10:30:00.000Z',
      },
      {
        id: 'movement-2',
        registerId: 'register-1',
        type: 'sangria',
        amount: 10,
        operator: 'Maria',
        createdAt: '2026-07-14T10:40:00.000Z',
      },
    ];

    expect(computeExpectedCashAmount(register, sales, movements)).toBe(170);
  });

  it('rejects finalize payloads when totals or payments do not match the items', () => {
    const result = finalizeSaleBodySchema.safeParse({
      items: [
        {
          productId: 'product-1',
          name: 'Service',
          unitPrice: 100,
          quantity: 1,
        },
      ],
      payments: [{ method: 'pix', amount: 80 }],
      discount: 0,
      subtotal: 90,
      total: 100,
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('Subtotal does not match sale items.');
    expect(JSON.stringify(result.error?.issues)).toContain('Payments are lower than sale total.');
  });

  it('reports atomic inventory and keeps unavailable finance effects pending', () => {
    const diagnostic = buildPosOutboxDiagnostic([
      { integration: 'inventory', status: 'pending' },
      { integration: 'finance', status: 'pending' },
      { integration: 'inventory_reversal', status: 'failed' },
      { integration: 'finance_reversal', status: 'processed' },
      { integration: 'legacy_target', status: 'pending' },
      { integration: 'legacy_target', status: 'failed' },
    ]);

    expect(diagnostic.mode).toBe('diagnostic_only');
    expect(diagnostic.canProcess).toBe(false);
    expect(diagnostic.pendingCount).toBe(3);
    expect(diagnostic.failedCount).toBe(2);
    expect(diagnostic.processedCount).toBe(1);
    expect(diagnostic.totalCount).toBe(6);
    expect(diagnostic.buckets).toEqual([
      { integration: 'inventory', status: 'pending', count: 1 },
      { integration: 'finance', status: 'pending', count: 1 },
      { integration: 'inventory_reversal', status: 'failed', count: 1 },
      { integration: 'finance_reversal', status: 'processed', count: 1 },
    ]);
    expect(diagnostic.unknownIntegrations).toEqual([
      { integration: 'legacy_target', count: 2 },
    ]);
    expect(diagnostic.contracts.map((contract) => contract.blockerCode)).toEqual([
      'POS_INVENTORY_ATOMIC_CONTRACT_ACTIVE',
      'POS_INVENTORY_ATOMIC_CONTRACT_ACTIVE',
      'POS_FINANCE_ATOMIC_CONTRACT_ACTIVE',
      'POS_FINANCE_ATOMIC_CONTRACT_ACTIVE',
    ]);
    expect(diagnostic.inventoryProcessing.canProcess).toBe(false);
    expect(diagnostic.inventoryProcessing.pendingCount).toBe(1);
    expect(diagnostic.inventoryProcessing.blockerCode).toBe('POS_INVENTORY_LEGACY_RECONCILIATION_REQUIRED');
    expect(diagnostic.nextSafeStep).toContain('Inventory and finance are atomic for new sales');
    expect(diagnostic.nextSafeStep).toContain('Only committed external effects may be marked processed');
  });

  it('prepares only idempotent inventory outbox candidates without processing them', () => {
    const plan = buildPosInventoryOutboxProcessingPlan([
      {
        integration: 'inventory',
        status: 'pending',
        saleId: 'sale-1',
        effectKey: 'pos-sale-effect:tenant-1:company-1:legacy:sale-1:inventory',
        payload: {
          items: [
            { productId: 'product-1', quantity: 2 },
            { productId: 'product-2', quantity: '1.5' },
          ],
        },
      },
      {
        integration: 'inventory_reversal',
        status: 'pending',
        saleId: 'sale-1',
        effectKey: 'pos-sale-effect:tenant-1:company-1:legacy:sale-1:inventory_reversal',
        payload: { items: [{ productId: 'product-1', quantity: 2 }] },
      },
      {
        integration: 'finance',
        status: 'pending',
        saleId: 'sale-1',
        effectKey: 'pos-sale-effect:tenant-1:company-1:legacy:sale-1:finance',
        payload: { total: 100 },
      },
      {
        integration: 'inventory',
        status: 'pending',
        saleId: 'sale-2',
        payload: { items: [{ productId: 'product-3', quantity: 1 }] },
      },
      {
        integration: 'inventory',
        status: 'pending',
        saleId: 'sale-3',
        effectKey: 'duplicate-key',
        payload: { items: [{ productId: 'product-4', quantity: 1 }] },
      },
      {
        integration: 'inventory',
        status: 'pending',
        saleId: 'sale-4',
        effectKey: 'duplicate-key',
        payload: { items: [{ productId: 'product-5', quantity: 1 }] },
      },
      {
        integration: 'inventory',
        status: 'pending',
        saleId: 'sale-5',
        effectKey: 'invalid-payload',
        payload: { items: [{ productId: 'product-6', quantity: 0 }] },
      },
      {
        integration: 'inventory',
        status: 'processed',
        saleId: 'sale-6',
        effectKey: 'processed-inventory',
        payload: { items: [{ productId: 'product-7', quantity: 1 }] },
      },
    ]);

    expect(plan).toMatchObject({
      target: 'inventory',
      mode: 'atomic_new_sales',
      canProcess: false,
      pendingCount: 6,
      candidateCount: 2,
      blockedCount: 4,
      missingEffectKeyCount: 1,
      duplicateEffectKeyCount: 2,
      invalidPayloadCount: 1,
      blockerCode: 'POS_INVENTORY_LEGACY_RECONCILIATION_REQUIRED',
    });
    expect(plan.preparedEffects).toEqual([
      {
        effectKey: 'pos-sale-effect:tenant-1:company-1:legacy:sale-1:inventory',
        saleId: 'sale-1',
        integration: 'inventory',
        action: 'decrement_stock',
        itemCount: 2,
        totalQuantity: 3.5,
        status: 'requires_legacy_reconciliation',
      },
      {
        effectKey: 'pos-sale-effect:tenant-1:company-1:legacy:sale-1:inventory_reversal',
        saleId: 'sale-1',
        integration: 'inventory_reversal',
        action: 'reverse_decrement_stock',
        itemCount: 1,
        totalQuantity: 2,
        status: 'requires_legacy_reconciliation',
      },
    ]);
    expect(plan.nextSafeStep).toContain('New sales already write stock and ledger entries');
    expect(plan.nextSafeStep).toContain('Do not replay legacy rows automatically');
  });

  it('builds deterministic POS side-effect keys per tenant, sale and integration', () => {
    const base = {
      tenantId: 'tenant-1',
      companyId: 'company-1',
      saleId: 'sale-1',
    };

    expect(buildPosOutboxEffectKey({ ...base, integration: 'inventory' })).toBe(
      'pos-sale-effect:tenant-1:company-1:legacy:sale-1:inventory',
    );
    expect(buildPosOutboxEffectKey({ ...base, integration: 'inventory' })).toBe(
      buildPosOutboxEffectKey({ ...base, integration: 'inventory' }),
    );
    expect(buildPosOutboxEffectKey({ ...base, businessUnitId: '22222222-2222-4222-8222-222222222222', integration: 'inventory' })).toBe(
      'pos-sale-effect:tenant-1:company-1:22222222-2222-4222-8222-222222222222:sale-1:inventory',
    );
    expect(buildPosOutboxEffectKey({ ...base, integration: 'finance' })).not.toBe(
      buildPosOutboxEffectKey({ ...base, integration: 'inventory' }),
    );
    expect(buildPosOutboxEffectKey({ ...base, integration: 'inventory_reversal' })).not.toBe(
      buildPosOutboxEffectKey({ ...base, integration: 'inventory' }),
    );
  });
});
