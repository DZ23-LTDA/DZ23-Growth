import { describe, expect, it } from 'vitest';

import { versionAfter, versionAt } from '../api/src/database/row-version.js';

/** FIX-AUD-W8: a versão dos repositórios em memória nunca repete nem volta, mesmo com o relógio parado ou atrasado. */
describe('versionAfter', () => {
  it('relógio à frente: a versão é o instante, com 6 casas', () => {
    expect(versionAfter('2026-12-23T10:00:00.124Z', '2026-12-23T10:00:00.123999Z')).toBe('2026-12-23T10:00:00.124000Z');
  });

  it('relógio parado ou atrasado: um microssegundo depois da anterior', () => {
    expect(versionAfter('2026-12-23T10:00:00.123Z', '2026-12-23T10:00:00.123000Z')).toBe('2026-12-23T10:00:00.123001Z');
    expect(versionAfter('2026-12-23T09:00:00.000Z', '2026-12-23T10:00:00.000009Z')).toBe('2026-12-23T10:00:00.000010Z');
    expect(versionAfter('2026-12-23T10:00:00.123Z', '2026-12-23T10:00:00.123999Z')).toBe('2026-12-23T10:00:00.124000Z');
  });

  it('virada dos microssegundos: passa para o segundo seguinte, até na virada do ano', () => {
    expect(versionAfter('2026-12-23T10:00:00.999Z', '2026-12-23T10:00:00.999999Z')).toBe('2026-12-23T10:00:01.000000Z');
    expect(versionAfter('2026-12-31T23:59:59.999Z', '2026-12-31T23:59:59.999999Z')).toBe('2027-01-01T00:00:00.000000Z');
  });

  it('com o relógio parado, cada gravação é maior que a anterior e tem o formato do banco', () => {
    const now = '2026-12-23T10:00:00.999Z';
    let version = versionAt(now);
    for (let step = 0; step < 1_500; step += 1) {
      const next = versionAfter(now, version);
      expect(next > version).toBe(true);
      expect(next).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u);
      version = next;
    }
    expect(version).toBe('2026-12-23T10:00:01.000500Z');
  });
});
