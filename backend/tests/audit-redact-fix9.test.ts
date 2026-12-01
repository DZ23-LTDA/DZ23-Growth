import { describe, expect, it } from 'vitest';

import {
  AUDIT_PERSONAL_DATA,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/redact.js';

/**
 * F1-FIX9 item 4:
 * - telefone colado em letra (`Tel11987654321`) ou dentro de parêntese (`Tel(11)98765-4321`,
 *   `contato (11 98765-4321)`) também vira "[dado pessoal]";
 * - nome de pessoa em registro financeiro (`customerName`, `clientName`, `payerName`...) é dado
 *   pessoal em `changes`, igual a `contactName`; o `name`/`title` do próprio registro segue legível.
 */
describe('F1-FIX9: telefone colado em letra ou em parêntese', () => {
  it.each([
    ['Tel(11)98765-4321'],
    ['Tel11987654321'],
    ['Fone:(11) 98765-4321'],
    ['contato (11 98765-4321)'],
    ['ligar(11)987654321 hoje'],
  ])('"%s" não deixa o telefone à vista', (value) => {
    for (const masked of [maskPersonalDocuments(value), redactAuditValue(value) as string]) {
      expect(masked).toContain(AUDIT_PERSONAL_DATA);
      expect(masked.replace(/\D/gu, '')).not.toMatch(/\d{8,}/u);
      expect(masked).not.toContain('98765');
    }
  });

  it('identificadores, datas, valores e CNPJ continuam legíveis', () => {
    const untouched = [
      '550e8400-e29b-41d4-a716-446655440000',
      '12345678-1234-1234-1234-123456789012',
      '2026-12-01T03:14:46.000Z',
      'R$ 1.500,00',
      'NF 123456',
      '11222333000181',
      // F1-FIX15 item 2: `pedido_1234567890` saiu daqui: 1234567890 é fixo plausível (DDD 12) e
      // número colado em `_`/letra que é telefone plausível passou a ser mascarado. Código cujo
      // número não é telefone (DDD 20 não existe) continua legível.
      'pedido_2026000123',
    ];
    for (const value of untouched) expect(redactAuditValue(value)).toBe(value);
    expect(redactAuditValue('pedido_1234567890')).toBe(`pedido_${AUDIT_PERSONAL_DATA}`);
  });
});

describe('F1-FIX9: nomes de pessoa em registros financeiros', () => {
  it.each(['customerName', 'customer_name', 'clientName', 'nomeCliente', 'payerName', 'payeeName', 'pagador', 'favorecido'])(
    '%s é dado pessoal, como contactName',
    (key) => {
      expect(isPersonalDataAuditKey(key)).toBe(true);
      expect(redactAuditValue({ [key]: 'Maria da Silva' })).toEqual({ [key]: AUDIT_PERSONAL_DATA });
    },
  );

  it('name, title, valor, situação e responsável do registro seguem legíveis', () => {
    const record = { name: 'Mensalidade dezembro', title: 'Fatura 42', amount: 150, status: 'aberta', ownerName: 'Ana (financeiro)' };
    expect(redactAuditValue(record)).toEqual(record);
  });
});
