import { describe, expect, it } from 'vitest';

import { validateWorkspaceDomainRecord } from '../api/src/workspace-records/index.js';

describe('product inventory metadata validation', () => {
  it('normalizes valid stock metadata without removing catalog fields', () => {
    expect(validateWorkspaceDomainRecord('products', {
      name: 'Produto',
      stock: 4,
      minStock: '3',
      cost: '12.50',
      supplier: '  Fornecedor  ',
    }, 'update')).toEqual({
      name: 'Produto',
      stock: 4,
      minStock: 3,
      cost: 12.5,
      supplier: 'Fornecedor',
    });
  });

  it.each([
    { minStock: -1 },
    { minStock: Number.NaN },
    { cost: -0.01 },
    { cost: Number.POSITIVE_INFINITY },
    { supplier: 'x'.repeat(161) },
  ])('rejects invalid stock metadata: %o', (input) => {
    expect(() => validateWorkspaceDomainRecord('products', input, 'update')).toThrow();
  });
});
