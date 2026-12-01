import { describe, expect, it } from 'vitest';

import { computeAuditChanges } from '../api/src/audit-trail/audit-trail.service.js';
import {
  AUDIT_PERSONAL_DATA,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/redact.js';

/**
 * F1-FIX15 item 2 (auditorias Codex + DeepSeek do FIX12+13):
 * - campo de identificador (`*Id`, `_id`, `externalRef`, `ref`, `protocolo`...) gravava o valor
 *   cru, sem máscara de telefone. No omnichannel `providerConversationId`, `chatId` e
 *   `recipientId` costumam SER o telefone;
 * - telefone colado em letra sem rótulo (`Maria11987654321`) deixou de ser mascarado (regressão
 *   do FIX9 introduzida pelo FIX12).
 *
 * Regra nova (redact.ts): telefone brasileiro plausível — 10 a 13 dígitos com DDD válido (fixo
 * com 8 dígitos começando de 2 a 9, celular com 9 dígitos começando por 9, com ou sem 55 ou 0
 * na frente) — é mascarado ONDE estiver, colado em letra e em campo de id. Ficam legíveis:
 * UUID, hash hexadecimal (rotulado `sha:`/`md5:`… ou com 32+ caracteres, e o valor hexadecimal
 * de campo de hash), chave de NF-e (44 dígitos) e código cujo número não é telefone plausível.
 */
describe('F1-FIX15: telefone em campo de identificador é mascarado', () => {
  it.each([
    ['externalRef', '11987654321'],
    ['customerId', '5511987654321'],
    ['clientId', '+55 11 98765-4321'],
    ['payerId', '(11) 98765-4321'],
    ['providerConversationId', '5511987654321@s.whatsapp.net'],
    ['chatId', '5511987654321'],
    ['recipientId', '11987654321'],
    ['ref', '1133334444'],
    ['protocolo', '011987654321'],
    ['reference', 'PED11987654321'],
  ])('%s = "%s" não deixa o telefone à vista', (key, value) => {
    const redacted = redactAuditValue({ [key]: value }) as Record<string, string>;
    expect(redacted[key]).toContain(AUDIT_PERSONAL_DATA);
    expect(redacted[key]).not.toContain('98765');
    expect(redacted[key]).not.toContain('33334444');
    const changes = computeAuditChanges({ [key]: null }, { [key]: value }) as Record<string, [unknown, string]>;
    expect(changes[key]![1]).toContain(AUDIT_PERSONAL_DATA);
    expect(JSON.stringify(changes)).not.toContain('98765');
  });

  it('JID do WhatsApp mantém o sufixo, sem o número', () => {
    expect(redactAuditValue({ providerConversationId: '5511987654321@s.whatsapp.net' }))
      .toEqual({ providerConversationId: `${AUDIT_PERSONAL_DATA}@s.whatsapp.net` });
  });

  it('lista de ids mascara só o que é telefone', () => {
    expect(redactAuditValue({ recipientIds: ['11987654321', 'PED12345678901', '550e8400-e29b-41d4-a716-446655440000'] }))
      .toEqual({ recipientIds: [AUDIT_PERSONAL_DATA, 'PED12345678901', '550e8400-e29b-41d4-a716-446655440000'] });
  });
});

describe('F1-FIX15: telefone colado em letra sem rótulo volta a ser mascarado', () => {
  it.each([
    ['Maria11987654321'],
    ['clienteJoao11987654321'],
    ['Maria_11987654321'],
    ['pedido-11987654321'],
    ['Ana5511987654321'],
    ['Loja1133334444'],
  ])('"%s"', (value) => {
    for (const masked of [maskPersonalDocuments(value), redactAuditValue(value) as string]) {
      expect(masked).toContain(AUDIT_PERSONAL_DATA);
      expect(masked).not.toMatch(/\d{8,}/u);
    }
  });
});

describe('F1-FIX15: identificadores que não são telefone ficam legíveis', () => {
  const uuid = '550e8400-e29b-41d4-a716-a12345678901';
  const nfeKey = '35191211222333000181550010000001231000001234';
  const nfeKeySpaced = '3519 1211 2223 3300 0181 5500 1000 0001 2310 0000 1234';
  const longHash = 'ab12345678901234567890abcdef1234567890ab';

  it.each([
    [uuid],
    ['12345678-1234-1234-1234-119876543210'],
    [nfeKey],
    [nfeKeySpaced],
    [longHash],
    ['sha:ab1234567890'],
    ['sha256: 11987654321ab'],
    ['NF2026000123'],
    ['PED12345678901'],
    ['SKU7891000315507'],
    ['11222333000181'],
  ])('"%s" no texto livre, no resumo e em campo de id', (value) => {
    expect(redactAuditValue(value)).toBe(value);
    expect(maskPersonalDocuments(`Pedido ${value} criado`)).toBe(`Pedido ${value} criado`);
    expect(redactAuditValue({ externalId: value })).toEqual({ externalId: value });
  });

  it.each([
    ['id', uuid],
    ['invoiceId', 'NF2026000123'],
    ['orderNumber', 'PED12345678901'],
    ['numeroNota', '2026000123'],
    ['nfeKey', nfeKey],
    ['chaveAcesso', nfeKey],
    ['hash', 'ab1234567890'],
    ['checksum', '1198765432abcdef'],
  ])('campo %s guarda "%s" como está', (key, value) => {
    expect(redactAuditValue({ [key]: value })).toEqual({ [key]: value });
    expect(computeAuditChanges({ [key]: null }, { [key]: value })).toEqual({ [key]: [null, value] });
  });

  it('campo de hash com valor que não é hexadecimal não escapa da máscara', () => {
    expect(redactAuditValue({ hash: 'tel 11987654321' })).toEqual({ hash: `tel ${AUDIT_PERSONAL_DATA}` });
  });
});
