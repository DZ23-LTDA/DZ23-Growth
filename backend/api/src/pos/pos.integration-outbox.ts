export const posOutboxIntegrations = [
  'inventory',
  'finance',
  'inventory_reversal',
  'finance_reversal',
] as const;

export type PosOutboxIntegration = typeof posOutboxIntegrations[number];

export type PosOutboxRowSummary = {
  integration: string;
  status: string;
  saleId?: string | null;
  effectKey?: string | null;
  payload?: unknown;
};

export type PosOutboxContractDiagnostic = {
  integration: PosOutboxIntegration;
  target: 'inventory' | 'finance';
  state: 'active' | 'blocked';
  blockerCode: string;
  blocker: string;
};

export type PosOutboxStatusBucket = {
  integration: PosOutboxIntegration;
  status: string;
  count: number;
};

export type PosOutboxUnknownIntegration = {
  integration: string;
  count: number;
};

export type PosOutboxDiagnostic = {
  mode: 'diagnostic_only';
  canProcess: false;
  pendingCount: number;
  processedCount: number;
  failedCount: number;
  totalCount: number;
  buckets: PosOutboxStatusBucket[];
  contracts: PosOutboxContractDiagnostic[];
  inventoryProcessing: PosInventoryOutboxProcessingPlan;
  unknownIntegrations: PosOutboxUnknownIntegration[];
  nextSafeStep: string;
};

export type PosInventoryOutboxIntegration = Extract<
  PosOutboxIntegration,
  'inventory' | 'inventory_reversal'
>;

export type PosInventoryPreparedEffect = {
  effectKey: string;
  saleId: string;
  integration: PosInventoryOutboxIntegration;
  action: 'decrement_stock' | 'reverse_decrement_stock';
  itemCount: number;
  totalQuantity: number;
  status: 'requires_legacy_reconciliation';
};

export type PosInventoryOutboxProcessingPlan = {
  target: 'inventory';
  mode: 'atomic_new_sales';
  canProcess: false;
  pendingCount: number;
  candidateCount: number;
  blockedCount: number;
  missingEffectKeyCount: number;
  duplicateEffectKeyCount: number;
  invalidPayloadCount: number;
  preparedEffects: PosInventoryPreparedEffect[];
  blockerCode: 'POS_INVENTORY_LEGACY_RECONCILIATION_REQUIRED';
  blocker: string;
  nextSafeStep: string;
};

const inventoryContract = [
  'New POS sales and cancellations update product stock and the canonical inventory ledger',
  'inside the same database transaction. Pending rows created before this contract require',
  'explicit reconciliation against physical stock before they can be processed.',
].join(' ');

const financeContract = [
  'New POS sales allocate every payment in the canonical finance ledger and expose',
  'the corresponding finance records inside the same database transaction. Cancellations',
  'write immutable reversal entries and cancel the original visible records.',
].join(' ');

export const posOutboxContractDiagnostics: PosOutboxContractDiagnostic[] = [
  {
    integration: 'inventory',
    target: 'inventory',
    state: 'active',
    blockerCode: 'POS_INVENTORY_ATOMIC_CONTRACT_ACTIVE',
    blocker: inventoryContract,
  },
  {
    integration: 'inventory_reversal',
    target: 'inventory',
    state: 'active',
    blockerCode: 'POS_INVENTORY_ATOMIC_CONTRACT_ACTIVE',
    blocker: inventoryContract,
  },
  {
    integration: 'finance',
    target: 'finance',
    state: 'active',
    blockerCode: 'POS_FINANCE_ATOMIC_CONTRACT_ACTIVE',
    blocker: financeContract,
  },
  {
    integration: 'finance_reversal',
    target: 'finance',
    state: 'active',
    blockerCode: 'POS_FINANCE_ATOMIC_CONTRACT_ACTIVE',
    blocker: financeContract,
  },
];

const integrationOrder = new Map<PosOutboxIntegration, number>(
  posOutboxIntegrations.map((integration, index) => [integration, index]),
);

export function buildPosOutboxEffectKey(input: {
  tenantId: string;
  companyId: string;
  businessUnitId?: string;
  saleId: string;
  integration: PosOutboxIntegration;
}): string {
  return [
    'pos-sale-effect',
    input.tenantId,
    input.companyId,
    input.businessUnitId ?? 'legacy',
    input.saleId,
    input.integration,
  ].join(':');
}

