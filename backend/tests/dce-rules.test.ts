import { describe, expect, it } from 'vitest';

import { assertDceDeclaration, dceIssueCodes, validateDce } from '../api/src/fiscal/dce/dce-rules.js';
import { DCE_LIMITS, DceError, type DceIssueCode } from '../api/src/fiscal/dce/dce.types.js';
import {
  BRASILIA,
  DCE_ISSUER_CNPJ,
  DCE_SENDER_CNPJ,
  GOIANIA,
  person,
  resolved,
} from './helpers/dce-fixtures.js';

/*
 * F4-M4: regras de validação da DC-e, UMA POR FONTE (Manual DC-e Anexo I; NT 2024.001 v1.40; Visão Geral; Anexo III;
 * esquemas PL_DCe v1.00a). O DZ23 só aplica o limite e a restrição que a fonte diz; frequência e volume "comercial" não
 * têm número na fonte: viram o aviso (e o texto fixo ZA02), nunca um corte inventado.
 */
const codes = (issues: ReturnType<typeof validateDce>, severity: 'erro' | 'aviso' = 'erro'): DceIssueCode[] => issues.filter((issue) => issue.severity === severity).map((issue) => issue.code);

describe('F4-M4: regras da DC-e', () => {
  it('declaração válida: nenhum erro; sempre o aviso de que não substitui nota fiscal (Visão Geral §2.3.1)', () => {
    const issues = validateDce(resolved());
    expect(codes(issues)).toEqual([]);
    const notice = issues.find((issue) => issue.code === 'DCE_NOT_A_FISCAL_DOCUMENT');
    expect(notice).toMatchObject({ severity: 'aviso', field: 'declaracao' });
    expect(notice?.message).toMatch(/não substitui/u);
    expect(notice?.source).toMatch(/Visão Geral/u);
  });

  it('F4-FIX-DS-C (C-08): nome do remetente ou do destinatário com menos de 2 caracteres é erro (C03 e E04, xNome 2–60)', () => {
    for (const [side, field] of [['sender', 'emit.xNome'], ['recipient', 'dest.xNome']] as const) {
      const issues = validateDce(resolved({ [side]: person({ name: ' A ' }) }));
      expect(codes(issues)).toEqual(['DCE_PARTY_NAME_TOO_SHORT']);
      expect(issues.find((issue) => issue.code === 'DCE_PARTY_NAME_TOO_SHORT')).toMatchObject({ field, source: expect.stringContaining('xNome 2–60') });
    }
    expect(codes(validateDce(resolved({ recipient: person({ name: 'Ze' }) })))).toEqual([]);
  });

  it('limite do item: R$ 100.000.000,00 (I06-10, NT v1.40, rej. 777): no limite passa, 1 centavo acima recusa', () => {
    const at = resolved({ items: [{ description: 'Maquina SINTETICA', ncm: null, quantityDec: '1.0000', unitValueCents: DCE_LIMITS.maxValueCents, additionalInfo: null }] });
    expect(codes(validateDce(at))).toEqual([]);
    const above = resolved({ items: [{ description: 'Maquina SINTETICA', ncm: null, quantityDec: '1.0000', unitValueCents: DCE_LIMITS.maxValueCents + 1, additionalInfo: null }] });
    const issues = validateDce(above);
    expect(codes(issues)).toContain('DCE_ITEM_VALUE_ABOVE_LIMIT');
    expect(issues.find((issue) => issue.code === 'DCE_ITEM_VALUE_ABOVE_LIMIT')).toMatchObject({ field: 'det[1].prod.vProd', source: expect.stringContaining('777') });
  });

  it('limite do total: R$ 100.000.000,00 (W16-10, rej. 776) mesmo com cada item dentro do limite', () => {
    const half = { description: 'Lote SINTETICO', ncm: null, quantityDec: '1.0000', unitValueCents: 6_000_000_000, additionalInfo: null };
    const issues = validateDce(resolved({ items: [half, { ...half }] }));
    expect(codes(issues)).toEqual(['DCE_TOTAL_ABOVE_LIMIT']);
    expect(issues[0]?.source).toContain('776');
  });

  it('itens: de 1 a 999 (H01), descrição 1–120 (I01), NCM de 2 ou 8 dígitos (I02), quantidade 11v0-4 maior que zero, valor inteiro em centavos', () => {
    expect(codes(validateDce(resolved({ items: [] })))).toEqual(['DCE_ITEMS_REQUIRED']);
    const many = Array.from({ length: 1000 }, () => ({ description: 'Item SINTETICO', ncm: null, quantityDec: '1.0000', unitValueCents: 1, additionalInfo: null }));
    expect(codes(validateDce(resolved({ items: many })))).toEqual(['DCE_ITEMS_REQUIRED']);
    const base = { description: 'Item SINTETICO', ncm: null, quantityDec: '1.0000', unitValueCents: 100, additionalInfo: null };
    expect(codes(validateDce(resolved({ items: [{ ...base, description: '   ' }] })))).toEqual(['DCE_ITEM_DESCRIPTION_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, description: 'D'.repeat(121) }] })))).toEqual(['DCE_ITEM_DESCRIPTION_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, ncm: '1234567' }] })))).toEqual(['DCE_ITEM_NCM_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, ncm: '49' }] })))).toEqual([]);
    expect(codes(validateDce(resolved({ items: [{ ...base, ncm: '00000000' }] })))).toEqual([]);
    expect(codes(validateDce(resolved({ items: [{ ...base, quantityDec: '1.00001' }] })))).toEqual(['DCE_ITEM_QUANTITY_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, quantityDec: '0.0000' }] })))).toEqual(['DCE_ITEM_QUANTITY_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, quantityDec: '123456789012' }] })))).toEqual(['DCE_ITEM_QUANTITY_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, unitValueCents: 10.5 }] })))).toEqual(['DCE_ITEM_UNIT_VALUE_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, unitValueCents: -1 }] })))).toEqual(['DCE_ITEM_UNIT_VALUE_INVALID']);
    expect(codes(validateDce(resolved({ items: [{ ...base, additionalInfo: 'I'.repeat(501) }] })))).toEqual(['DCE_ITEM_INFO_TOO_LONG']);
    expect(codes(validateDce(resolved({ additionalInfo: 'C'.repeat(5001) })))).toEqual(['DCE_ADDITIONAL_INFO_TOO_LONG']);
  });

  it('remetente CNPJ contribuinte do ICMS é bloqueado (C02-30, rej. 812); não contribuinte e isento passam', () => {
    const sender = (taxpayer: 'contribuinte' | 'isento' | 'nao_contribuinte') => person({ kind: 'cnpj', document: DCE_SENDER_CNPJ, taxpayer });
    expect(codes(validateDce(resolved({ sender: sender('contribuinte') })))).toEqual(['DCE_SENDER_ICMS_TAXPAYER']);
    expect(codes(validateDce(resolved({ sender: sender('nao_contribuinte') })))).toEqual([]);
    expect(codes(validateDce(resolved({ sender: sender('isento') })))).toEqual([]);
    const issue = validateDce(resolved({ sender: sender('contribuinte') }))[0]!;
    expect(issue.source).toMatch(/C02-30/u);
    expect(issue.message).toMatch(/nota fiscal/u);
  });

  it('remetente CPF só por marketplace ou transportadora; emissão própria é só CNPJ (C02a-20, rej. 407; Anexo III 1.3)', () => {
    expect(codes(validateDce(resolved({ emitterRole: 'marketplace' })))).toEqual([]);
    expect(codes(validateDce(resolved({ emitterRole: 'transportadora', marketplaceSite: null })))).toEqual([]);
    const issues = validateDce(resolved({ emitterRole: 'proprio', marketplaceSite: null }));
    expect(codes(issues)).toContain('DCE_SENDER_CPF_NEEDS_INTERMEDIARY');
  });

  it('emissão própria: o remetente é o próprio estabelecimento (D16-20, rej. 231)', () => {
    const own = (document: string) => resolved({ emitterRole: 'proprio', marketplaceSite: null, sender: person({ kind: 'cnpj', document, name: 'Loja Virtual SINTETICA LTDA' }) });
    expect(codes(validateDce(own(DCE_ISSUER_CNPJ)))).toEqual([]);
    expect(codes(validateDce(own(DCE_SENDER_CNPJ)))).toEqual(['DCE_OWN_SENDER_NOT_ESTABLISHMENT']);
  });

  it('CPF e CNPJ com dígito verificador (C02-10 207, C02a-10 401, E02-10 208, E03-10 237); CNPJ alfanumérico não cabe no PL_DCe v1.00a', () => {
    expect(codes(validateDce(resolved({ sender: person({ document: '52998224726' }) })))).toEqual(['DCE_DOCUMENT_INVALID']);
    expect(codes(validateDce(resolved({ recipient: person({ document: '11111111111', address: { ...BRASILIA } }) })))).toEqual(['DCE_DOCUMENT_INVALID']);
    expect(codes(validateDce(resolved({ recipient: person({ kind: 'cnpj', document: '12345678000196', address: { ...BRASILIA } }) })))).toEqual(['DCE_DOCUMENT_INVALID']);
    const alnum = validateDce(resolved({ recipient: person({ kind: 'cnpj', document: '12ABC34501DE35', address: { ...BRASILIA } }) }));
    expect(codes(alnum)).toContain('DCE_DOCUMENT_ALPHANUMERIC_UNSUPPORTED');
  });

  it('endereço do remetente e do destinatário: campos do leiaute e município da UF (C09-20 273, E10-20 275)', () => {
    expect(codes(validateDce(resolved({ sender: person({ address: { ...GOIANIA, street: '' } }) })))).toEqual(['DCE_ADDRESS_INCOMPLETE']);
    // CEP: obrigatório no emitente (C13), opcional no destinatário (E13, ocorrência 0-1).
    expect(codes(validateDce(resolved({ sender: person({ address: { ...GOIANIA, postalCode: null } }) })))).toEqual(['DCE_ADDRESS_INCOMPLETE']);
    expect(codes(validateDce(resolved({ recipient: person({ address: { ...BRASILIA, postalCode: null } }) })))).toEqual([]);
    expect(codes(validateDce(resolved({ recipient: person({ address: { ...BRASILIA, cityIbge: '3550308' } }) })))).toEqual(['DCE_ADDRESS_CITY_UF_MISMATCH']);
    expect(codes(validateDce(resolved({ recipient: person({ address: { ...BRASILIA, street: 'R'.repeat(61) } }) })))).toEqual(['DCE_ADDRESS_TOO_LONG']);
    const issue = validateDce(resolved({ recipient: person({ address: { ...BRASILIA, cityIbge: '3550308' } }) }))[0]!;
    expect(issue.field).toBe('dest.enderDest.cMun');
  });

  it('marketplace exige o site (D11); transporte por transportadora aceita CNPJ válido (X03) e recusa inválido', () => {
    expect(codes(validateDce(resolved({ marketplaceSite: null })))).toEqual(['DCE_MARKETPLACE_SITE_REQUIRED']);
    expect(codes(validateDce(resolved({ marketplaceSite: 's'.repeat(121) })))).toEqual(['DCE_MARKETPLACE_SITE_REQUIRED']);
    expect(codes(validateDce(resolved({ transport: { mode: 'transportadora', carrierCnpj: DCE_SENDER_CNPJ } })))).toEqual([]);
    expect(codes(validateDce(resolved({ transport: { mode: 'transportadora', carrierCnpj: '11222333000182' } })))).toEqual(['DCE_CARRIER_CNPJ_INVALID']);
    expect(codes(validateDce(resolved({ transport: { mode: 'correios', carrierCnpj: DCE_SENDER_CNPJ } })))).toEqual(['DCE_TRANSPORT_INVALID']);
  });

  it('nome acima de 60 posições vira aviso (será cortado), nunca erro', () => {
    const issues = validateDce(resolved({ sender: person({ name: 'N'.repeat(61) }) }));
    expect(codes(issues)).toEqual([]);
    expect(codes(issues, 'aviso')).toContain('DCE_PARTY_NAME_TRUNCATED');
  });

  it('assertDceDeclaration lança DCE_DECLARATION_INVALID (422) com a lista de erros e deixa os avisos passarem', () => {
    expect(() => assertDceDeclaration(resolved())).not.toThrow();
    try {
      assertDceDeclaration(resolved({ items: [], marketplaceSite: null }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DceError);
      const failure = error as DceError;
      expect(failure.code).toBe('DCE_DECLARATION_INVALID');
      expect(failure.statusCode).toBe(422);
      expect((failure.details?.issues as Array<{ code: string }>).map((issue) => issue.code).sort()).toEqual(['DCE_ITEMS_REQUIRED', 'DCE_MARKETPLACE_SITE_REQUIRED']);
    }
    expect(dceIssueCodes(validateDce(resolved({ items: [] })))).toContain('DCE_ITEMS_REQUIRED');
  });
});
