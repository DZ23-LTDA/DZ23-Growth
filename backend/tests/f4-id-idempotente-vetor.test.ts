import { hkdfSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { idempotentSalesId } from '../api/src/sales/sales.service.js';

/*
 * FIX-O9 (item 13): o id da venda derivado da `idempotencyKey` (HKDF) NÃO mudou na L1. Antes do commit fdb57b10 o separador era
 * o caractere NUL gravado CRU no arquivo (aparece como espaço no diff); a L1 só trocou o byte cru pelo escape `\u0000` — a string
 * em tempo de execução é a mesma. Vetor fixo para ninguém mudar a derivação sem versionar: chave conhecida → id conhecido, e o
 * mesmo resultado pela derivação publicada nas F2/F3 (campos unidos pelo NUL). Dados SINTETICOS.
 */
const SCOPE = { tenantId: '00000000-0000-4000-8000-000000000001', companyId: '00000000-0000-4000-8000-000000000011' };
const KEY = 'chave-vetor-fixo-SINTETICA-0001';

describe('FIX-O9 (13): id idempotente da venda — vetor fixo', () => {
  it('chave conhecida → id conhecido (o mesmo das vendas já gravadas nas F2/F3)', () => {
    expect(idempotentSalesId(SCOPE, 'vendedor-1', 'create', KEY)).toBe('9840e762-3845-8cb0-abeb-1471e6f5bfba');
  });

  it('é a derivação publicada: HKDF-SHA256 dos campos unidos pelo NUL, sal dz23-sales-idempotency, info f2-c4:sales', () => {
    const material = [SCOPE.tenantId, SCOPE.companyId, 'vendedor-1', 'create', KEY].join(String.fromCharCode(0));
    const hex = Buffer.from(hkdfSync('sha256', material, 'dz23-sales-idempotency', 'f2-c4:sales', 16)).toString('hex');
    expect(hex).toBe('9840e7623845fcb0abeb1471e6f5bfba');
    expect(idempotentSalesId(SCOPE, 'vendedor-1', 'create', KEY).replace(/-/gu, '').slice(0, 12)).toBe(hex.slice(0, 12));
  });
});
