import { describe, expect, it } from 'vitest';

import { AUDIT_PERSONAL_DATA, computeAuditChanges, redactAuditValue } from '../api/src/audit-trail/index.js';

/*
 * F1-FIX6 item 3: a Sofia marca o contato com a etiqueta `wa:<número do WhatsApp>`. A lista de
 * etiquetas (`tags`) não tem nome de campo pessoal, então o número passava inteiro para a trilha.
 * Agora todo valor de texto que começa com `wa:` sai como `wa:[dado pessoal]`, em qualquer lugar.
 */
describe('F1-FIX6: etiqueta wa:<número> não vaza o telefone na trilha', () => {
  it('na lista de etiquetas o número sai mascarado e as outras etiquetas ficam', () => {
    expect(redactAuditValue(['wa:5581999990000', 'cliente-vip'])).toEqual([`wa:${AUDIT_PERSONAL_DATA}`, 'cliente-vip']);
  });

  it('em `changes` (antes e depois) nenhum número aparece', () => {
    const changes = computeAuditChanges(
      { tags: ['wa:5581999990000'] },
      { tags: ['wa:5581988887777', 'novo'] },
    );
    expect(changes).toEqual({ tags: [[`wa:${AUDIT_PERSONAL_DATA}`], [`wa:${AUDIT_PERSONAL_DATA}`, 'novo']] });
    expect(JSON.stringify(changes)).not.toMatch(/\d{8,}/u);
  });

  it('também dentro de objetos aninhados e com caixa diferente (WA:)', () => {
    expect(redactAuditValue({ meta: { labels: ['WA:5581999990000'] } })).toEqual({ meta: { labels: [`wa:${AUDIT_PERSONAL_DATA}`] } });
  });

  it('texto que só contém "wa:" no meio não é tocado', () => {
    expect(redactAuditValue(['lista wa: comercial', 'whatsapp-ok'])).toEqual(['lista wa: comercial', 'whatsapp-ok']);
  });
});
