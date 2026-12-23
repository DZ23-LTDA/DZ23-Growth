import { describe, expect, it } from 'vitest';

import { ProviderDataPolicyError, maskForProvider, providerDataPolicy } from '../api/src/ai/safety/index.js';

import type { ProviderDataInput } from '../api/src/ai/safety/index.js';

// F7-A4: o que pode ir a um provedor de IA. Documentos, contas e chaves são SINTETICO.

const CPF = '529.982.247-25';
const CARD = '4111 1111 1111 1111';
const BOLETO = '00190.00009 01234.567891 23456.789012 3 98760000012345';

const input = (value: string, extra: Partial<ProviderDataInput> = {}): ProviderDataInput => ({
  purpose: 'atendimento', provider: 'deepseek', fields: [{ name: 'mensagem', value }], ...extra,
});
const codeOf = (run: () => unknown): string => {
  try { run(); } catch (error) { if (error instanceof ProviderDataPolicyError) return error.code; throw error; }
  return 'passou';
};

describe('provedor e finalidade', () => {
  it.each(['openai', 'DeepSeek', '', 'deepseek ', 'constructor'])('provedor fora da lista é recusado: "%s"', (provider) => {
    expect(codeOf(() => providerDataPolicy(input('oi', { provider })))).toBe('SOFIA_PROVIDER_NOT_ALLOWED');
  });

  it.each(['deepseek', 'ollama', 'ollama_cloud'])('os provedores que a Sofia usa hoje continuam: %s', (provider) => {
    expect(providerDataPolicy(input('oi', { provider })).fields).toEqual([{ name: 'mensagem', value: 'oi' }]);
  });

  it('foto e áudio não têm provedor liberado (PEND-102)', () => {
    for (const purpose of ['leitura_de_foto', 'transcricao'] as const) {
      expect(codeOf(() => providerDataPolicy(input('x', { purpose, documentKind: 'nota_ou_recibo' })))).toBe('SOFIA_PROVIDER_NOT_ALLOWED');
    }
  });

  it('finalidade desconhecida é recusada', () => {
    expect(codeOf(() => providerDataPolicy(input('x', { purpose: 'treinamento' as never })))).toBe('SOFIA_PROVIDER_PURPOSE_NOT_ALLOWED');
  });

  it('o registro para a trilha diz finalidade, provedor, região e campos, sem o conteúdo', () => {
    const { record } = providerDataPolicy(input(`cpf ${CPF}`));
    expect(record).toEqual({ purpose: 'atendimento', provider: 'deepseek', region: 'a_confirmar', fields: ['mensagem'], masked: { cpf: 1 }, secretsRemoved: 0 });
    expect(providerDataPolicy(input('x', { provider: 'ollama' })).record.region).toBe('servidor_proprio');
  });
});

describe('documento bancário nunca vai (R-F7-09 e R-F7-16)', () => {
  it.each(['boleto', 'comprovante', 'extrato', 'cartao', 'cheque'] as const)('%s é recusado', (documentKind) => {
    expect(codeOf(() => providerDataPolicy(input('x', { purpose: 'leitura_de_foto', documentKind })))).toBe('SOFIA_PROVIDER_DOCUMENT_REFUSED');
    expect(codeOf(() => providerDataPolicy(input('x', { documentKind })))).toBe('SOFIA_PROVIDER_DOCUMENT_REFUSED');
  });

  it('foto sem tipo declarado, ou com tipo inventado, é recusada', () => {
    expect(codeOf(() => providerDataPolicy(input('x', { purpose: 'leitura_de_foto' })))).toBe('SOFIA_PROVIDER_DOCUMENT_KIND_REQUIRED');
    expect(codeOf(() => providerDataPolicy(input('x', { purpose: 'leitura_de_foto', documentKind: 'outro' as never })))).toBe('SOFIA_PROVIDER_DOCUMENT_KIND_REQUIRED');
  });
});

