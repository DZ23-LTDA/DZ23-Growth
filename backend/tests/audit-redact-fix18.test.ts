import { describe, expect, it } from 'vitest';

import { AUDIT_PERSONAL_DATA, redactAuditValue } from '../api/src/audit-trail/redact.js';

/*
 * F1-FIX18 item 3 (auditoria Codex do FIX17): a máscara de telefone estrangeiro SEM `+` (F1-FIX17
 * item 5) valia para toda chave terminada em `Id`/`_id`; número de pedido, pagamento e nota que
 * por acaso tem o formato de um celular estrangeiro (`orderId: "12125551234"`) virava
 * "[dado pessoal]". Agora ela vale só nos ids de contato/conversa (chat, destinatário, contato,
 * remetente, telefone, WhatsApp, conversa do provedor, participante, origem/destino, cliente e id
 * externo do canal). Nos demais ids seguem a regra brasileira plausível (e CPF) e o E.164 com `+`.
 */
describe('F1-FIX18 item 3: telefone estrangeiro sem "+" só nos ids de contato', () => {
  it.each([
    ['orderId', '12125551234'],
    ['paymentId', '520000012345'],
    ['invoiceId', '918123456789'],
    ['order_id', '447911123456'],
    ['transactionIds', '351912345678'],
  ])('%s "%s" fica legível', (key, value) => {
    expect(redactAuditValue({ [key]: value })).toEqual({ [key]: value });
  });

  it.each([
    ['chatId', '12125551234'],
    ['chat_id', '447911123456'],
    ['recipientId', '918123456789'],
    ['recipientIds', '520000012345'],
    ['contactId', '351912345678'],
    ['senderId', '5491123456789'],
    ['providerConversationId', '447911123456'],
    ['waId', '12125551234'],
    ['phoneId', '12125551234'],
    ['fromId', '12125551234'],
    ['participantId', '447911123456'],
    ['customerId', '12125551234'],
    ['externalId', '5491123456789'],
  ])('%s "%s" (estrangeiro, sem +) continua dado pessoal', (key, value) => {
    const masked = JSON.stringify(redactAuditValue({ [key]: value }));
    expect(masked).toContain(AUDIT_PERSONAL_DATA);
    expect(masked).not.toContain(value.slice(-6));
  });

  it.each([
    ['orderId', '+12125551234'],
    ['paymentId', '+44 7911 123456'],
    ['invoiceId', '11987654321'],
    ['orderId', '5511987654321'],
  ])('%s "%s" (E.164 com + ou celular brasileiro) continua dado pessoal', (key, value) => {
    expect(JSON.stringify(redactAuditValue({ [key]: value }))).toContain(AUDIT_PERSONAL_DATA);
  });
});

/*
 * F1-FIX18 (auditoria DeepSeek do FIX17, item B): telefone estrangeiro ainda em claro quando
 * colado depois de `_`/`-` num id de contato, quando o id é NÚMERO (não texto), e nas chaves de
 * referência que não terminam em `Id` (`ref` com `+`, `externalRef` sem `+`).
 */
describe('F1-FIX18 item B: telefone estrangeiro colado, numérico e em ref/externalRef', () => {
  it.each([
    [{ chatId: 'conv_351912345678' }, 'chatId'],
    [{ chatId: 'conv-447911123456' }, 'chatId'],
    [{ chatId: 351912345678 }, 'chatId'],
    [{ ref: '+447911123456' }, 'ref'],
    [{ externalRef: '351912345678' }, 'externalRef'],
  ])('%j vira dado pessoal', (input, key) => {
    const masked = redactAuditValue(input) as Record<string, unknown>;
    expect(String(masked[key])).toContain(AUDIT_PERSONAL_DATA);
    expect(JSON.stringify(masked)).not.toMatch(/\d{6,}/u);
  });

  it('orderId numérico de formato estrangeiro e código colado em letras seguem legíveis; id numérico comum segue número', () => {
    expect(redactAuditValue({ orderId: '12125551234' })).toEqual({ orderId: '12125551234' });
    expect(redactAuditValue({ chatId: 'PED351912345678' })).toEqual({ chatId: 'PED351912345678' });
    expect(redactAuditValue({ orderId: 12125551234, chatId: 42 })).toEqual({ orderId: 12125551234, chatId: 42 });
  });
});
