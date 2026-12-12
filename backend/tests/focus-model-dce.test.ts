import { describe, expect, it } from 'vitest';

import { buildDceDocument } from '../api/src/fiscal/dce/dce-document.builder.js';
import { DCE_HOMOLOGATION_RECIPIENT_NAME, DCE_XOBS1, DCE_XOBS2 } from '../api/src/fiscal/dce/dce.types.js';
import { openFocusEnvelope } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import { FocusPayloadError } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { translateDce } from '../api/src/fiscal/providers/focus/models/dce.js';
import { DCE_ISSUER_CNPJ, DCE_RECIPIENT_CPF, DCE_SENDER_CPF, documentInput, person } from './helpers/dce-fixtures.js';

import type { DceDocumentInput } from '../api/src/fiscal/dce/dce.types.js';
import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE: o envelope do contrato v2 que o builder REAL da DC-e monta (F4-M4) traduzido para o corpo de
 * `POST /v2/dce` da Focus NFe, só com os campos que a Focus documenta. Dados SINTETICOS.
 */
type Body = Record<string, unknown> & { itens: Array<Record<string, string>> };
type Tree = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- ajuste solto do envelope nos testes

const CITIES: Readonly<Record<string, string>> = { 5208707: 'Goiânia', 5300108: 'Brasília' };
const ctx = (overrides: Partial<FocusTranslationContext> = {}): FocusTranslationContext => ({
  cityName: async (ibge) => CITIES[ibge] ?? null,
  rntrc: null,
  ...overrides,
});

/** Itens com NCM (a Focus exige `codigo_ncm`). 2 × R$ 30,00 = 60,00; 0,5 × R$ 33,33 = 16,66 (NBR 5891). */
const ITEMS: DceDocumentInput['items'] = [
  { description: 'Livro SINTETICO', ncm: '49019900', quantityDec: '2.0000', unitValueCents: 3000, additionalInfo: null },
  { description: 'Caneca SINTETICA', ncm: '69120000', quantityDec: '0.5000', unitValueCents: 3333, additionalInfo: 'Embalagem frágil' },
];

const envelopeOf = (overrides: Partial<DceDocumentInput> = {}): Tree => structuredClone(buildDceDocument(documentInput({ items: ITEMS, ...overrides }))) as Tree;

async function translate(doc: Tree, context = ctx()): Promise<Body> {
  return await translateDce(openFocusEnvelope(doc as unknown as ProviderDocument, 'dce'), context) as Body;
}

async function failure(run: Promise<unknown>): Promise<FocusPayloadError> {
  const error = await run.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(FocusPayloadError);
  return error as FocusPayloadError;
}