describe('segredo nunca vai', () => {
  it.each(['senha', 'password', 'accessToken', 'api_key', 'certificadoA1', 'pfx', 'client-secret', 'chavePrivada', 'conta_bancaria', 'agencia', 'numeroDoCartao', 'cvv', 'linhaDigitavel'])('campo %s é recusado pelo nome', (name) => {
    expect(codeOf(() => providerDataPolicy(input('', { fields: [{ name, value: 'x' }] })))).toBe('SOFIA_PROVIDER_DATA_REFUSED');
  });

  const secrets = [
    'Authorization: Bearer abc', 'Bearer abc', 'minha senha é abacaxi99', 'senha: abacaxi', 'senha 123456', 'a senha do wifi é casa1234', 'SENHA=abacaxi99',
    'pwd: abacaxi99', 'Cookie: sid=abacaxi99', 'segredo = abacaxi99', 'token = abacaxi99', 'o código de verificação é 482913', 'cvv 123', `-----BEGIN ${'PRIVATE'} KEY-----\nabacaxi99`, ['postgres://u', 'abacaxi99@db.example/x'].join(':'),
    ['sk', 'abacaxi99abacaxi99abacaxi99'].join('-'), ['ghp', 'abacaxi99abacaxi99abacaxi99aa'].join('_'), 'se\u200bnha: abacaxi99', 's\u0435nha: abacaxi99',
  ];
  it.each(secrets)('no meio do texto: recusa por padrão e corta quando pedido: %s', (value) => {
    expect(codeOf(() => providerDataPolicy(input(value)))).toBe('SOFIA_PROVIDER_DATA_REFUSED');
    const result = providerDataPolicy(input(`oi ${value}`, { secretsInText: 'remover' }));
    expect(result.fields[0]?.value).not.toMatch(/abacaxi|Bearer abc|123456|casa1234|482913|cvv 123/u);
    expect(result.fields[0]?.value).toContain('[segredo removido]');
    expect(result.record.secretsRemoved).toBeGreaterThan(0);
  });

  it('o erro não repete o segredo', () => {
    // Sem isto, se o envio deixasse de ser recusado o teste passaria sem conferir nada.
    expect.assertions(1);
    try { providerDataPolicy(input('senha: abacaxi99')); } catch (error) { expect(`${String(error)}${JSON.stringify(error)}`).not.toContain('abacaxi99'); }
  });
});

describe('máscara', () => {
  it.each([
    ['cpf com pontos', `meu cpf é ${CPF}`, 'meu cpf é [CPF ocultado]'],
    ['cpf sem pontos', 'cpf 52998224725', 'cpf [CPF ocultado]'],
    ['cpf com espaços', 'cpf 529 982 247 25', 'cpf [CPF ocultado]'],
    ['cpf com largura zero', 'cpf 529.982\u200b.247-25', 'cpf [CPF ocultado]'],
    ['cpf em largura total', 'cpf \uff15\uff12\uff19.\uff19\uff18\uff12.\uff12\uff14\uff17-\uff12\uff15', 'cpf [CPF ocultado]'],
    ['cpf com dígito errado, mas com cara de cpf', 'cpf 529.982.247-26', 'cpf [CPF ocultado]'],
    ['cnpj', 'cnpj 11.222.333/0001-81', 'cnpj [CNPJ ocultado]'],
    ['cnpj sem pontos', 'cnpj 11222333000181', 'cnpj [CNPJ ocultado]'],
    ['cnpj com letras', 'cnpj 12.ABC.345/01DE-35', 'cnpj [CNPJ ocultado]'],
    ['cartão', `cartão ${CARD}`, 'cartão [cartão ocultado]'],
    ['cartão com traço', 'cartão 4111-1111-1111-1111', 'cartão [cartão ocultado]'],
    ['agência e conta', 'Ag. 1234-5 conta 12345-6', '[conta ocultada] [conta ocultada]'],
    ['conta corrente', 'conta corrente nº 123456', '[conta ocultada]'],
    ['c/c', 'c/c: 98765-X', '[conta ocultada]'],
    ['linha digitável', `boleto ${BOLETO}`, 'boleto [boleto ocultado]'],
    ['Pix copia e cola', 'pague 00020126360014BR.GOV.BCB.PIX0114+5561981003000520400005303986540510.005802BR5909SINTETICO6008BRASILIA62070503***63041D3D agora', 'pague [Pix ocultado] agora'],
    ['chave aleatória', 'pix 22222222-2222-4222-8222-222222222222', 'pix [identificador ocultado]'],
  ])('%s', (_name, text, expected) => {
    expect(maskForProvider(text).text).toBe(expected);
  });

  it.each([
    'R$ 1.234,56 em 10x', 'pedido 4587', 'CEP 01310-100', '(61) 98100-3000', '11 98765-4321', '5511987654321', 'EAN 7891234567895', 'protocolo 20270104123456',
    'vence 20/01/2027', 'minha conta de luz de 150,00', 'conta 3 pra mim', 'quero 2 cookie 500g', 'cookie: chocolate', 'o segredo: manteiga gelada', 'token: não chegou', 'nota 53270112345678000195550010000001231000001230',
  ])('não mascara à toa: %s', (text) => {
    expect(maskForProvider(text)).toEqual({ text, masked: {}, secretsRemoved: 0 });
  });

  it('CPF ou CNPJ só passam quando declarados necessários; cartão e conta nunca', () => {
    const text = `${CPF} e 11.222.333/0001-81 e ${CARD} e conta 12345-6`;
    const { fields, record } = providerDataPolicy(input(text, { need: ['cpf'] }));
    expect(fields[0]?.value).toBe(`${CPF} e [CNPJ ocultado] e [cartão ocultado] e [conta ocultada]`);
    expect(record.masked).toEqual({ cnpj: 1, cartao: 1, conta: 1 });
    expect(codeOf(() => providerDataPolicy(input(text, { need: ['cartao' as never] })))).toBe('SOFIA_PROVIDER_DATA_REFUSED');
  });
});
