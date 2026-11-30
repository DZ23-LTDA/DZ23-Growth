import { describe, expect, it } from 'vitest';

import { MARKETING_SOFIA_PROMPT as prompt } from '../api/src/plugins/public-sofia.js';

// DEC-47 (F0-B6): o prompt comercial da Sofia segue o produto da v1 — teste grátis de 14 dias sem
// cartão (D19), sem Equipe em Campo e sem módulos por segmento (D12).

describe('prompt comercial da Sofia', () => {
  it('existe e foi montado a partir da matriz', () => {
    expect(prompt.length).toBeGreaterThan(200);
  });

  it('oferece 14 dias grátis sem cartão', () => {
    expect(prompt).toMatch(/14 dias grátis/);
    expect(prompt).toMatch(/sem cartão/);
    expect(prompt).not.toMatch(/30 dias/);
  });

  it('não vende módulos fora da v1', () => {
    expect(prompt).not.toMatch(/Equipe em Campo/i);
    expect(prompt).not.toMatch(/segmento/i);
  });
});
