/**
 * F4-F2: dublês SINTETICOS da manifestação do destinatário (sem rede, sem banco). Um emissor falso no contrato da porta
 * `ReceivedManifestSender` (registra cada pedido, devolve o roteiro configurado ou "registrado" com protocolo de 15
 * dígitos e a prova do evento) e o XML do evento (procEventoNFe 210200/210210/210220/210240) com a marca SIMULADOR-DZ23.
 */
import { ProviderError } from '../../api/src/fiscal/providers/index.js';
import { MANIFEST_EVENT_TYPES } from '../../api/src/fiscal/received/index.js';
import { bytes } from './fiscal-archive-fakes.js';
import { MATRIZ_CNPJ } from './fiscal-received-fakes.js';

import type { ManifestKind, ProviderEventOutcome } from '../../api/src/fiscal/providers/index.js';
import type { ReceivedManifestSender, ReceivedManifestTarget } from '../../api/src/fiscal/received/index.js';

/** XML do evento de manifestação no leiaute da NT 2020.001 (autor = o destinatário). */
export function manifestationEventXml(input: {
  key: string; kind: ManifestKind; sequence?: number; protocol: string; cnpj?: string; tpAmb?: '1' | '2'; simulated?: boolean;
}): Uint8Array {
  const tpAmb = input.tpAmb ?? '2';
  const tpEvento = MANIFEST_EVENT_TYPES[input.kind];
  const seq = input.sequence ?? 1;
  return bytes('<?xml version="1.0" encoding="UTF-8"?>'
    + '<procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00">'
    + `<evento versao="1.00"><infEvento Id="ID${tpEvento}${input.key}${String(seq).padStart(2, '0')}"><cOrgao>91</cOrgao><tpAmb>${tpAmb}</tpAmb>`
    + `<CNPJ>${input.cnpj ?? MATRIZ_CNPJ}</CNPJ><chNFe>${input.key}</chNFe><tpEvento>${tpEvento}</tpEvento><nSeqEvento>${seq}</nSeqEvento>`
    + `<detEvento versao="1.00"><descEvento>${input.simulated === false ? '' : 'SIMULADOR-DZ23 '}Manifestacao SINTETICA</descEvento></detEvento></infEvento></evento>`
    + `<retEvento versao="1.00"><infEvento><tpAmb>${tpAmb}</tpAmb><cOrgao>91</cOrgao><cStat>135</cStat><xMotivo>Evento registrado e vinculado a NF-e</xMotivo>`
    + `<chNFe>${input.key}</chNFe><tpEvento>${tpEvento}</tpEvento><nSeqEvento>${seq}</nSeqEvento><dhRegEvento>2026-12-10T12:00:00-03:00</dhRegEvento>`
    + `<nProt>${input.protocol}</nProt></infEvento></retEvento></procEventoNFe>`);
}

export type ScriptedOutcome = ProviderEventOutcome | Error | 'registrado';

let protocolSeq = 0;
export function syntheticProtocol(): string {
  protocolSeq += 1;
  return `9${String(protocolSeq).padStart(14, '0')}`;
}

/** Emissor falso da manifestação: por padrão registra com a prova do evento (protocolo de 15 dígitos, cStat 135). */
export class FakeManifestSender implements ReceivedManifestSender {
  readonly calls: Array<{ accessKey: string; kind: ManifestKind; justification?: string; environment: string }> = [];
  readonly script: ScriptedOutcome[] = [];
  /** XML do evento por "chave:tpEvento:sequência"; sem entrada e `withEventXml`, o emissor monta um. */
  readonly eventXmls = new Map<string, Uint8Array | Error>();
  readonly eventXmlCalls: string[] = [];
  withEventXml = true;
  private readonly sequences = new Map<string, number>();

  constructor(private readonly onRegistered?: (accessKey: string, kind: ManifestKind) => void) {}

  async send(_scope: { tenantId: string; companyId: string }, target: ReceivedManifestTarget, req: { kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome> {
    this.calls.push({ accessKey: target.accessKey, kind: req.kind, ...(req.justification === undefined ? {} : { justification: req.justification }), environment: target.environment });
    const next = this.script.shift() ?? 'registrado';
    if (next instanceof Error) throw next;
    if (next !== 'registrado') return structuredClone(next);
    const tpEvento = MANIFEST_EVENT_TYPES[req.kind];
    const counter = `${target.accessKey}:${tpEvento}`;
    const sequence = (this.sequences.get(counter) ?? 0) + 1;
    this.sequences.set(counter, sequence);
    const protocol = syntheticProtocol();
    this.onRegistered?.(target.accessKey, req.kind);
    return {
      status: 'registrado', protocol, sequence, registeredAt: '2026-12-10T12:00:00-03:00',
      raw: { estado: 'registrado', prova: { tpEvento, nSeqEvento: sequence, nProt: protocol, cStat: '135', dhRegEvento: '2026-12-10T12:00:00-03:00' } },
    };
  }

  async eventXml(_scope: { tenantId: string; companyId: string }, target: ReceivedManifestTarget, req: { kind: ManifestKind; sequence: number; protocol: string }): Promise<Uint8Array | null> {
    const key = `${target.accessKey}:${MANIFEST_EVENT_TYPES[req.kind]}:${req.sequence}`;
    this.eventXmlCalls.push(key);
    const stored = this.eventXmls.get(key);
    if (stored instanceof Error) throw stored;
    if (stored) return stored;
    if (!this.withEventXml) return null;
    return manifestationEventXml({ key: target.accessKey, kind: req.kind, sequence: req.sequence, protocol: req.protocol });
  }
}

export const notReached = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
