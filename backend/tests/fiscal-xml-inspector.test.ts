import { describe, expect, it } from 'vitest';

import { FiscalArchiveError, MAX_FISCAL_XML_BYTES, inspectFiscalXml } from '../api/src/fiscal/archive/index.js';
import { SINTETICO_CNPJ, syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';
import { bytes, eventXml, nfeProcXml, openNotasSimulatorXml } from './helpers/fiscal-archive-fakes.js';

/*
 * F4-G1: inspetor de XML fiscal sem entidades externas (XXE impossível por desenho: nenhum parser com DTD; DOCTYPE,
 * ENTITY e entidade nomeada fora das 5 do XML são recusados antes de qualquer leitura), até 1 MiB, UTF-8.
 * Lê chave, CNPJ do emitente, protocolo, cStat, tpAmb e a marca do simulador. Dados SINTETICOS.
 */
const failure = (body: Uint8Array) => {
  try {
    inspectFiscalXml(body);
    return null;
  } catch (error) {
    return error instanceof FiscalArchiveError ? error.code : String(error);
  }
};

describe('F4-G1: inspectFiscalXml', () => {
  const nfeKey = syntheticAccessKey('55', 3);
  const nfceKey = syntheticAccessKey('65', 4);

  it('NF-e autorizada no leiaute: chave, emitente, protocolo, cStat e ambiente (o CNPJ do destinatário não confunde)', () => {
    const result = inspectFiscalXml(bytes(nfeProcXml({ key: nfeKey, protocol: '135260000000123', cStat: '100', tpAmb: '1' })));
    expect(result).toEqual({
      kind: 'nfe', accessKey: nfeKey, emitterCnpj: SINTETICO_CNPJ, protocol: '135260000000123', statusCode: '100', environment: '1', simulated: false,
      number: null, verificationCode: null, eventType: null, eventSequence: null, eventRegisteredAt: null,
    });
  });

  it('NFC-e é reconhecida pelo modelo da chave (65), com a mesma raiz nfeProc', () => {
    expect(inspectFiscalXml(bytes(nfeProcXml({ key: nfceKey, tpAmb: '2' }))).kind).toBe('nfce');
  });

  it('XML do simulador do open_notas_br: marca SIMULADOR-DZ23, chave do Id "SIM…" e do protocolo', () => {
    const result = inspectFiscalXml(bytes(openNotasSimulatorXml({ key: nfeKey, protocol: '900000000000007' })));
    expect(result).toMatchObject({ kind: 'nfe', accessKey: nfeKey, emitterCnpj: SINTETICO_CNPJ, protocol: '900000000000007', statusCode: '100', environment: '2', simulated: true });
    const cte = inspectFiscalXml(bytes(openNotasSimulatorXml({ key: syntheticAccessKey('57', 1), protocol: '900000000000008', procRoot: 'cteProc', docRoot: 'CTe' })));
    expect(cte.kind).toBe('cte');
  });

  it('evento: tipo, sequência, protocolo do retorno e CNPJ do autor', () => {
    const result = inspectFiscalXml(bytes(eventXml({ key: nfeKey, protocol: '900000000000099' })));
    expect(result).toMatchObject({ kind: 'evento', accessKey: nfeKey, emitterCnpj: SINTETICO_CNPJ, protocol: '900000000000099', statusCode: '135', environment: '2',
      eventType: '110111', eventSequence: 1 });
  });

  it('NFS-e municipal (ABRASF): número e código de verificação', () => {
    const xml = '<?xml version="1.0" encoding="UTF-8"?><CompNfse><Nfse><InfNfse><Numero>42</Numero><CodigoVerificacao>ABC123</CodigoVerificacao>'
      + `<PrestadorServico><IdentificacaoPrestador><CpfCnpj><Cnpj>${SINTETICO_CNPJ}</Cnpj></CpfCnpj></IdentificacaoPrestador></PrestadorServico></InfNfse></Nfse></CompNfse>`;
    expect(inspectFiscalXml(bytes(xml))).toMatchObject({ kind: 'nfse', number: '42', verificationCode: 'ABC123', emitterCnpj: SINTETICO_CNPJ, accessKey: null });
  });

  it('XML com DOCTYPE/entidade externa é recusado (nenhuma entidade é expandida)', () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE nfeProc [<!ENTITY x SYSTEM "file:///etc/passwd">]><nfeProc><NFe>&x;</NFe></nfeProc>`;
    expect(failure(bytes(xxe))).toBe('FISCAL_XML_UNSAFE');
    expect(failure(bytes('<nfeProc><!ENTITY y "z"></nfeProc>'))).toBe('FISCAL_XML_UNSAFE');
    expect(failure(bytes('<nfeProc><NFe>&naoDefinida;</NFe></nfeProc>'))).toBe('FISCAL_XML_UNSAFE');
    expect(failure(bytes('<?xml version="1.0"?><?xml-stylesheet href="http://exemplo.invalido/x.xsl"?><nfeProc/>'))).toBe('FISCAL_XML_UNSAFE');
    // As 5 entidades do XML e a referência numérica valem (e não abrem nada).
    expect(inspectFiscalXml(bytes(nfeProcXml({ key: nfeKey }))).emitterCnpj).toBe(SINTETICO_CNPJ);
    expect(inspectFiscalXml(bytes('<nfeProc><NFe><infNFe Id="x"><emit><CNPJ>&#49;2345678000195</CNPJ></emit></infNFe></NFe></nfeProc>')).emitterCnpj).toBe(SINTETICO_CNPJ);
  });

  it('malformado, vazio, acima de 1 MiB ou fora do UTF-8 → FISCAL_XML_INVALID', () => {
    expect(failure(bytes('<nfeProc><NFe></nfeProc>'))).toBe('FISCAL_XML_INVALID');
    expect(failure(bytes(''))).toBe('FISCAL_XML_INVALID');
    expect(failure(bytes('não é xml'))).toBe('FISCAL_XML_INVALID');
    expect(failure(bytes('<a></a><b></b>'))).toBe('FISCAL_XML_INVALID');
    expect(failure(new Uint8Array([0x3c, 0x61, 0x3e, 0xff, 0xfe, 0x3c, 0x2f, 0x61, 0x3e]))).toBe('FISCAL_XML_INVALID');
    const big = `<nfeProc><NFe>${'a'.repeat(MAX_FISCAL_XML_BYTES)}</NFe></nfeProc>`;
    expect(failure(bytes(big))).toBe('FISCAL_XML_INVALID');
  });

  it('chave do Id diferente da chave do protocolo → chave nula (o arquivo não prova nada)', () => {
    const other = syntheticAccessKey('55', 9);
    expect(inspectFiscalXml(bytes(nfeProcXml({ key: nfeKey, protocolKey: other }))).accessKey).toBeNull();
  });

  it('raiz desconhecida → kind desconhecido; a mensagem de erro nunca traz o conteúdo do XML', () => {
    expect(inspectFiscalXml(bytes('<qualquer><coisa>1</coisa></qualquer>')).kind).toBe('desconhecido');
    try {
      inspectFiscalXml(bytes('<nfeProc><CONTEUDO-SECRETO-SINTETICO></nfeProc>'));
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('CONTEUDO-SECRETO-SINTETICO');
      expect(JSON.stringify((error as FiscalArchiveError).details ?? {})).not.toContain('CONTEUDO-SECRETO-SINTETICO');
    }
  });

  it('JUNCAO-R27-W1: XML do ambiente de simulação do emissor de verdade (verAplic SIMULADOR-ONB) é simulado; nunca passa por nota de homologação', () => {
    const xml = Buffer.from(nfeProcXml({ key: nfeKey, protocol: '135260000000123', tpAmb: '2' })).toString('utf8');
    expect(inspectFiscalXml(bytes(xml)).simulated).toBe(false);
    expect(inspectFiscalXml(bytes(xml.replace('<tpAmb>2</tpAmb>', '<tpAmb>2</tpAmb><verAplic>SIMULADOR-ONB</verAplic>'))).simulated).toBe(true);
  });
});
