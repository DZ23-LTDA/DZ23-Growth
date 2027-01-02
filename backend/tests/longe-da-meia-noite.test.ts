import { describe, expect, it } from 'vitest';

import { waitForMidnightMs } from './helpers/away-from-midnight.js';

describe('PEND-214: os testes com banco não começam em cima da meia-noite', () => {
  it.each([
    ['Noronha', '2027-01-01T01:58:00.000Z', 121_000],
    ['Brasília', '2027-01-01T02:59:59.000Z', 2_000],
    ['Manaus', '2027-01-01T03:57:00.000Z', 181_000],
    ['Acre', '2027-01-01T04:59:00.000Z', 61_000],
  ])('%s: espera a virada passar', (_place, now, wait) => expect(waitForMidnightMs(new Date(now))).toBe(wait));

  it.each(['2027-01-01T03:00:00.000Z', '2027-01-01T02:56:59.000Z', '2027-01-01T05:59:00.000Z', '2027-01-01T15:00:00.000Z', '2027-01-01T00:59:59.000Z'])('%s: começa na hora', (now) =>
    expect(waitForMidnightMs(new Date(now))).toBe(0));
});
