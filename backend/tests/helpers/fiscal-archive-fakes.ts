/**
 * F4-G1: dublês SINTETICOS do arquivo fiscal (sem rede, sem banco). XML no formato do leiaute (nfeProc/protNFe) e no
 * formato do simulador do `open_notas_br` (marca SIMULADOR-DZ23), PDF mínimo, armazenamento em memória com URL
 * assinada que vence, e um provedor só de download (os dublês da D4 em `fiscal-issuance-fakes.ts` ficam intactos).
 */
import { createHash } from 'node:crypto';

import { ProviderError } from '../../api/src/fiscal/providers/index.js';
import { SINTETICO_CNPJ } from './fiscal-issuance-fakes.js';

import type {
  DocumentKind,
  FiscalEnvironment,
  FiscalProviderClientV2,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from '../../api/src/fiscal/providers/index.js';
import type { FiscalProviderResolver } from '../../api/src/fiscal/issuance/index.js';

export const SIMULATOR_MARK = 'SIMULADOR-DZ23';

export interface NfeXmlInput {
  key: string;
  cnpj?: string;
  protocol?: string | null;
  cStat?: string | null;
  tpAmb?: '1' | '2';
  simulated?: boolean;
  model?: '55' | '65';
  /** Chave no protocolo diferente da do Id (adulteração). */
  protocolKey?: string;
}

/** NF-e/NFC-e autorizada no leiaute (nfeProc com protNFe). */
export function nfeProcXml(input: NfeXmlInput): string {
  const tpAmb = input.tpAmb ?? '2';
  const model = input.model ?? (input.key.slice(20, 22) as '55' | '65');
  const mark = input.simulated ? `<infAdic><infCpl>${SIMULATOR_MARK} documento SINTETICO sem valor fiscal</infCpl></infAdic>` : '<infAdic><infCpl>Documento SINTETICO de teste</infCpl></infAdic>';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe${input.key}" versao="4.00">`
    + `<ide><cUF>35</cUF><mod>${model}</mod><serie>1</serie><nNF>1</nNF><tpAmb>${tpAmb}</tpAmb></ide>`
    + `<emit><CNPJ>${input.cnpj ?? SINTETICO_CNPJ}</CNPJ><xNome>EMPRESA SINTETICO &amp; CIA</xNome></emit>`
    + `<dest><CNPJ>11222333000181</CNPJ><xNome>Cliente SINTETICO</xNome></dest>`
    + `<total><ICMSTot><vNF>100.00</vNF></ICMSTot></total>${mark}</infNFe></NFe>`
    + `<protNFe versao="4.00"><infProt><tpAmb>${tpAmb}</tpAmb><chNFe>${input.protocolKey ?? input.key}</chNFe><dhRecbto>2026-12-10T12:00:01-03:00</dhRecbto>`
    + `${input.protocol === null ? '' : `<nProt>${input.protocol ?? '900000000000001'}</nProt>`}${input.cStat === null ? '' : `<cStat>${input.cStat ?? '100'}</cStat>`}`
    + '<xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe></nfeProc>';
}

/** O formato do simulador do `open_notas_br` (prova.ts do simulador): raiz do modelo, `inf Id="SIM<chave>"`, `prot/infProt/chave`. */
export function openNotasSimulatorXml(input: { key: string; cnpj?: string; protocol: string; cStat?: string; procRoot?: string; docRoot?: string }): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${input.procRoot ?? 'nfeProc'} versao="${SIMULATOR_MARK}">`,
    `<${input.docRoot ?? 'NFe'}><inf Id="SIM${input.key}"><tpAmb>2</tpAmb><dhEmi>2026-12-10T12:00:00-03:00</dhEmi>`,
    `<emit><CNPJ>${input.cnpj ?? SINTETICO_CNPJ}</CNPJ></emit>`,
    `<xObs>${SIMULATOR_MARK} SINTETICO - SEM VALOR FISCAL</xObs></inf></`,
    `${input.docRoot ?? 'NFe'}><prot><infProt><tpAmb>2</tpAmb><chave>${input.key}</chave>`,
    `<nProt>${input.protocol}</nProt><cStat>${input.cStat ?? '100'}</cStat><dhRecbto>2026-12-10T12:00:01-03:00</dhRecbto>`,
    `</infProt></prot></${input.procRoot ?? 'nfeProc'}>`,
  ].join('');
}

/** XML do evento (cancelamento) no leiaute da NF-e. */
export function eventXml(input: { key: string; cnpj?: string; protocol?: string; tpAmb?: '1' | '2'; simulated?: boolean }): string {
  const tpAmb = input.tpAmb ?? '2';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00">'
    + `<evento versao="1.00"><infEvento Id="ID110111${input.key}01"><tpAmb>${tpAmb}</tpAmb><CNPJ>${input.cnpj ?? SINTETICO_CNPJ}</CNPJ><chNFe>${input.key}</chNFe>`
    + '<tpEvento>110111</tpEvento><nSeqEvento>1</nSeqEvento><detEvento versao="1.00"><descEvento>Cancelamento</descEvento>'
    + `<xJust>${input.simulated ? `${SIMULATOR_MARK} ` : ''}Cancelamento SINTETICO de teste</xJust></detEvento></infEvento></evento>`
    + `<retEvento versao="1.00"><infEvento><tpAmb>${tpAmb}</tpAmb><cStat>135</cStat><xMotivo>Evento registrado</xMotivo><chNFe>${input.key}</chNFe>`
    + `<tpEvento>110111</tpEvento><nSeqEvento>1</nSeqEvento><nProt>${input.protocol ?? '900000000000099'}</nProt></infEvento></retEvento></procEventoNFe>`;
}

export const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'));
export const sha256 = (body: Uint8Array): string => createHash('sha256').update(body).digest('hex');

/** PDF mínimo SINTETICO (cabeçalho e fim). */
export function syntheticPdf(label = 'DANFE SINTETICO'): Uint8Array {
  return bytes(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${label} ${SIMULATOR_MARK}\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
}

/* ------------------------------------------------------------------------------------------------
 * Armazenamento em memória com URL assinada que vence (relógio injetado)
 * ---------------------------------------------------------------------------------------------- */

export class MemoryArchiveStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string | undefined }>();
  readonly puts: string[] = [];
  readonly signed: Array<{ key: string; ttlSeconds: number; contentDisposition: string | undefined }> = [];
  failPut = false;

  constructor(private readonly clock: { now(): Date }) {}

  async putObject(input: { key: string; body: Uint8Array | Buffer; contentType?: string }): Promise<void> {
    if (this.failPut) throw Object.assign(new Error('armazenamento fora (SINTETICO)'), { code: 'STORAGE_UNAVAILABLE' });
    this.puts.push(input.key);
    this.objects.set(input.key, { body: Buffer.from(input.body), contentType: input.contentType });
  }

  async createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string> {
    this.signed.push({ key: input.key, ttlSeconds: input.ttlSeconds, contentDisposition: input.contentDisposition });
    const expires = Math.floor(this.clock.now().getTime() / 1000) + input.ttlSeconds;
    return `https://armazenamento.sintetico/${encodeURIComponent(input.key)}?expira=${expires}`;
  }

  /** O que o armazenamento real faria ao receber a URL num instante: entrega os bytes ou recusa (vencida). */
  open(url: string, at: Date): Buffer | 'expirada' | 'inexistente' {
    const parsed = new URL(url);
    const expires = Number(parsed.searchParams.get('expira'));
    if (!Number.isFinite(expires) || Math.floor(at.getTime() / 1000) > expires) return 'expirada';
    const key = decodeURIComponent(parsed.pathname.slice(1));
    return this.objects.get(key)?.body ?? 'inexistente';
  }
}

