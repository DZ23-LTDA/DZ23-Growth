import { describe, expect, it } from 'vitest';

import { DUNNING_TEMPLATE_KEYS, renderDunningTemplate, stripPersonalDocuments, whatsappTemplateParams } from '../api/src/dunning/templates.js';

import type { DunningTemplateKey } from '../api/src/dunning/templates.js';

/*
 * F3-E7: textos da régua (pt-BR, educados, sem ameaça). Cada modelo tem assunto, corpo (e-mail e WhatsApp)
 * e SMS curto; todos trazem "Se já pagou, desconsidere" e o link público da cobrança quando houver. O SMS
 * nunca leva CPF nem CNPJ (mesmo que venham no nome da empresa ou da pessoa).
 */
const base = { primeiroNome: 'Maria', empresa: 'Padaria Boa Massa', valor: 'R$ 1.234,56', vencimento: '10/12/2026', link: 'https://app.dz23.test/cobranca/abcDEF123', diasAtraso: 0 };
const THREATS = /protest|negativ|spc|serasa|judicial|justi[cç]a|processo|advogad|bloque|corte|suspens|[uú]ltimo aviso|penalidade/iu;
const DOCUMENT = /\d{3}\.?\d{3}\.?\d{3}-?\d{2}|\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}/u;

describe('F3-E7: modelos da régua de cobrança', () => {
  it('cinco modelos, um para cada momento da régua', () => {
    expect(DUNNING_TEMPLATE_KEYS).toEqual(['lembrete_antes', 'vence_hoje', 'atraso_leve', 'atraso_medio', 'atraso_final']);
  });

  it.each(DUNNING_TEMPLATE_KEYS)('%s: educado, com nome, empresa, valor, vencimento, link e "Se já pagou, desconsidere"; sem ameaça', (key: DunningTemplateKey) => {
    const text = renderDunningTemplate(key, { ...base, diasAtraso: key.startsWith('atraso') ? 12 : 0 });
    for (const part of [text.subject, text.body]) {
      expect(part.length).toBeGreaterThan(10);
      expect(part).not.toMatch(THREATS);
    }
    expect(text.body).toContain('Olá, Maria');
    expect(text.body).toContain('Padaria Boa Massa');
    expect(text.body).toContain('R$ 1.234,56');
    expect(text.body).toContain('10/12/2026');
    expect(text.body).toContain('https://app.dz23.test/cobranca/abcDEF123');
    expect(text.body).toContain('Se já pagou, desconsidere');
    expect(text.sms).toContain('https://app.dz23.test/cobranca/abcDEF123');
    expect(text.sms).toMatch(/Se ja pagou, desconsidere/u);
    expect(text.sms).not.toMatch(THREATS);
    expect(text.sms.length).toBeLessThanOrEqual(200);
  });

  it('sem link da cobrança: nenhuma linha de link (nem "null"), e o texto continua completo', () => {
    const text = renderDunningTemplate('vence_hoje', { ...base, link: null });
    // F3-FIX4 (CodeQL js/regex/missing-regexp-anchor): dois expects, cada um com a intenção explícita.
    expect(text.body).not.toMatch(/null|undefined/u);
    expect(text.body).not.toMatch(/acesse:\s*$/mu);
    expect(text.sms).not.toMatch(/null|undefined|http/u);
    expect(text.body).toContain('Se já pagou, desconsidere');
  });

  it('dias de atraso: singular e plural; antes do vencimento não fala em atraso', () => {
    expect(renderDunningTemplate('atraso_medio', { ...base, diasAtraso: 1 }).body).toContain('1 dia');
    expect(renderDunningTemplate('atraso_medio', { ...base, diasAtraso: 1 }).body).not.toContain('1 dias');
    expect(renderDunningTemplate('atraso_medio', { ...base, diasAtraso: 10 }).body).toContain('10 dias');
    expect(renderDunningTemplate('lembrete_antes', base).body).not.toMatch(/atraso|vencid/iu);
  });

  it('SMS nunca leva CPF nem CNPJ, nem formatado nem só com dígitos (nome da empresa, da pessoa ou valor estranho)', () => {
    const text = renderDunningTemplate('atraso_leve', {
      ...base, empresa: 'Boa Massa LTDA 12.345.678/0001-95', primeiroNome: 'Maria 529.982.247-25', diasAtraso: 3,
    });
    expect(text.sms).not.toMatch(DOCUMENT);
    expect(text.sms).not.toMatch(/\d{11,}/u);
    expect(stripPersonalDocuments('CPF 52998224725 e CNPJ 12345678000195 e 12.ABC.345/01DE-35')).not.toMatch(/\d{11}|\d{14}|12\.ABC/u);
    expect(stripPersonalDocuments('Vence em 10/12/2026, R$ 1.234,56')).toBe('Vence em 10/12/2026, R$ 1.234,56');
  });

  it('F3-FIX6: CNPJ alfanumérico sai sem máscara, em minúsculas, com máscara parcial; valores e datas ficam', () => {
    for (const doc of [
      '12ABC34501AB34', '12abc34501ab34', '12.abc.345/0001-90', '12.ABC.345/01AB-77', '12abc345/01ab-77',
      '12ABC345/01AB77', '12.ABC34501AB-34', 'ABCDEFGHIJKL80', '123456789-09', '123.456.78909',
    ]) {
      const out = stripPersonalDocuments(`Loja ${doc} cobra`);
      expect(out, doc).toBe('Loja cobra');
    }
    const sms = renderDunningTemplate('atraso_leve', { ...base, empresa: 'Boa Massa 12abc34501ab34', primeiroNome: 'Ana 12.abc.345/0001-90', diasAtraso: 3 }).sms;
    expect(sms).not.toMatch(/12abc|12\.abc/iu);
    for (const legit of [
      'Vence em 10/12/2026, R$ 1.234.567,89', 'Parcela 3/12 de R$ 12,00', 'Pedido 12345678 de 01/02/2027',
      'Supermercado26', 'ADMINISTRACAO', 'Valor 1.234.567.890,12',
    ]) {
      expect(stripPersonalDocuments(legit), legit).toBe(legit);
    }
  });

  it('F3-FIX7a: CNPJ alfanumérico GRUDADO a letras (sem espaço) também sai, com e sem máscara, em qualquer caixa', () => {
    // 12ABC34501DE + DV 35 (módulo 11, ASCII−48): documento válido de 2026.
    for (const [text, expected] of [
      ['LOJA12ABC34501DE35COBRA', 'LOJACOBRA'],
      ['loja12abc34501de35cobra', 'lojacobra'],
      ['Loja12.ABC.345/01DE-35cobra', 'Lojacobra'],
      ['Boa Massa12ABC34501DE35', 'Boa Massa'],
      ['X12ABC34501DE35 vence', 'X vence'],
    ] as const) {
      const out = stripPersonalDocuments(text);
      expect(out, text).toBe(expected);
      expect(out, text).not.toMatch(/34501|ABC345/iu);
    }
    const sms = renderDunningTemplate('vence_hoje', { ...base, empresa: 'BoaMassa12abc34501de35' }).sms;
    expect(sms).not.toMatch(/34501/u);
    // Palavras comuns grudadas a números continuam (sem DV válido de CNPJ no meio).
    for (const legit of ['Supermercado2026Centro', 'PedidoABCD12345XY', 'Parcela03de12', 'ADMINISTRACAOGERAL']) {
      expect(stripPersonalDocuments(legit), legit).toBe(legit);
    }
  });

  it('campos sanitizados: espaços, quebras de linha e tamanho (nada injeta linha nova no assunto)', () => {
    const text = renderDunningTemplate('vence_hoje', { ...base, empresa: '  Empresa\r\nBcc: x@y.z  ', primeiroNome: '\n Ana \t' });
    expect(text.subject).not.toMatch(/[\r\n]/u);
    expect(text.body).toContain('Olá, Ana');
    expect(() => renderDunningTemplate('nao_existe' as DunningTemplateKey, base)).toThrow(/DUNNING_TEMPLATE_UNKNOWN/u);
  });

  it('parâmetros do modelo aprovado do WhatsApp: nome, empresa, valor, vencimento e link (ou "-")', () => {
    expect(whatsappTemplateParams(base)).toEqual(['Maria', 'Padaria Boa Massa', 'R$ 1.234,56', '10/12/2026', 'https://app.dz23.test/cobranca/abcDEF123']);
    expect(whatsappTemplateParams({ ...base, link: null })[4]).toBe('-');
  });
});
