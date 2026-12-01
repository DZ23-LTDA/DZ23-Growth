import { describe, expect, it } from 'vitest';

import { computeAuditChanges } from '../api/src/audit-trail/audit-trail.service.js';
import {
  AUDIT_PERSONAL_DATA,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/redact.js';

/**
 * F1-FIX12 itens 2 e 3 (auditoria Codex do F1-FIX9):
 * - a regra de telefone colado em letra (F1-FIX9) mascarava identificadores: fim de UUID,
 *   número de nota, código de pedido e hash. Identificador continua legível, no texto livre e em
 *   campo de id/número de documento; telefone colado em rótulo ou parêntese continua mascarado.
 * - nome de cliente com outras grafias (`clienteNome`), parte aninhada (`{payer:{name}}`,
 *   `{cliente:{nome}}`) e fornecedor (texto livre que pode ser pessoa física) viram dado pessoal.
 */
const identifiers = [
  '550e8400-e29b-41d4-a716-a12345678901',
  'NF2026000123',
  'PED12345678901',
  'sha:ab1234567890',
];

describe('F1-FIX12: identificadores não são telefone', () => {
  it.each(identifiers)('"%s" fica legível no texto livre e no resumo', (value) => {
    expect(redactAuditValue(value)).toBe(value);
    expect(maskPersonalDocuments(value)).toBe(value);
    expect(maskPersonalDocuments(`Pedido ${value} criado`)).toBe(`Pedido ${value} criado`);
  });

  it.each([
    ['id', '550e8400-e29b-41d4-a716-a12345678901'],
    ['invoiceId', 'NF2026000123'],
    ['orderNumber', 'PED12345678901'],
    ['numeroNota', '2026000123'],
    ['hash', 'ab1234567890'],
    // F1-FIX15 item 2: `externalRef: '11987654321'` saiu daqui. É um celular plausível e agora é
    // mascarado também em campo de identificador (audit-redact-fix15.test.ts).
    ['externalRef', 'PED12345678901'],
  ])('campo de identificador %s guarda o valor como está', (key, value) => {
    expect(redactAuditValue({ [key]: value })).toEqual({ [key]: value });
    expect(computeAuditChanges({ [key]: null }, { [key]: value })).toEqual({ [key]: [null, value] });
  });

  it('lista de ids também fica legível', () => {
    expect(redactAuditValue({ ids: ['2026000123', 'PED12345678901'] })).toEqual({ ids: ['2026000123', 'PED12345678901'] });
  });

  it.each([
    ['Tel(11)98765-4321'],
    ['Tel11987654321'],
    ['tel: 11987654321'],
    ['Whats11987654321'],
    ['cliente(11)98765-4321'],
    ['ligar 11 98765-4321'],
    ['+55 11 98765-4321'],
  ])('telefone "%s" continua mascarado', (value) => {
    for (const masked of [maskPersonalDocuments(value), redactAuditValue(value) as string]) {
      expect(masked).toContain(AUDIT_PERSONAL_DATA);
      expect(masked).not.toContain('98765');
    }
  });

  it('telefone em campo que não é identificador continua mascarado', () => {
    expect(redactAuditValue({ description: 'retornar para 11987654321' })).toEqual({ description: `retornar para ${AUDIT_PERSONAL_DATA}` });
  });
});

describe('F1-FIX12: nomes de pessoa com outras grafias e aninhados', () => {
  it.each(['clienteNome', 'cliente_nome', 'nomeDoCliente', 'supplier', 'supplierName', 'fornecedor', 'nomeFornecedor', 'payer', 'payee', 'cliente', 'client'])(
    '%s é dado pessoal',
    (key) => {
      expect(isPersonalDataAuditKey(key)).toBe(true);
      expect(redactAuditValue({ [key]: 'Maria da Silva' })).toEqual({ [key]: AUDIT_PERSONAL_DATA });
    },
  );

  it('objeto aninhado de pagador ou cliente não deixa o nome à vista', () => {
    const redacted = redactAuditValue({ name: 'Fatura 42', payer: { name: 'Maria da Silva' }, cliente: { nome: 'João Souza' } });
    expect(JSON.stringify(redacted)).not.toContain('Maria');
    expect(JSON.stringify(redacted)).not.toContain('João');
    expect(redacted).toMatchObject({ name: 'Fatura 42' });
  });

  it('em changes, fornecedor e cliente aninhado viram dado pessoal', () => {
    const changes = computeAuditChanges(
      { supplier: 'José Pereira', cliente: { nome: 'Ana' } },
      { supplier: 'Carlos Lima', cliente: { nome: 'Bia' } },
    );
    expect(changes).toEqual({
      supplier: [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA],
      cliente: [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA],
    });
  });

  it('name, title e ownerName do próprio registro seguem legíveis', () => {
    const record = { name: 'Compra de insumos', title: 'Pedido 7', ownerName: 'Ana (compras)', supplierId: 'a1b2', items: [{ name: 'Farinha' }] };
    expect(redactAuditValue(record)).toEqual(record);
  });
});