/* ------------------------------------------------------------------------------------------------
 * Provedor só de download (roteiro por referência)
 * ---------------------------------------------------------------------------------------------- */

const CAPABILITIES: ProviderCapabilities = {
  documentTypes: ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas'],
  cancel: true, correctionLetter: true, voidNumbers: true, manifest: false, receivedDistribution: false, contingency: 'automatica_do_provedor', webhook: true,
  byModel: {
    nfe: { events: ['cancelamento'], voidNumbers: { available: true, until: null }, received: false, contingency: [], pdf: true },
    nfce: { events: ['cancelamento'], voidNumbers: { available: true, until: null }, received: false, contingency: [], pdf: true },
  },
};

const unused = (): never => { throw new Error('fora do escopo da G1 (SINTETICO)'); };

export class ArchiveFakeProvider implements FiscalProviderClientV2 {
  readonly id = 'open_notas_br' as const;
  readonly xmlCalls: Array<{ reference: string; event?: { kind: string; sequence: number } }> = [];
  readonly pdfCalls: string[] = [];
  xmlScript: (reference: string, event?: { kind: string; sequence: number }) => Uint8Array | Error = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
  pdfScript: (reference: string) => Uint8Array | Error = () => syntheticPdf();

  capabilities(): ProviderCapabilities { return CAPABILITIES; }
  issue = unused;
  consult = unused;
  cancel = unused;
  correctionLetter = unused;
  voidNumbers = unused;
  listReceived = unused;
  manifest = unused;
  verifyWebhook = unused;

  async downloadXml(_ctx: ProviderContext, req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } }): Promise<Uint8Array> {
    this.xmlCalls.push({ reference: req.reference, ...(req.event ? { event: req.event } : {}) });
    const value = this.xmlScript(req.reference, req.event);
    if (value instanceof Error) throw value;
    return value;
  }

  async downloadPdf(_ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array> {
    this.pdfCalls.push(req.reference);
    const value = this.pdfScript(req.reference);
    if (value instanceof Error) throw value;
    return value;
  }

  async healthCheck(): Promise<ProviderHealth> {
    return { status: 'ok', checkedAt: '2026-12-10T15:00:00.000Z', latencyMs: null, message: 'Provedor SINTETICO de teste.' };
  }
}

export function archiveResolver(client: ArchiveFakeProvider): FiscalProviderResolver {
  const context = (scope: { tenantId: string; companyId: string }, establishmentId: string, environment: FiscalEnvironment): ProviderContext => ({
    ...scope, establishmentId, emitterCnpj: SINTETICO_CNPJ, environment, credential: { apiKey: 'chave-SINTETICO-nao-real', baseUrl: 'http://127.0.0.1:4680' },
  });
  return {
    async forIssue() { throw new Error('a G1 nunca emite (SINTETICO)'); },
    async forDocument(scope, doc) {
      return { client, providerId: client.id, environment: doc.environment, context: context(scope, doc.establishmentId, doc.environment) };
    },
  };
}
