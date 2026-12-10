import { describe, expect, it } from 'vitest';

import { buildTxid, crc16Ccitt, detectPixKey, isValidBrCode, isValidTxid } from '../shared/src/pix.js';

/*
 * F3-A2: formatos do Pix (chave, txid, BR Code). Sem rede: só texto.
 *
 * Fixture do BR Code: exemplo de QR Code estático do "Manual de Padrões para Iniciação do Pix" do
 * Banco Central, seção 2.6.3 (https://www.bcb.gov.br/content/estabilidadefinanceira/pix/Regulamento_Pix/II_ManualdePadroesparaIniciacaodoPix.pdf),
 * CRC 1D3D — conferido também por implementação independente em Python (evidência F03/A2).
 */
const BCB_STATIC_EXAMPLE = '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D';

describe('crc16Ccitt', () => {
  it('valor de conferência do CRC-16/CCITT-FALSE ("123456789" → 29B1)', () => {
    expect(crc16Ccitt('123456789')).toBe('29B1');
  });

  it('confere com o exemplo do Manual do BR Code do BCB', () => {
    expect(crc16Ccitt(BCB_STATIC_EXAMPLE.slice(0, -4))).toBe('1D3D');
  });

  it('sempre 4 hexadecimais maiúsculos', () => {
    expect(crc16Ccitt('')).toBe('FFFF');
    expect(crc16Ccitt('x')).toMatch(/^[0-9A-F]{4}$/u);
  });

  it('usa os bytes UTF-8 (nome com acento)', () => {
    // "é" são 2 bytes em UTF-8; o CRC sobre os bytes difere do CRC sobre os códigos de caractere.
    expect(crc16Ccitt('é')).toBe(crc16CcittReference(new TextEncoder().encode('é')));
  });
});

describe('isValidBrCode', () => {
  it('aceita o exemplo oficial', () => {
    expect(isValidBrCode(BCB_STATIC_EXAMPLE)).toBe(true);
  });

  it('CRC em minúsculas também vale (o CRC é hexadecimal)', () => {
    expect(isValidBrCode(`${BCB_STATIC_EXAMPLE.slice(0, -4)}1d3d`)).toBe(true);
  });

  it('recusa CRC errado, payload alterado, TLV quebrado e sem cabeçalho 000201', () => {
    expect(isValidBrCode(`${BCB_STATIC_EXAMPLE.slice(0, -4)}1D3E`)).toBe(false);
    expect(isValidBrCode(BCB_STATIC_EXAMPLE.replace('Fulano', 'Ciclano'))).toBe(false);
    const truncatedTlv = '0002012658br.gov.bcb.pix6304';
    expect(isValidBrCode(`${truncatedTlv}${crc16Ccitt(truncatedTlv)}`)).toBe(false);
    const noHeader = '26580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400006304';
    expect(isValidBrCode(`${noHeader}${crc16Ccitt(noHeader)}`)).toBe(false);
    expect(isValidBrCode('')).toBe(false);
    expect(isValidBrCode(42 as unknown as string)).toBe(false);
  });

  // Auditoria Codex da onda 0 (MÉDIO): só o CRC certo não basta — exige os campos obrigatórios do
  // Manual de Padrões para Iniciação do Pix (BCB): 00 = "01", 26–51 com GUI br.gov.bcb.pix (e chave 01
  // ou URL 25), 52, 53 = "986", 58 = "BR", 59, 60 e 62 com o 05.
  const withCrc = (body: string) => `${body}6304${crc16Ccitt(`${body}6304`)}`;
  const BCB_BODY = BCB_STATIC_EXAMPLE.slice(0, -8);

  it('recusa BR Code só com o CRC certo (0002016304AAE6)', () => {
    expect(withCrc('000201')).toBe('0002016304AAE6');
    expect(isValidBrCode('0002016304AAE6')).toBe(false);
  });

  it('a fixture reconstruída a partir do corpo continua válida', () => {
    expect(withCrc(BCB_BODY)).toBe(BCB_STATIC_EXAMPLE);
  });

  it.each([
    ['sem 26 (conta do recebedor)', BCB_BODY.replace('26580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000', '')],
    ['26 com outro GUI', BCB_BODY.replace('0014br.gov.bcb.pix', '0014br.gov.xxx.pix')],
    ['26 sem chave nem URL', BCB_BODY.replace('26580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000', '26180014br.gov.bcb.pix')],
    ['sem 52', BCB_BODY.replace('52040000', '')],
    ['53 diferente de 986', BCB_BODY.replace('5303986', '5303840')],
    ['sem 53', BCB_BODY.replace('5303986', '')],
    ['58 diferente de BR', BCB_BODY.replace('5802BR', '5802US')],
    ['sem 59', BCB_BODY.replace('5913Fulano de Tal', '')],
    ['sem 60', BCB_BODY.replace('6008BRASILIA', '')],
    ['sem 62', BCB_BODY.replace('62070503***', '')],
    ['62 sem 05', BCB_BODY.replace('62070503***', '62070803***')],
    ['00 diferente de 01', `000202${BCB_BODY.slice(6)}`],
    ['54 fora do formato decimal', BCB_BODY.replace('5303986', '53039865405abcde')],
  ])('recusa com CRC certo: %s', (_name, body) => {
    expect(isValidBrCode(withCrc(body))).toBe(false);
  });

  it('aceita cobrança dinâmica (URL no 25) com valor no 54', () => {
    const dynamic = '000201010212' + '26510014br.gov.bcb.pix2529pix.exemplo.test/qr/v2/abc123'
      + '5204000053039865406100.005802BR5913Fulano de Tal6008BRASILIA62070503***';
    expect(isValidBrCode(withCrc(dynamic))).toBe(true);
  });

  it('aceita autorização do Pix Automático só com o template 80 (recorrência), sem 26', () => {
    const recurrence = '000201' + '5204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***'
      + '80510014br.gov.bcb.pix2529pix.exemplo.test/rec/v2/abc12';
    expect(isValidBrCode(withCrc(recurrence))).toBe(true);
    expect(isValidBrCode(withCrc(recurrence.replace('0014br.gov.bcb.pix', '0014br.gov.xxx.pix')))).toBe(false);
  });

  it('recusa CRC que não é o último campo', () => {
    const body = '00020163041D3D5802BR6304';
    expect(isValidBrCode(`${body}${crc16Ccitt(body)}`)).toBe(false);
  });
});