export function buildPosOutboxDiagnostic(rows: PosOutboxRowSummary[]): PosOutboxDiagnostic {
  const bucketCounts = new Map<string, PosOutboxStatusBucket>();
  const unknownCounts = new Map<string, number>();
  let pendingCount = 0;
  let processedCount = 0;
  let failedCount = 0;

  for (const row of rows) {
    if (row.status === 'pending') pendingCount += 1;
    if (row.status === 'processed') processedCount += 1;
    if (row.status === 'failed') failedCount += 1;

    const integration = parsePosOutboxIntegration(row.integration);
    if (!integration) {
      unknownCounts.set(row.integration, (unknownCounts.get(row.integration) ?? 0) + 1);
      continue;
    }

    const key = `${integration}:${row.status}`;
    const current = bucketCounts.get(key);
    if (current) {
      current.count += 1;
    } else {
      bucketCounts.set(key, {
        integration,
        status: row.status,
        count: 1,
      });
    }
  }

  return {
    mode: 'diagnostic_only',
    canProcess: false,
    pendingCount,
    processedCount,
    failedCount,
    totalCount: rows.length,
    buckets: Array.from(bucketCounts.values()).sort(compareBuckets),
    contracts: posOutboxContractDiagnostics,
    inventoryProcessing: buildPosInventoryOutboxProcessingPlan(rows),
    unknownIntegrations: Array.from(unknownCounts.entries())
      .map(([integration, count]) => ({ integration, count }))
      .sort((left, right) => left.integration.localeCompare(right.integration)),
    nextSafeStep: [
      'Inventory is atomic for new sales and cancellations.',
      'Inventory and finance are atomic for new sales. Reconcile legacy pending rows explicitly.',
      'Only committed external effects may be marked processed.',
    ].join(' '),
  };
}

export function buildPosInventoryOutboxProcessingPlan(
  rows: PosOutboxRowSummary[],
): PosInventoryOutboxProcessingPlan {
  const inventoryRows = rows.filter((row) => (
    row.status === 'pending' && isInventoryIntegration(row.integration)
  ));
  const effectKeyCounts = countEffectKeys(inventoryRows);
  const preparedEffects: PosInventoryPreparedEffect[] = [];
  let missingEffectKeyCount = 0;
  let duplicateEffectKeyCount = 0;
  let invalidPayloadCount = 0;

  for (const row of inventoryRows) {
    const integration = isInventoryIntegration(row.integration) ? row.integration : undefined;
    if (!integration) continue;

    const effectKey = normalizeText(row.effectKey);
    if (!effectKey) {
      missingEffectKeyCount += 1;
      continue;
    }

    if ((effectKeyCounts.get(effectKey) ?? 0) > 1) {
      duplicateEffectKeyCount += 1;
      continue;
    }

    const saleId = normalizeText(row.saleId);
    const payload = parseInventoryPayload(row.payload);
    if (!saleId || !payload) {
      invalidPayloadCount += 1;
      continue;
    }

    preparedEffects.push({
      effectKey,
      saleId,
      integration,
      action: integration === 'inventory' ? 'decrement_stock' : 'reverse_decrement_stock',
      itemCount: payload.itemCount,
      totalQuantity: payload.totalQuantity,
      status: 'requires_legacy_reconciliation',
    });
  }

  return {
    target: 'inventory',
    mode: 'atomic_new_sales',
    canProcess: false,
    pendingCount: inventoryRows.length,
    candidateCount: preparedEffects.length,
    blockedCount: inventoryRows.length - preparedEffects.length,
    missingEffectKeyCount,
    duplicateEffectKeyCount,
    invalidPayloadCount,
    preparedEffects,
    blockerCode: 'POS_INVENTORY_LEGACY_RECONCILIATION_REQUIRED',
    blocker: inventoryContract,
    nextSafeStep: [
      'New sales already write stock and ledger entries in the same transaction.',
      'Reconcile pending legacy effects against physical stock before changing their status.',
      'Do not replay legacy rows automatically because later manual adjustments may already include them.',
    ].join(' '),
  };
}

function parsePosOutboxIntegration(value: string): PosOutboxIntegration | undefined {
  return posOutboxIntegrations.find((integration) => integration === value);
}

function isInventoryIntegration(value: string): value is PosInventoryOutboxIntegration {
  return value === 'inventory' || value === 'inventory_reversal';
}

function countEffectKeys(rows: PosOutboxRowSummary[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const effectKey = normalizeText(row.effectKey);
    if (!effectKey) continue;
    counts.set(effectKey, (counts.get(effectKey) ?? 0) + 1);
  }
  return counts;
}

function parseInventoryPayload(payload: unknown): { itemCount: number; totalQuantity: number } | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.items)) return undefined;

  let totalQuantity = 0;
  for (const item of payload.items) {
    if (!isRecord(item)) return undefined;
    const productId = normalizeText(item.productId);
    const quantity = typeof item.quantity === 'number' ? item.quantity : Number(item.quantity);
    if (!productId || !Number.isFinite(quantity) || quantity <= 0) return undefined;
    totalQuantity += quantity;
  }

  if (payload.items.length === 0) return undefined;

  return {
    itemCount: payload.items.length,
    totalQuantity: Number(totalQuantity.toFixed(3)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function compareBuckets(left: PosOutboxStatusBucket, right: PosOutboxStatusBucket): number {
  const leftOrder = integrationOrder.get(left.integration) ?? Number.MAX_SAFE_INTEGER;
  const rightOrder = integrationOrder.get(right.integration) ?? Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  return left.status.localeCompare(right.status);
}
