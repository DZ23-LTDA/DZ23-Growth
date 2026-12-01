import { describe, expect, it } from 'vitest';

import { AUDIT_PERSONAL_DATA, redactAuditValue } from '../api/src/audit-trail/redact.js';

/*
 * F1-FIX19 A (auditoria DeepSeek do FIX18, regressão): a chave genérica `id`/`ids` tem base vazia e
 * caía na regra de id de registro, então o telefone estrangeiro SEM `+` voltava a ficar em claro
 * em `{"sender":{"id":"447911123456"}}`. Agora `id`/`ids` decide pela chave-pai (remetente, origem,
 * destino, autor, participantes, contato... → id de contato) e, na raiz (sem pai), fica no modo
 * contato (falso positivo aceito: mascarar demais é a falha segura).
 */
describe('F1-FIX19 A: `id`/`ids` decidem pela chave-pai', () => {
  it.each([
    [{ sender: { id: '447911123456' } }],
    [{ from: { id: '447911123456' } }],
    [{ participants: [{ id: '351912345678' }] }],
    [{ author: { id: '447911123456' } }],
    [{ id: '447911123456' }],
  ])('%j: o telefone estrangeiro sem "+" vira dado pessoal', (input) => {
    const masked = JSON.stringify(redactAuditValue(input));
    expect(masked).toContain(AUDIT_PERSONAL_DATA);
    expect(masked).not.toMatch(/447911123456|351912345678/u);
  });

  it('número de pedido continua legível (`orderId` e `order.id`)', () => {
    expect(redactAuditValue({ orderId: '12125551234' })).toEqual({ orderId: '12125551234' });
    expect(redactAuditValue({ order: { id: '12125551234' } })).toEqual({ order: { id: '12125551234' } });
  });

  it('id de contato em lista (`contact.ids`) e numérico também', () => {
    expect(JSON.stringify(redactAuditValue({ contact: { ids: ['447911123456'] } }))).not.toContain('447911123456');
    expect(JSON.stringify(redactAuditValue({ to: { id: 447911123456 } }))).not.toContain('447911123456');
  });
});
