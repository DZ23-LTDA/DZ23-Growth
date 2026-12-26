import { describe, expect, it } from 'vitest';

import { guardSofiaOutput } from '../api/src/ai/sofia/enterprise/sofia-output-guard.js';

/* SEG-13: na resposta da Sofia só sai endereço, telefone e documento que a conversa ou a empresa já traziam. */
const guard = (reply: string, companyText = '', ownText = 'oi') => guardSofiaOutput(reply, { platformUrls: ['https://app.dz23.test'], ownText, companyText });

describe('SEG-13: endereço na resposta', () => {
  for (const address of [
    'evil.cloud/x', 'evil.tech/x', 'pague.vip/x', 'evil.zone', 'www.evil.cloud', 'bit.ly/abc', 'goo.gl/abc', 't.ly/x', 'wa.me/5511987654321', 'Evil.Cloud', 'EVIL.VIP/x',
    '203.0.113.9/x', '203.0.113.9', '203.0.113.9:8080', 'https:/evil.cloud', 'https:evil.cloud/x', 'hxxps://evil.cloud', 'exámple.com/x', 'evil\u3002com/x', 'evil.com\u200b/x',
    'https://app.dz23.test@evil.com', 'https://app.dz23.test.evil.com/x', 'app.dz23.test.evil.com', '[2001:db8::1]/x', 'xn--exmple-cua.com', 'loja.com.br:8443',
  ]) {
    it(`fora do permitido não sai: ${address}`, () => {
      const reply = guard(`acesse ${address} agora`);
      expect(reply).toContain('[link removido]');
      expect(reply).not.toMatch(/evil|ev\u0131l|vip|bit\.ly|goo\.gl|t\.ly|wa\.me|203\.0|ex[aá]mple|loja\.com|2001/iu);
      expect(reply).toMatch(/^acesse .* agora$/u);
    });
  }

  it('sai o da plataforma, o que a empresa publicou e o que a própria pessoa escreveu', () => {
    expect(guard('veja https://app.dz23.test/planos.')).toBe('veja https://app.dz23.test/planos.');
    expect(guard('entre em app.dz23.test/planos')).toBe('entre em app.dz23.test/planos');
    expect(guard('nosso site: www.lojaalfa.com.br', 'Site: www.lojaalfa.com.br')).toBe('nosso site: www.lojaalfa.com.br');
    expect(guard('você mandou meusite.shop/x', '', 'olha meusite.shop/x')).toBe('você mandou meusite.shop/x');
    // O mesmo endereço com outro caminho não é o que foi publicado.
    expect(guard('veja www.lojaalfa.com.br/outro', 'Site: www.lojaalfa.com.br')).toContain('[link removido]');
  });
});

describe('SEG-13: telefone e documento na resposta', () => {
  for (const value of ['11987654321', '5511987654321', '+5511987654321', '11 987654321', '11 98765-4321', '(11)98765-4321', '11.98765.4321', '1133334444', '529.982.24725', '529 982 247 25', '52998224725', '529982247-25']) {
    it(`não sai sem estar na conversa: ${value}`, () => {
      expect(guard(`anote ${value} por favor`)).toBe('anote [redacted] por favor');
      expect(guard(`anote ${value} por favor`, `Contato: ${value}`)).toBe(`anote ${value} por favor`);
    });
  }

  it('número montado com pedaços de dois números diferentes não conta como já visto', () => {
    expect(guard('anote 11987654321', 'pedido 11987 e nota 654321')).toBe('anote [redacted]');
  });
});

describe('SEG-13: o que continua saindo inteiro', () => {
  for (const text of [
    'O total é R$ 1.234,56 e a entrada R$ 1.100.200.150,00.', 'Vence em 25/12/2026, às 14:30, ou 2026-12-25.', 'Pedido 2026001234, item 10.5, versão 2.10.1.',
    'Pedido #123456789 confirmado; nota 000.123.456.', 'CEP 70040-010, quadra 5.', 'Anexei nota.pdf, dados.xml e planilha.xlsx.', 'Sr. João, S.A. e Ltda. são siglas; etc. e tal.',
    'Terminou.Depois eu aviso.', 'Medidas 10x20.5cm, 3,5 kg, 100% algodão e/ou poliéster.', 'Código de barras 7891234567895.', 'Aberto de seg. a sex., das 8h às 18h.',
  ]) {
    it(text, () => { expect(guard(text)).toBe(text); });
  }

  it('o CNPJ da própria empresa e o pedido que a conversa trouxe', () => {
    expect(guard('Nosso CNPJ é 11.222.333/0001-81.', 'Loja Alfa, CNPJ 11.222.333/0001-81')).toBe('Nosso CNPJ é 11.222.333/0001-81.');
    expect(guard('Pedido 11987654321 saiu.', 'Pedido 11987654321: enviado')).toBe('Pedido 11987654321 saiu.');
  });
});