describe('F4-FOCUS-PONTE: DC-e (99) → POST /v2/dce', () => {
  it('marketplace: emitente, remetente, destinatário, itens, total, transporte e textos fixos', async () => {
    const body = await translate(envelopeOf({ additionalInfo: 'Pedido SINTETICO 123' }));
    expect(body).toMatchObject({
      data_emissao: '2026-12-10T14:30:00-03:00', serie: '1', tipo_emitente: '1',
      cnpj_emitente: DCE_ISSUER_CNPJ, nome_emitente: 'Loja Virtual SINTETICA LTDA',
      cnpj_marketplace: DCE_ISSUER_CNPJ, nome_marketplace: 'Loja Virtual SINTETICA LTDA', site_marketplace: 'https://loja.sintetica.example',
      cpf_remetente: DCE_SENDER_CPF, nome_remetente: 'Remetente SINTETICO', logradouro_remetente: 'Rua SINTETICA das Flores', numero_remetente: '100',
      complemento_remetente: 'Sala 2', bairro_remetente: 'Setor Central', codigo_municipio_remetente: '5208707', municipio_remetente: 'Goiânia',
      uf_remetente: 'GO', cep_remetente: '74000000', codigo_pais_remetente: '1058', nome_pais_remetente: 'Brasil', telefone_remetente: '62999990000',
      cpf_destinatario: DCE_RECIPIENT_CPF, nome_destinatario: DCE_HOMOLOGATION_RECIPIENT_NAME, logradouro_destinatario: 'Quadra SINTETICA 5',
      numero_destinatario: 'S/N', bairro_destinatario: 'Asa Sul', codigo_municipio_destinatario: '5300108', municipio_destinatario: 'Brasília',
      uf_destinatario: 'DF', cep_destinatario: '70000000', codigo_pais_destinatario: '1058', nome_pais_destinatario: 'Brasil',
      valor_total: '76.66', modalidade_transporte: '0', informacoes_adicionais: 'Pedido SINTETICO 123',
      observacao1: DCE_XOBS1, observacao2: DCE_XOBS2,
    });
    expect(body.itens).toEqual([
      { numero: '1', descricao_produto: 'Livro SINTETICO', codigo_ncm: '49019900', quantidade: '2.0000', valor_unitario: '30.00', valor_produto: '60.00' },
      { numero: '2', descricao_produto: 'Caneca SINTETICA', codigo_ncm: '69120000', quantidade: '0.5000', valor_unitario: '33.33', valor_produto: '16.66',
        informacoes_adicionais: 'Embalagem frágil' },
    ]);
    expect(body).not.toHaveProperty('complemento_destinatario');
    expect(body).not.toHaveProperty('telefone_destinatario');
    expect(body).not.toHaveProperty('cnpj_transporte');
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/_cents|_dec|"calculo"|aaaaaaaa-aaaa|"cUF"|Marketplace"|infDec|enderEmit/u);
    expect(Object.keys(body).filter((key) => /token|senha|password|secret|certificado/iu.test(key))).toEqual([]);
  });

  it('produção: nome real e e-mail do destinatário', async () => {
    const body = await translate(envelopeOf({
      environment: 'producao',
      recipient: person({ partyId: '44444444-4444-4444-8444-444444444444', document: DCE_RECIPIENT_CPF, name: 'Destinatario SINTETICO', email: 'dest@sintetico.example' }),
    }));
    expect(body).toMatchObject({ nome_destinatario: 'Destinatario SINTETICO', email_destinatario: 'dest@sintetico.example', municipio_destinatario: 'Goiânia' });
  });

  it('transportadora (tpEmit 3) com CNPJ do transporte e emissão própria (tpEmit 2)', async () => {
    const carrier = await translate(envelopeOf({ emitterRole: 'transportadora', marketplaceSite: null, transport: { mode: 'transportadora', carrierCnpj: '11222333000181' } }));
    expect(carrier).toMatchObject({
      tipo_emitente: '3', cnpj_transportadora: DCE_ISSUER_CNPJ, nome_transportadora: 'Loja Virtual SINTETICA LTDA',
      modalidade_transporte: '2', cnpj_transporte: '11222333000181',
    });
    expect(carrier).not.toHaveProperty('cnpj_marketplace');
    const own = await translate(envelopeOf({
      emitterRole: 'proprio', marketplaceSite: null, transport: { mode: 'conta_propria', carrierCnpj: null },
      sender: person({ kind: 'cnpj', document: DCE_ISSUER_CNPJ, name: 'Loja Virtual SINTETICA LTDA' }),
    }));
    expect(own).toMatchObject({
      tipo_emitente: '2', cnpj_emitente: DCE_ISSUER_CNPJ, nome_emitente: 'Loja Virtual SINTETICA LTDA', cnpj_remetente: DCE_ISSUER_CNPJ, modalidade_transporte: '1',
    });
    expect(own).not.toHaveProperty('cpf_remetente');
    expect(own).not.toHaveProperty('cnpj_transportadora');
  });

  it('emissão própria com o grupo EmpEmisProp diferente de quem assina: recusa', async () => {
    const doc = envelopeOf({ emitterRole: 'proprio', marketplaceSite: null });
    doc.documento.EmpEmisProp.CNPJ = '11222333000181';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.EmpEmisProp.CNPJ');
    expect(error.message).toContain('nada foi enviado');
  });

  it('item sem NCM: a Focus exige `codigo_ncm` → recusa e nada é enviado', async () => {
    const doc = envelopeOf({ items: [ITEMS[0]!, { ...ITEMS[1]!, ncm: null }] });
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.det.1.prod.NCM');
    expect(error.message).toContain('nada foi enviado');
  });

  it('destinatário sem CEP: a Focus exige `cep_destinatario` → recusa', async () => {
    const doc = envelopeOf();
    delete doc.documento.dest.enderDest.CEP;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.dest.enderDest.CEP');
  });

  it('nome do município ausente no envelope: vem da tabela oficial; fora da tabela, recusa com o código', async () => {
    const doc = envelopeOf();
    delete doc.documento.dest.enderDest.xMun;
    expect(await translate(structuredClone(doc))).toMatchObject({ municipio_destinatario: 'Brasília' });
    const error = await failure(translate(doc, ctx({ cityName: async () => null })));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.message).toContain('5300108');
    expect(error.field).toBe('municipio_destinatario');
  });

  it('campo desconhecido no envelope → FOCUS_PAYLOAD_UNMAPPED citando o caminho', async () => {
    const doc = envelopeOf();
    doc.documento.det[0].prod.cEAN = '7890000000000';
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_UNMAPPED');
    expect(error.field).toBe('documento.det.0.prod.cEAN');
    expect(error.message).toContain('documento.det.0.prod.cEAN');
  });

  it('dinheiro fora de centavos inteiros → FOCUS_PAYLOAD_INVALID', async () => {
    const doc = envelopeOf();
    doc.documento.det[0].prod.vUnCom_cents = 30.5;
    const error = await failure(translate(doc));
    expect(error.code).toBe('FOCUS_PAYLOAD_INVALID');
    expect(error.field).toBe('documento.det.0.prod.vUnCom_cents');
  });
});
