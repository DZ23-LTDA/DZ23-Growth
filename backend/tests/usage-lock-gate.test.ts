import { describe, expect, it } from 'vitest';

import { UsageLockGate } from '../api/src/billing/repositories/usage-lock-gate.js';

/**
 * F0-D6d (Codex D6c, achado 4): portão em processo das travas de limite. A prova no
 * Postgres real (pool de 2, 8 travas) está em plan-limit-usage.integration.test.ts.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('UsageLockGate', () => {
  it('mesma chave: um de cada vez, na ordem de chegada', async () => {
    const gate = new UsageLockGate(4);
    const order: string[] = [];
    let inside = 0;
    let maxInside = 0;
    await Promise.all(['a', 'b', 'c'].map((label) => gate.run('k', async () => {
      inside += 1; maxInside = Math.max(maxInside, inside);
      order.push(`start:${label}`);
      await tick();
      order.push(`end:${label}`);
      inside -= 1;
    })));
    expect(maxInside).toBe(1);
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('chaves diferentes: no máximo maxHolders ao mesmo tempo', async () => {
    const gate = new UsageLockGate(2);
    let inside = 0;
    let maxInside = 0;
    await Promise.all(Array.from({ length: 7 }, (_, index) => gate.run(`k${index}`, async () => {
      inside += 1; maxInside = Math.max(maxInside, inside);
      await tick();
      inside -= 1;
    })));
    expect(maxInside).toBe(2);
  });

  it('erro no corpo libera a vaga e a fila da chave; o erro sobe', async () => {
    const gate = new UsageLockGate(1);
    await expect(gate.run('k', async () => { throw new Error('falhou'); })).rejects.toThrow('falhou');
    await expect(gate.run('k', async () => 'depois')).resolves.toBe('depois');
    await expect(gate.run('outra', async () => 'livre')).resolves.toBe('livre');
  });

  it('forPool deixa sobra no pool: metade, ao menos 1', () => {
    expect(UsageLockGate.forPool(10).maxHolders).toBe(5);
    expect(UsageLockGate.forPool(2).maxHolders).toBe(1);
    expect(UsageLockGate.forPool(1).maxHolders).toBe(1);
    expect(() => new UsageLockGate(0)).toThrow();
  });
});
