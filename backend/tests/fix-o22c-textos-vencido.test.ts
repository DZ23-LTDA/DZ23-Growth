import { describe, expect, it } from 'vitest';

import { partySummaryRouteSchema } from '../api/src/plugins/sales-reports.js';

/*
 * FIX-O22C (T-O21-06): desde a decisão R-O20-02 o "Vencido" do resumo do cliente soma as contas a receber vencidas de QUALQUER
 * origem (no mesmo corte de dia útil do em aberto), não só as parcelas das vendas. O texto da rota acompanha a regra.
 * O JSON do OpenAPI não é editado aqui: ele é regenerado pela junção (`openapi:generate` + `openapi:validate`).
 */
describe('FIX-O22C: descrição da rota do resumo do cliente (Vencido)', () => {
  it('diz que o vencido soma contas a receber vencidas de todas as origens e não fala mais em parcelas das vendas', () => {
    const text = partySummaryRouteSchema.description.toLowerCase();
    expect(text).toContain('contas a receber vencidas');
    expect(text).toContain('todas as origens');
    expect(text).not.toContain('parcelas vencidas das vendas');
  });

  it('mantém o restante da descrição (em aberto de todas as origens, acesso e LGPD)', () => {
    const text = partySummaryRouteSchema.description;
    expect(text).toContain('openReceivablesCents (todas as origens)');
    expect(text).toContain('overdueReceivablesCents');
    expect(text).toContain('finance_receivables.view');
    expect(text).toContain('anonymized: true');
  });
});
