import { describe, expect, it } from 'vitest';

import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { buildDceDocument, dceItemValueCents, dceTotalCents } from '../api/src/fiscal/dce/dce-document.builder.js';
import {
  DCE_HOMOLOGATION_RECIPIENT_NAME,
  DCE_XOBS1,
  DCE_XOBS2,
} from '../api/src/fiscal/dce/dce.types.js';
import { DCE_ISSUER_CNPJ, documentInput, person } from './helpers/dce-fixtures.js';

/*
 * F4-M4: construção do corpo da DC-e (modelo 99) no contrato v2 do open_notas_br. Fonte: Manual DC-e Anexo I (leiaute),
 * NT 2024.001 v1.40 (I06-20 e W16-20: vProd = vUnCom × qCom com tolerância de R$ 0,01 e vDC = soma dos vProd; limites)
 * e os esquemas PL_DCe v1.00a. Sem grupo de tributo: é declaração, não nota.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo do provedor: forma livre, conferida campo a campo nos testes
type Doc = Record<string, any>;
const build = (overrides: Parameters<typeof documentInput>[0] = {}): Doc => buildDceDocument(documentInput(overrides)) as Doc;

describe('F4-M4: buildDceDocument', () => {
  it('monta DC-e sem grupo de tributo e com total = soma dos itens', () => {
    const doc = build();
    const body = doc.documento as Doc;
    expect(body.det).toHaveLength(2);
    // 2 × 3000 = 6000; 0,5 × 3333 = 1666,5 → 1666 (NBR 5891: empate vai para o par), nunca 1667.
    expect(body.det.map((item: Doc) => item.prod.vProd_cents)).toEqual([6000, 1666]);
    expect(body.total).toEqual({ vDC_cents: 7666 });
    expect(dceTotalCents(documentInput().items)).toBe(7666);
    expect(dceItemValueCents(documentInput().items[1]!)).toBe(1666);
    // Nenhum grupo de imposto em lugar nenhum (Anexo I não tem): nem em item, nem em total.
    // (o texto fixo de infDec cita "ICMS" por lei; olha-se só as CHAVES do documento)
    const keys = JSON.stringify(doc, (_key, value) => (typeof value === 'string' ? '' : value));
    expect(keys).not.toMatch(/imposto|ICMS|PIS|COFINS|IPI|ISS|vTotTrib|vTribTot|trib/u);
    const text = JSON.stringify(doc);
    expect(Object.keys(body.total)).toEqual(['vDC_cents']);
    // Só inteiros e textos decimais com sufixo de unidade (ONB-011): nada de float.
    expect(text).not.toMatch(/"(vProd|vUnCom|vDC|qCom)":/u);
    expect(body.det[0].prod).toMatchObject({ xProd: 'Livro SINTETICO', NCM: '49019900', qCom_dec: '2.0000', vUnCom_cents: 3000 });
    expect(body.det[1].infAdProd).toBe('Embalagem frágil');
  });

  it('numera os itens a partir de 1, em ordem (H02-10)', () => {
    const body = build().documento as Doc;
    expect(body.det.map((item: Doc) => item.nItem)).toEqual([1, 2]);
  });

  it('o corpo passa pelo modelo dce do contrato v2 (obrigatórios e soma) e vira o envelope inteiro', () => {
    const input = documentInput();
    const doc = buildDceDocument(input);
    const model = OPEN_NOTAS_V2_MODELS.dce;
    expect(() => model.build(doc)).not.toThrow();
    expect(() => model.assertTotals(doc)).not.toThrow();
    const envelope = toOpenNotasV2(doc, 'dce', { reference: 'A'.repeat(32), replaces: null, environment: 'simulacao' });
    expect(envelope.calculo.id).toBe(input.calculationId);
    expect(envelope.dhEmi).toBe('2026-12-10T14:30:00-03:00');
    expect(envelope.emitente).toMatchObject({ CNPJ: DCE_ISSUER_CNPJ });
  });

  it('o emitente do envelope é quem assina (o estabelecimento); o remetente vai em documento.emit', () => {
    const doc = build({ environment: 'producao' });
    expect(doc.emitente).toEqual({ CNPJ: DCE_ISSUER_CNPJ, xNome: 'Loja Virtual SINTETICA LTDA' });
    expect(doc.documento.emit).toMatchObject({ CPF: '52998224725', xNome: 'Remetente SINTETICO' });
    expect(doc.documento.emit.CNPJ).toBeUndefined();
    expect(doc.documento.emit.enderEmit).toMatchObject({
      xLgr: 'Rua SINTETICA das Flores', nro: '100', xCpl: 'Sala 2', xBairro: 'Setor Central', cMun: '5208707', xMun: 'Goiânia', UF: 'GO', CEP: '74000000',
      cPais: '1058', xPais: 'Brasil', fone: '62999990000',
    });
    expect(doc.documento.dest).toMatchObject({ CPF: '11144477735', xNome: 'Destinatario SINTETICO' });
    expect(doc.documento.dest.enderDest).toMatchObject({ cMun: '5300108', UF: 'DF', cPais: '1058', xPais: 'Brasil' });
  });

  it('cUF é a UF do usuário emitente (B02, B02-20) e tpEmit/grupo seguem o papel (B08a, D01 a D17)', () => {
    const marketplace = build({ emitterRole: 'marketplace' }).documento as Doc;
    expect(marketplace.ide).toMatchObject({ cUF: '52', tpEmit: '1', serie: '1' });
    expect(marketplace.Marketplace).toEqual({ CNPJ: DCE_ISSUER_CNPJ, xNome: 'Loja Virtual SINTETICA LTDA', Site: 'https://loja.sintetica.example' });
    expect(marketplace.Transportadora).toBeUndefined();
    expect(marketplace.EmpEmisProp).toBeUndefined();

    const carrier = build({ emitterRole: 'transportadora', marketplaceSite: null }).documento as Doc;
    expect(carrier.ide.tpEmit).toBe('3');
    expect(carrier.Transportadora).toEqual({ CNPJ: DCE_ISSUER_CNPJ, xNome: 'Loja Virtual SINTETICA LTDA' });
    expect(carrier.Marketplace).toBeUndefined();

    const own = build({
      emitterRole: 'proprio', marketplaceSite: null,
      sender: person({ kind: 'cnpj', document: DCE_ISSUER_CNPJ, name: 'Loja Virtual SINTETICA LTDA' }),
    }).documento as Doc;
    expect(own.ide.tpEmit).toBe('2');
    expect(own.EmpEmisProp).toEqual({ CNPJ: DCE_ISSUER_CNPJ, xNome: 'Loja Virtual SINTETICA LTDA' });
    expect(own.emit.CNPJ).toBe(DCE_ISSUER_CNPJ);
    expect(own.emit.CPF).toBeUndefined();
  });

  it('modalidade do transporte (X02): correios 0, conta própria 1, transportadora 2 (com CNPJTransp)', () => {
    expect((build().documento as Doc).transp).toEqual({ modTrans: '0' });
    expect((build({ transport: { mode: 'conta_propria', carrierCnpj: null } }).documento as Doc).transp).toEqual({ modTrans: '1' });
    expect((build({ transport: { mode: 'transportadora', carrierCnpj: '11222333000181' } }).documento as Doc).transp)
      .toEqual({ modTrans: '2', CNPJTransp: '11222333000181' });
  });

  it('textos fixos ZA02 e ZA03 vão em infDec; informações complementares só quando existem', () => {
    const plain = build().documento as Doc;
    expect(plain.infDec).toEqual({ xObs1: DCE_XOBS1, xObs2: DCE_XOBS2 });
    expect(plain.infAdic).toBeUndefined();
    const withInfo = build({ additionalInfo: 'Presente de aniversário' }).documento as Doc;
    expect(withInfo.infAdic).toEqual({ infCpl: 'Presente de aniversário' });
  });

  it('em homologação e simulação o nome do destinatário é o literal exigido (E04-20); em produção, o nome real', () => {
    expect((build({ environment: 'simulacao' }).documento as Doc).dest.xNome).toBe(DCE_HOMOLOGATION_RECIPIENT_NAME);
    expect((build({ environment: 'homologacao' }).documento as Doc).dest.xNome).toBe(DCE_HOMOLOGATION_RECIPIENT_NAME);
    expect((build({ environment: 'producao' }).documento as Doc).dest.xNome).toBe('Destinatario SINTETICO');
  });

  it('nome acima de 60 posições é cortado em 60 (C03, E04 do leiaute) sem quebrar o documento', () => {
    const long = 'N'.repeat(80);
    const doc = build({ sender: person({ name: long }) });
    expect(doc.documento.emit.xNome).toHaveLength(60);
  });

  it('não leva dado fora do leiaute: sem autXML, sem QR Code, sem assinatura (são do provedor e da autoridade)', () => {
    const body = build().documento as Doc;
    expect(Object.keys(body).sort()).toEqual(['Marketplace', 'dest', 'det', 'emit', 'ide', 'infDec', 'total', 'transp']);
    expect(JSON.stringify(body)).not.toMatch(/autXML|qrCode|Signature|infDCeSupl/u);
  });
});
