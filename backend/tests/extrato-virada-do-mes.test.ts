import { describe, expect, it } from 'vitest';

import { postedOnFrom } from '../api/src/banking/open-finance/http.js';
import { parseOfxDate } from '../shared/src/ofx.js';

/*
 * REQ-F3-049: o dia do lançamento bancário é o dia do BANCO (Brasília, ADR-0002 §2.1-4), igual no OFX e no Open Finance, também na virada
 * do mês e do ano e para empresa em outro fuso. Assim o extrato do DZ23 fecha com o do banco, dia a dia.
 */
describe('extrato: dia do lançamento na virada do mês (REQ-F3-049)', () => {
  it.each([
    ['23h59 de 31/01 em Brasília', '20270201025900[0:GMT]', '2027-02-01T02:59:00Z', '2027-01-31'],
    ['00h01 de 01/02 em Brasília (23h01 de 31/01 em Manaus)', '20270131230100[-4:AMT]', '2027-01-31T23:01:00-04:00', '2027-02-01'],
    ['23h30 de 31/12 em Brasília', '20261231233000[-3:BRT]', '2026-12-31T23:30:00-03:00', '2026-12-31'],
    ['00h30 de 01/01 em Noronha (23h30 de 31/12 em Brasília)', '20270101003000[-2:FNT]', '2027-01-01T00:30:00-02:00', '2026-12-31'],
    ['28/02 em ano comum', '20270301013000[0:GMT]', '2027-03-01T01:30:00.123456Z', '2027-02-28'],
  ])('%s', (_case, ofx, openFinance, day) => {
    expect(parseOfxDate(ofx, 1)).toBe(day);
    expect(postedOnFrom(openFinance)).toBe(day);
  });

  it('só a data vale como está, no primeiro e no último dia do mês', () => {
    for (const day of ['2027-01-31', '2027-02-01', '2026-12-31', '2027-01-01']) {
      const written = day.replace(/-/gu, '');
      expect([parseOfxDate(written, 1), parseOfxDate(`${written}000000[-3:BRT]`, 1), postedOnFrom(day)]).toEqual([day, day, day]);
    }
  });
});