describe('detectPixKey', () => {
  it('telefone com máscara → +55DDNNNNNNNNN', () => {
    expect(detectPixKey('+55 (11) 98888-7777')).toEqual({ kind: 'telefone', normalized: '+5511988887777' });
    expect(detectPixKey('(11) 98888-7777')).toEqual({ kind: 'telefone', normalized: '+5511988887777' });
    expect(detectPixKey('+5511988887777')).toEqual({ kind: 'telefone', normalized: '+5511988887777' });
  });

  it('telefone fixo, DDD com zero ou de outro país não é chave', () => {
    expect(detectPixKey('(11) 3000-0000')).toBeNull();
    expect(detectPixKey('+55 (01) 98888-7777')).toBeNull();
    expect(detectPixKey('+1 415 555 2671')).toBeNull();
  });

  it('CPF e CNPJ (com ou sem máscara; CNPJ alfanumérico)', () => {
    expect(detectPixKey('123.456.789-09')).toEqual({ kind: 'cpf', normalized: '12345678909' });
    expect(detectPixKey('12345678909')).toEqual({ kind: 'cpf', normalized: '12345678909' });
    expect(detectPixKey('11.222.333/0001-81')).toEqual({ kind: 'cnpj', normalized: '11222333000181' });
    expect(detectPixKey('12.ABC.345/01DE-35')).toEqual({ kind: 'cnpj', normalized: '12ABC34501DE35' });
    expect(detectPixKey('123.456.789-00')).toBeNull();
  });

  it('11 dígitos que não são CPF válido mas são celular → telefone', () => {
    expect(detectPixKey('11988887777')).toEqual({ kind: 'telefone', normalized: '+5511988887777' });
  });

  it('e-mail em minúsculas e aparado', () => {
    expect(detectPixKey('  Fulano@Example.COM ')).toEqual({ kind: 'email', normalized: 'fulano@example.com' });
    expect(detectPixKey('sem-arroba.example.com')).toBeNull();
    expect(detectPixKey(`${'a'.repeat(70)}@example.com`)).toBeNull(); // > 77 caracteres
  });

  it('chave aleatória (EVP) em minúsculas', () => {
    expect(detectPixKey('71C7D9BE-4B85-4E43-9F1C-1F3B8B4E9A2D')).toEqual({ kind: 'aleatoria', normalized: '71c7d9be-4b85-4e43-9f1c-1f3b8b4e9a2d' });
  });

  it('lixo → null', () => {
    for (const value of ['', '   ', 'abc', '123', 42 as unknown as string]) expect(detectPixKey(value)).toBeNull();
  });
});

describe('txid', () => {
  it('isValidTxid: alfanumérico de 26 a 35', () => {
    expect(isValidTxid('a'.repeat(26))).toBe(true);
    expect(isValidTxid('A1'.repeat(17) + 'Z')).toBe(true);
    expect(isValidTxid('a'.repeat(25))).toBe(false);
    expect(isValidTxid('a'.repeat(36))).toBe(false);
    expect(isValidTxid(`${'a'.repeat(30)}-`)).toBe(false);
    expect(isValidTxid(7 as unknown as string)).toBe(false);
  });

  it('buildTxid: 32 caracteres do uuid sem hífen, válido como txid', () => {
    const txid = buildTxid('31147424-1477-844B-8aaa-ee7542e9837e');
    expect(txid).toBe('311474241477844b8aaaee7542e9837e');
    expect(txid).toHaveLength(32);
    expect(isValidTxid(txid)).toBe(true);
  });

  it('buildTxid recusa o que não é uuid', () => {
    expect(() => buildTxid('nao-e-uuid')).toThrow();
  });
});

/** CRC-16/CCITT-FALSE de referência, bit a bit, só para o teste. */
function crc16CcittReference(bytes: Uint8Array): string {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
