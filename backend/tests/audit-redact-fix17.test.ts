import { describe, expect, it } from 'vitest';

import { computeAuditChanges } from '../api/src/audit-trail/audit-trail.service.js';
import { AUDIT_PERSONAL_DATA, redactAuditValue } from '../api/src/audit-trail/redact.js';

/*
 * F1-FIX17 item 5 (auditoria DeepSeek do FIX14-16): em campo de identificador só o telefone
 * BRASILEIRO plausível era mascarado; telefone estrangeiro (`12125551234`, `+447911123456`) num
 * `chatId`/`recipientId` ia para a trilha em claro. Agora, nos campos de id de contato/conversa
 * (`...Id`, `...Ids`), também o telefone internacional plausível (E.164 com código de país) vira
 * "[dado pessoal]"; com `+` na frente, qualquer E.164 (8 a 15 dígitos). UUID, hash, chave de NF-e e
 * código colado em letras (`PED12345678901`) continuam legíveis; campo de número de documento
 * (`orderNumber`, `numeroNota`, `reference`) segue a regra só-Brasil.
 */
describe('F1-FIX17 item 5: telefone estrangeiro em campo de identificador', () => {
  it.each([
    ['chatId', '12125551234'],
    ['chatId', '12125551234@s.whatsapp.net'],
    ['recipientId', '+447911123456'],
    ['recipientId', '+44 7911 123456'],
    ['providerConversationId', '447911123456'],
    ['contactId', '351912345678'],
    ['externalId', '5491123456789'],
    ['senderId', '+8613800138000'],
    ['userId', '+1 (212) 555-1234'],
  ])('%s "%s" vira dado pessoal', (key, value) => {
    const masked = (redactAuditValue({ [key]: value }) as Record<string, string>)[key]!;
    expect(masked).toContain(AUDIT_PERSONAL_DATA);
    expect(masked.replace(/\D/gu, '')).not.toMatch(/\d{6,}/u);
    expect(JSON.stringify(computeAuditChanges({ [key]: null }, { [key]: value }))).not.toContain(value.replace(/\D/gu, '').slice(-6));
  });

  it('lista de ids de destinatário: estrangeiro mascarado, código de pedido e UUID legíveis', () => {
    expect(redactAuditValue({ recipientIds: ['12125551234', 'PED12345678901', '550e8400-e29b-41d4-a716-446655440000'] }))
      .toEqual({ recipientIds: [AUDIT_PERSONAL_DATA, 'PED12345678901', '550e8400-e29b-41d4-a716-446655440000'] });
  });

  const nfeKey = '3526 0811 2223 3300 0181 5500 1000 0001 2310 0000 1234';
  it.each([
    ['id', '550e8400-e29b-41d4-a716-a12345678901'],
    ['invoiceId', 'NF2026000123'],
    ['orderId', 'PED12345678901'],
    ['ids', '2026000123'],
    ['externalId', '11222333000181'],
    ['hash', 'ab1234567890'],
    ['nfeId', nfeKey],
    ['orderNumber', '12125551234'],
    ['numeroNota', '447911123456'],
    ['reference', '12125551234'],
  ])('%s "%s" fica legível', (key, value) => {
    expect(redactAuditValue({ [key]: value })).toEqual({ [key]: value });
  });
});
