/**
 * F4-M3 (REQ-F4-109): eventos do MDF-e que são da M3 — ENCERRAMENTO (110112), INCLUSÃO DE CONDUTOR (110114) e INCLUSÃO DE
 * DF-e (110115, só no MDF-e com carregamento posterior), pela porta do provedor (`registerEvent`, D1b). Cancelamento
 * (110111, até 24 h, regra K04; encerrado não cancela, regra K06) é da E1. O pagamento da operação (110116) não faz parte
 * do REQ-F4-109 (adendo DEC-69: cancelamento, encerramento, inclusão de condutor e de DF-e). O MDF-e não tem inutilização
 * (MOC MDF-e 3.00b Visão Geral §3.1: os serviços são recepção, consulta da situação, status, registro de eventos e
 * consulta de não encerrados — não há inutilização de numeração).
 *
 * Fontes: MOC MDF-e 3.00b Visão Geral §3.7.1 (tabela de eventos), §6.2 (encerramento: HP03 nProt, HP04 dtEnc, HP05 cUF,
 * HP06 cMun; regras K02–K10), §6.3 (inclusão de condutor: xNome 2-60, CPF; regras K01–K06) e §6.4 (inclusão de DF-e:
 * nProt, cMunCarrega, xMunCarrega, infDoc 1-n com cMunDescarga, xMunDescarga e chNFe; regras K04–K10); esquemas
 * `evEncMDFe_v3.00.xsd`, `evIncCondutorMDFe_v3.00.xsd` e `evInclusaoDFeMDFe_v3.00.xsd` (PL MDF-e 3.00b).
 *
 * Ação sensível (regra 6): pessoa com `fiscal: editar` (a rota decide antes do corpo), prévia com `previewHash` e chave de
 * idempotência. Regras:
 *  - só em MDF-e AUTORIZADO (com chave e protocolo); encerrado não recebe encerramento nem condutor (K09/K04, rej. 609);
 *  - "encerrado" SÓ com o protocolo do evento 110112 (15 dígitos, cStat 135 conferido pelo adaptador): sem protocolo
 *    o evento fica `processando`/`situacao_incerta` e a rotina `manifestos-abertos` reenvia com a MESMA chave de
 *    idempotência (o provedor devolve o mesmo evento, ONB-040) até ter a prova ou a recusa;
 *  - encerramento: UF do Brasil, município IBGE da UF (K03, rej. 614), data não anterior à autorização (K07, rej. 615)
 *    nem no futuro ([decisão DZ23]);
 *  - condutor incluído: ativo no cadastro, ainda não está no MDF-e ([decisão DZ23]); entra na lista do manifesto
 *    (`source = 'evento'`) só com o protocolo;
 *  - inclusão de DF-e: só no MDF-e com carregamento posterior (K05, rej. 708); município de carregamento da UF de início
 *    (K06, rej. 456) e de descarregamento da UF de fim (K08, rej. 612), ambos na tabela oficial do IBGE (K07/K09); NF-e
 *    modelo 55 com DV (K10, rej. 709), sem repetir nem repetir NF-e já incluída ([decisão DZ23]); o pedido fica gravado
 *    (`fiscal_manifest_dfe_inclusions`) e a NF-e conta como incluída SÓ com o protocolo do 110115; o MDF-e com
 *    carregamento posterior só encerra depois de ao menos uma inclusão registrada (§6.2 K10, rej. 715);
 *  - idempotente: a mesma chave devolve o MESMO evento sem chamar o provedor de novo; a mesma chave com outro pedido →
 *    409 FISCAL_IDEMPOTENCY_CONFLICT;
 *  - o evento vai ao provedor e ao ambiente QUE EMITIRAM (roteador da D5, `forDocument`), depois de conferir a capacidade
 *    do modelo (`capabilities().byModel.mdfe.events`).
 * Trilha `fiscal.mdfe.close` / `fiscal.mdfe.add_driver` / `fiscal.mdfe.add_documents` na mesma transação do evento — sem CPF e sem
 * nome do condutor.
 */
import { createHash } from 'node:crypto';

import { providerEventSequence } from '../archive/archive.types.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { toFiscalDocumentView } from '../issuance/issuance.service.js';
import { ProviderError } from '../providers/provider-errors.js';
import { maskCpf } from '../fleet/fleet.types.js';
import { canonicalManifestJson } from './manifest.service.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { MANIFEST_UF_IBGE, ManifestError } from './manifest.types.js';

import type { FiscalArchiveContext, FiscalFileStoreInput, FiscalFileStoreResult } from '../archive/archive.types.js';
import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type {
  FiscalActorContext,
  FiscalAuditEventInput,
  FiscalDocumentEvent,
  FiscalDocumentEventResult,
  FiscalDocumentRow,
  FiscalDocumentV2,
  FiscalProviderResolver,
  FiscalScope,
} from '../issuance/fiscal-document.types.js';
import type { ProviderEventOutcome } from '../providers/fiscal-provider.port.js';
import type { ManifestBackend, ManifestDfeInclusion } from './manifest.repository.js';
import type { ManifestRow } from './manifest.types.js';

export type MdfeEventKind = 'encerramento' | 'inclusao_condutor' | 'inclusao_dfe';

export interface MdfeCloseInput {
  /** UF de encerramento (sigla). */
  uf: string;
  /** Município de encerramento (IBGE, 7 dígitos, da UF). */
  cityIbge: string;
  /** dtEnc (AAAA-MM-DD). */
  closedOn: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface MdfeAddDriverInput {
  driverId: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface MdfeAddDocumentsInput {
  /** cMunCarrega: município da coleta (UF de início); padrão = o município de carregamento do manifesto. */
  loadingCityIbge?: string;
  /** cMunDescarga: município de descarregamento (UF de fim). */
  cityIbge: string;
  /** chNFe: chaves das NF-e coletadas (modelo 55). */
  keys: string[];
  previewHash: string;
  idempotencyKey: string;
}

/** NF-e incluídas por evento 110115 registrado (com o protocolo). */
export interface MdfeIncludedDocuments {
  loadingCityIbge: string;
  cityIbge: string;
  keys: string[];
  protocol: string;
}

export interface MdfeClosure {
  state: 'aberto' | 'encerramento_pendente' | 'encerrado';
  /** Protocolo do evento 110112 (só com `encerrado`). */
  protocol: string | null;
  closedAt: string | null;
}

export interface MdfeEventResult {
  document: FiscalDocumentV2;
  closure: MdfeClosure;
  event: FiscalDocumentEvent;
  outcome: { status: ProviderEventOutcome['status']; protocol: string | null; sequence: number | null; rejection: { code: string; message: string } | null };
  replayed: boolean;
}

/** FIX-CODEX-O6 (C8): porta do arquivo fiscal da G1 (`FiscalArchiveService.store`) para o XML do evento. */
export interface MdfeEventArchivePort<Tx = unknown> {
  store(tx: Tx, ctx: FiscalArchiveContext, input: FiscalFileStoreInput): Promise<FiscalFileStoreResult>;
}

export interface MdfeEventsDeps<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  manifests: ManifestBackend<Tx>;
  providers: FiscalProviderResolver;
  clock: { now(): Date };
  /**
   * FIX-CODEX-O6 (C8): guarda o XML do evento que o emissor só entrega na resposta do pedido (Focus: condutor, DF-e e
   * encerramento), ligado à nota e ao evento, na primeira leitura. Sem a porta, nada é guardado aqui.
   */
  archive?: MdfeEventArchivePort<Tx>;
  logger?: { error(context: Record<string, unknown>, message: string): void };
}

export type MdfeSystemAudit = (scope: FiscalScope, event: FiscalAuditEventInput, tx: unknown) => Promise<void>;

const KEY = /^[!-~]{16,128}$/u;
const IBGE = /^[0-9]{7}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const PREVIEW = /^[0-9a-f]{64}$/u;
const PROTOCOL = /^\d{15}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MARK = 'idem:';
const FINAL: readonly FiscalDocumentEventResult[] = ['registrado', 'rejeitado'];
const PENDING: readonly FiscalDocumentEventResult[] = ['processando', 'situacao_incerta'];
const SYSTEM_ACTOR = 'sistema:manifestos-abertos';
/** Texto da reserva (evento `processando` gravado antes do envio) e quanto tempo ela fica só com quem reservou. */
const CLAIM_NOTE = 'reservado para envio';
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const LOST_CLAIM = new Error('reserva do evento ganha por outro pedido');
export const MDFE_EVENT_SOURCE = {
  close: 'MOC MDF-e 3.00b Visão Geral §6.2 (evento 110112; regras K03 rej. 614, K07 rej. 615, K09 rej. 609)',
  driver: 'MOC MDF-e 3.00b Visão Geral §6.3 (evento 110114; regras K04 rej. 609, K06 rej. 645)',
  dfe: 'MOC MDF-e 3.00b Visão Geral §6.4 (evento 110115; regras K04 rej. 609, K05 rej. 708, K06 rej. 456, K08 rej. 612, K10 rej. 709)',
  closeWithoutDfe: 'MOC MDF-e 3.00b Visão Geral §6.2, regra K10 (rej. 715): carregamento posterior sem inclusão de DF-e não encerra',
} as const;

const EVENT_LABEL: Readonly<Record<MdfeEventKind, string>> = Object.freeze({
  encerramento: 'Encerramento', inclusao_condutor: 'Inclusão de condutor', inclusao_dfe: 'Inclusão de DF-e',
});
const EVENT_AUDIT_ACTION: Readonly<Record<MdfeEventKind, string>> = Object.freeze({
  encerramento: 'fiscal.mdfe.close', inclusao_condutor: 'fiscal.mdfe.add_driver', inclusao_dfe: 'fiscal.mdfe.add_documents',
});

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Data (AAAA-MM-DD) de um instante no fuso de Brasília — o TZD do leiaute. */
export function brasiliaDate(instant: Date): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(instant).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const isClaim = (event: FiscalDocumentEvent) => event.result === 'processando' && (event.message ?? '').includes(CLAIM_NOTE);

/**
 * Achado 8 (auditoria Codex, TRADUTOR-2): a reserva VENCEU — os eventos da chave são só reservas (nenhum resultado do
 * emissor) e a mais nova passou do prazo de 2 minutos. Dentro do prazo a reserva é de quem reservou (proteção contra o
 * duplo envio); vencida, quem chega com a mesma chave (pedido repetido ou a rotina) retoma com a MESMA chave no emissor.
 */
function claimExpired(own: readonly FiscalDocumentEvent[], nowMs: number): boolean {
  return own.length > 0 && own.every(isClaim) && nowMs - Date.parse(own.at(-1)!.occurredAt) >= CLAIM_LEASE_MS;
}

/** A nota do pedido gravada na marca (`dfe`, `enc:…`, `condutor:…`), de onde os dados do evento são refeitos. */
function noteOf(kind: MdfeEventKind, message: string | null): string {
  return kind === 'inclusao_dfe' ? 'dfe' : /(enc:\S+|condutor:\S+)/u.exec(message ?? '')?.[1] ?? '';
}

/** Violação do índice único da sequência do evento (dois pedidos gravando ao mesmo tempo), no erro do driver ou na causa. */
function isSequenceConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (record.code === '23505' && record.constraint === 'fiscal_document_events_sequence_key') return true;
    current = record.cause;
  }
  return false;
}

/** Roda a reserva; perdeu a corrida (índice único ou outro pedido reservou antes) → relê, e a releitura vira repetição. */
async function claimOnce<Tx, T>(backend: FiscalIssuanceBackend<Tx>, scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await backend.transaction(scope, work);
    } catch (error) {
      if (attempt >= 3 || (error !== LOST_CLAIM && !isSequenceConflict(error))) throw error;
    }
  }
}

function markerOf(message: string | null): string | null {
  const match = /idem:([0-9a-f]{32})/u.exec(message ?? '');
  return match ? match[1]! : null;
}

/** Situação do encerramento lida dos eventos gravados (e do estado cru `encerrado` do emissor). */
export function mdfeClosureOf(row: Pick<FiscalDocumentRow, 'providerStatus'>, events: readonly FiscalDocumentEvent[]): MdfeClosure {
  const closes = events.filter((event) => event.kind === 'encerramento');
  const registered = closes.find((event) => event.result === 'registrado' && PROTOCOL.test(event.protocol ?? ''));
  if (registered) return { state: 'encerrado', protocol: registered.protocol, closedAt: registered.occurredAt };
  if (row.providerStatus === 'encerrado') return { state: 'encerrado', protocol: null, closedAt: null };
  const markers = new Set(closes.map((event) => markerOf(event.message)).filter((marker): marker is string => marker !== null));
  for (const marker of markers) {
    const own = closes.filter((event) => markerOf(event.message) === marker);
    if (!own.some((event) => FINAL.includes(event.result)) && PENDING.includes(own.at(-1)!.result)) return { state: 'encerramento_pendente', protocol: null, closedAt: null };
  }
  return { state: 'aberto', protocol: null, closedAt: null };
}

function invalid(field: string, problem: string, source: string): ManifestError {
  return new ManifestError('MDFE_EVENT_INVALID', `Pedido do evento fora da regra do MDF-e: ${field} — ${problem}.`, { problems: [{ field, problem, source }] });
}

function closeData(row: FiscalDocumentRow, input: Pick<MdfeCloseInput, 'uf' | 'cityIbge' | 'closedOn'>): Record<string, unknown> {
  return { nProt: row.protocol, dtEnc: input.closedOn, cUF: MANIFEST_UF_IBGE[input.uf], cMun: input.cityIbge };
}

/** `previewHash` da prévia do encerramento: o MDF-e (versão e situação) e o que vai no evento. */
export function closePreviewHash(row: Pick<FiscalDocumentRow, 'id' | 'rowVersion' | 'status'>, closure: MdfeClosure, input: Pick<MdfeCloseInput, 'uf' | 'cityIbge' | 'closedOn'>): string {
  return sha256(canonicalManifestJson({
    operation: 'mdfe-close-preview', documentId: row.id.toLowerCase(), rowVersion: row.rowVersion, status: row.status, closure: closure.state,
    uf: input.uf, cityIbge: input.cityIbge, closedOn: input.closedOn,
  }));
}

/** `previewHash` da prévia da inclusão de condutor: o MDF-e, a situação e os condutores que ele já tem. */
export function addDriverPreviewHash(row: Pick<FiscalDocumentRow, 'id' | 'rowVersion' | 'status'>, closure: MdfeClosure, driverId: string, included: readonly string[]): string {
  return sha256(canonicalManifestJson({
    operation: 'mdfe-add-driver-preview', documentId: row.id.toLowerCase(), rowVersion: row.rowVersion, status: row.status, closure: closure.state,
    driverId: driverId.toLowerCase(), included: [...included].sort(),
  }));
}

/** `previewHash` da prévia da inclusão de DF-e: o MDF-e, a situação, o pedido e as NF-e que ele já tem. */
export function addDocumentsPreviewHash(
  row: Pick<FiscalDocumentRow, 'id' | 'rowVersion' | 'status'>, closure: MdfeClosure, request: { loadingCityIbge: string; cityIbge: string; keys: readonly string[] },
  included: readonly string[],
): string {
  return sha256(canonicalManifestJson({
    operation: 'mdfe-add-documents-preview', documentId: row.id.toLowerCase(), rowVersion: row.rowVersion, status: row.status, closure: closure.state,
    loadingCityIbge: request.loadingCityIbge, cityIbge: request.cityIbge, keys: [...request.keys], included: [...included].sort(),
  }));
}

const registeredWith = (events: readonly FiscalDocumentEvent[], kind: MdfeEventKind, marker: string): FiscalDocumentEvent | undefined =>
  events.find((event) => event.kind === kind && event.result === 'registrado' && PROTOCOL.test(event.protocol ?? '') && markerOf(event.message) === marker);

/** NF-e incluídas pelo 110115: só os pedidos cujo evento da mesma marca foi registrado com protocolo. */
export function includedDocumentsOf(inclusions: readonly ManifestDfeInclusion[], events: readonly FiscalDocumentEvent[]): MdfeIncludedDocuments[] {
  return inclusions.flatMap((inclusion) => {
    const event = registeredWith(events, 'inclusao_dfe', inclusion.marker);
    return event ? [{ loadingCityIbge: inclusion.loadingCityIbge, cityIbge: inclusion.unloadingCityIbge, keys: [...inclusion.keys], protocol: event.protocol! }] : [];
  });
}

export class MdfeEventsService<Tx = unknown> {
  constructor(private readonly deps: MdfeEventsDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  private async load(tx: Tx, ctx: FiscalActorContext, documentId: string): Promise<{ row: FiscalDocumentRow; events: FiscalDocumentEvent[]; closure: MdfeClosure }> {
    if (typeof documentId !== 'string' || !UUID.test(documentId)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const row = await this.repository.findById(tx, scope, documentId.toLowerCase(), ctx.ownOnly ? ctx.actorId : undefined);
    if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    const events = await this.repository.listEvents(tx, scope, row.id);
    return { row, events, closure: mdfeClosureOf(row, events) };
  }

  private assertAuthorized(row: FiscalDocumentRow, closure: MdfeClosure, kind: MdfeEventKind): void {
    if (row.type !== 'mdfe' || row.status !== 'autorizada' || !row.accessKey || !row.protocol) {
      throw new ManifestError('MDFE_NOT_AUTHORIZED', undefined, { type: row.type, status: row.status });
    }
    if (closure.state === 'encerrado') {
      throw new ManifestError('MDFE_ALREADY_CLOSED', undefined, {
        source: kind === 'encerramento' ? MDFE_EVENT_SOURCE.close : kind === 'inclusao_condutor' ? MDFE_EVENT_SOURCE.driver : MDFE_EVENT_SOURCE.dfe,
      });
    }
    if (closure.state === 'encerramento_pendente') throw new ManifestError('MDFE_CLOSE_PENDING');
  }

  private validateClose(row: FiscalDocumentRow, input: Pick<MdfeCloseInput, 'uf' | 'cityIbge' | 'closedOn'>): void {
    const source = MDFE_EVENT_SOURCE.close;
    if (typeof input.uf !== 'string' || !MANIFEST_UF_IBGE[input.uf]) throw invalid('cUF', 'UF do Brasil', source);
    if (typeof input.cityIbge !== 'string' || !IBGE.test(input.cityIbge) || input.cityIbge.slice(0, 2) !== MANIFEST_UF_IBGE[input.uf]) {
      throw invalid('cMun', `município IBGE de 7 dígitos de ${input.uf}`, source);
    }
    if (typeof input.closedOn !== 'string' || !DATE.test(input.closedOn) || Number.isNaN(Date.parse(`${input.closedOn}T00:00:00Z`))) throw invalid('dtEnc', 'data AAAA-MM-DD', source);
    const authorizedOn = row.authorizedAt ? brasiliaDate(new Date(row.authorizedAt)) : null;
    if (authorizedOn && input.closedOn < authorizedOn) throw invalid('dtEnc', `não pode ser anterior à autorização (${authorizedOn})`, source);
    if (input.closedOn > brasiliaDate(this.deps.clock.now())) throw invalid('dtEnc', 'não pode ser no futuro', source);
  }

  private async manifestOf(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow): Promise<ManifestRow> {
    const manifest = row.origin.kind === 'manifesto' ? await this.deps.manifests.repository.findById(tx, scope, row.origin.id) : null;
    if (!manifest) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
    return manifest;
  }

  /** Carregamento posterior só encerra depois de ao menos uma inclusão de DF-e registrada (§6.2 K10, rej. 715). */
  private async assertCloseAllowed(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow, events: readonly FiscalDocumentEvent[]): Promise<void> {
    const manifest = await this.manifestOf(tx, scope, row);
    if (!manifest.laterLoading) return;
    if (!events.some((event) => event.kind === 'inclusao_dfe' && event.result === 'registrado' && PROTOCOL.test(event.protocol ?? ''))) {
      throw new ManifestError('MDFE_CLOSE_WITHOUT_DFE', undefined, { source: MDFE_EVENT_SOURCE.closeWithoutDfe });
    }
  }

  /* ------------------------------------------------ situação ------------------------------------------------ */

  async status(ctx: FiscalActorContext, documentId: string): Promise<{
    document: FiscalDocumentV2; closure: MdfeClosure; addedDrivers: Array<{ id: string; name: string; cpfMasked: string }>; includedDocuments: MdfeIncludedDocuments[];
  }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const { row, closure, events } = await this.load(tx, ctx, documentId);
      if (row.type !== 'mdfe') throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      const ids = await this.deps.manifests.repository.eventDrivers(tx, ctx, row.origin.id, row.id);
      const drivers = await this.deps.manifests.fleet.driversByIds(tx, ctx, ids);
      return {
        document: toFiscalDocumentView(row), closure,
        addedDrivers: ids.flatMap((id) => drivers.filter((driver) => driver.id === id).map((driver) => ({ id: driver.id, name: driver.name, cpfMasked: maskCpf(driver.cpf) }))),
        includedDocuments: includedDocumentsOf(await this.deps.manifests.repository.dfeInclusions(tx, ctx, row.id), events),
      };
    });
  }

  /* ------------------------------------------------ encerramento ------------------------------------------------ */

  async previewClose(ctx: FiscalActorContext, documentId: string, input: Pick<MdfeCloseInput, 'uf' | 'cityIbge' | 'closedOn'>): Promise<{ previewHash: string; closure: MdfeClosure; source: string; data: Record<string, unknown> }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const { row, closure, events } = await this.load(tx, ctx, documentId);
      this.assertAuthorized(row, closure, 'encerramento');
      this.validateClose(row, input);
      await this.assertCloseAllowed(tx, ctx, row, events);
      return { previewHash: closePreviewHash(row, closure, input), closure, source: MDFE_EVENT_SOURCE.close, data: closeData(row, input) };
    });
  }

  async close(ctx: FiscalActorContext, documentId: string, input: MdfeCloseInput): Promise<MdfeEventResult> {
    const fields = { uf: input.uf, cityIbge: input.cityIbge, closedOn: input.closedOn };
    return this.register(ctx, documentId, 'encerramento', input.idempotencyKey, canonicalManifestJson(fields), async (tx, row, closure, events) => {
      this.validateClose(row, fields);
      await this.assertCloseAllowed(tx, ctx, row, events);
      if (typeof input.previewHash !== 'string' || !PREVIEW.test(input.previewHash) || closePreviewHash(row, closure, fields) !== input.previewHash) {
        throw new ManifestError('MDFE_EVENT_PREVIEW_STALE');
      }
      return { data: closeData(row, fields), note: `enc:${fields.uf}|${fields.cityIbge}|${fields.closedOn}` };
    });
  }

  /* ------------------------------------------------ inclusão de condutor ------------------------------------------------ */

  private async includedDrivers(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow): Promise<{ manifestVersion: number; ids: string[]; cpfs: string[] }> {
    const manifest = await this.deps.manifests.repository.findById(tx, scope, row.origin.id);
    if (!manifest || row.origin.kind !== 'manifesto') throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
    const ids = [...manifest.driverIds, ...(await this.deps.manifests.repository.eventDrivers(tx, scope, manifest.id, row.id))];
    const drivers = await this.deps.manifests.fleet.driversByIds(tx, scope, ids);
    return { manifestVersion: manifest.rowVersion, ids, cpfs: drivers.map((driver) => driver.cpf) };
  }

  private async driverFor(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow, driverId: string, events: FiscalDocumentEvent[]) {
    if (typeof driverId !== 'string' || !UUID.test(driverId)) throw new ManifestError('MDFE_DRIVER_NOT_FOUND');
    const driver = await this.deps.manifests.fleet.findDriver(tx, scope, driverId.toLowerCase());
    if (!driver || !driver.active) throw new ManifestError('MDFE_DRIVER_NOT_FOUND');
    const included = await this.includedDrivers(tx, scope, row);
    const pending = events.some((event) => event.kind === 'inclusao_condutor' && PENDING.includes(event.result)
      && (event.message ?? '').includes(`condutor:${driver.id}`)
      && !events.some((other) => other.kind === 'inclusao_condutor' && FINAL.includes(other.result) && markerOf(other.message) === markerOf(event.message)));
    if (included.ids.includes(driver.id) || included.cpfs.includes(driver.cpf) || pending) {
      throw new ManifestError('MDFE_DRIVER_ALREADY_INCLUDED', undefined, { source: 'MOC MDF-e 3.00b Anexo I: F99 (rej. 577) duplicidade de condutor' });
    }
    return { driver, included };
  }

  async previewAddDriver(ctx: FiscalActorContext, documentId: string, input: { driverId: string }): Promise<{ previewHash: string; driver: { id: string; name: string; cpfMasked: string }; source: string }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const { row, events, closure } = await this.load(tx, ctx, documentId);
      this.assertAuthorized(row, closure, 'inclusao_condutor');
      const { driver, included } = await this.driverFor(tx, ctx, row, input.driverId, events);
      return {
        previewHash: addDriverPreviewHash(row, closure, driver.id, included.ids),
        driver: { id: driver.id, name: driver.name, cpfMasked: maskCpf(driver.cpf) },
        source: MDFE_EVENT_SOURCE.driver,
      };
    });
  }

  async addDriver(ctx: FiscalActorContext, documentId: string, input: MdfeAddDriverInput): Promise<MdfeEventResult> {
    const driverId = typeof input.driverId === 'string' ? input.driverId.toLowerCase() : '';
    return this.register(ctx, documentId, 'inclusao_condutor', input.idempotencyKey, canonicalManifestJson({ driverId }), async (tx, row, closure, events) => {
      const { driver, included } = await this.driverFor(tx, ctx, row, driverId, events);
      if (typeof input.previewHash !== 'string' || !PREVIEW.test(input.previewHash) || addDriverPreviewHash(row, closure, driver.id, included.ids) !== input.previewHash) {
        throw new ManifestError('MDFE_EVENT_PREVIEW_STALE');
      }
      const name = driver.name.trim().slice(0, 60);
      if (name.length < 2) throw invalid('condutor.xNome', '2 a 60 caracteres', MDFE_EVENT_SOURCE.driver);
      return {
        data: { xNome: name, CPF: driver.cpf },
        note: `condutor:${driver.id}`,
        onRegistered: (registeredTx: Tx) => this.deps.manifests.repository.addEventDriver(registeredTx, ctx, {
          manifestId: row.origin.id, manifestVersion: included.manifestVersion, documentId: row.id, driverId: driver.id, actorId: ctx.actorId,
        }),
      };
    });
  }

  /* ------------------------------------------------ inclusão de DF-e ------------------------------------------------ */

  /** Confere o pedido do 110115 e devolve os dados do evento (com os nomes oficiais dos municípios). */
  private async documentsFor(
    tx: Tx, scope: FiscalScope, row: FiscalDocumentRow, events: readonly FiscalDocumentEvent[], input: { loadingCityIbge?: string; cityIbge: string; keys: unknown },
  ) {
    const source = MDFE_EVENT_SOURCE.dfe;
    const manifest = await this.manifestOf(tx, scope, row);
    if (!manifest.laterLoading) throw new ManifestError('MDFE_DFE_NOT_ALLOWED', undefined, { source });
    const loadingCityIbge = input.loadingCityIbge ?? manifest.loadingCities[0]!;
    if (typeof loadingCityIbge !== 'string' || !IBGE.test(loadingCityIbge) || loadingCityIbge.slice(0, 2) !== MANIFEST_UF_IBGE[manifest.startUf]) {
      throw invalid('cMunCarrega', `município IBGE de 7 dígitos de ${manifest.startUf} (K06)`, source);
    }
    if (typeof input.cityIbge !== 'string' || !IBGE.test(input.cityIbge) || input.cityIbge.slice(0, 2) !== MANIFEST_UF_IBGE[manifest.endUf]) {
      throw invalid('cMunDescarga', `município IBGE de 7 dígitos de ${manifest.endUf} (K08)`, source);
    }
    if (!Array.isArray(input.keys) || input.keys.length < 1 || input.keys.length > 2000) throw invalid('infDoc', 'de 1 a 2000 NF-e', source);
    const keys = input.keys as unknown[];
    const invalidKeys = keys.flatMap((key, index) => (typeof key !== 'string' || !isValidAccessKey(key) || key.slice(20, 22) !== '55'
      ? [{ field: `keys[${index}]`, problem: 'chave de NF-e de 44 posições com DV válido e modelo 55', source: `${source} — K10` }] : []));
    if (invalidKeys.length > 0) throw new ManifestError('FISCAL_ACCESS_KEY_INVALID', undefined, { problems: invalidKeys });
    const requested = keys as string[];
    if (new Set(requested).size !== requested.length) throw invalid('infDoc', 'NF-e repetida no pedido', source);
    const inclusions = await this.deps.manifests.repository.dfeInclusions(tx, scope, row.id);
    const taken = inclusions.filter((inclusion) => {
      const own = events.filter((event) => event.kind === 'inclusao_dfe' && markerOf(event.message) === inclusion.marker);
      return own.some((event) => event.result === 'registrado') || (own.length > 0 && PENDING.includes(own.at(-1)!.result));
    }).flatMap((inclusion) => inclusion.keys);
    if (requested.some((key) => taken.includes(key))) throw new ManifestError('MDFE_DFE_ALREADY_INCLUDED', undefined, { keys: requested.filter((key) => taken.includes(key)) });
    const loadingName = await this.deps.manifests.municipalities.nameOf(scope, loadingCityIbge, manifest.factDate);
    const unloadingName = await this.deps.manifests.municipalities.nameOf(scope, input.cityIbge, manifest.factDate);
    if (!loadingName || !unloadingName) {
      throw new ManifestError('MDFE_CITY_UNKNOWN', undefined, {
        cities: [loadingName ? null : loadingCityIbge, unloadingName ? null : input.cityIbge].filter(Boolean), source: `${source} — K07/K09`,
      });
    }
    const request = { loadingCityIbge, cityIbge: input.cityIbge, keys: requested };
    const data = {
      nProt: row.protocol, cMunCarrega: loadingCityIbge, xMunCarrega: loadingName.trim().slice(0, 60),
      infDoc: requested.map((chNFe) => ({ cMunDescarga: input.cityIbge, xMunDescarga: unloadingName.trim().slice(0, 60), chNFe })),
    };
    return { manifest, request, data, taken };
  }

  async previewAddDocuments(
    ctx: FiscalActorContext, documentId: string, input: { loadingCityIbge?: string; cityIbge: string; keys: string[] },
  ): Promise<{ previewHash: string; data: Record<string, unknown>; source: string }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const { row, events, closure } = await this.load(tx, ctx, documentId);
      this.assertAuthorized(row, closure, 'inclusao_dfe');
      const { request, data, taken } = await this.documentsFor(tx, ctx, row, events, input);
      return { previewHash: addDocumentsPreviewHash(row, closure, request, taken), data, source: MDFE_EVENT_SOURCE.dfe };
    });
  }

  async addDocuments(ctx: FiscalActorContext, documentId: string, input: MdfeAddDocumentsInput): Promise<MdfeEventResult> {
    const fields = { loadingCityIbge: input.loadingCityIbge ?? null, cityIbge: input.cityIbge, keys: input.keys };
    return this.register(ctx, documentId, 'inclusao_dfe', input.idempotencyKey, canonicalManifestJson(fields), async (tx, row, closure, events, marker) => {
      const { manifest, request, data, taken } = await this.documentsFor(tx, ctx, row, events, input);
      if (typeof input.previewHash !== 'string' || !PREVIEW.test(input.previewHash) || addDocumentsPreviewHash(row, closure, request, taken) !== input.previewHash) {
        throw new ManifestError('MDFE_EVENT_PREVIEW_STALE');
      }
      // O pedido fica gravado antes do envio: a rotina refaz os dados do evento por ele, sem guardar nada no texto do evento.
      const inclusion: ManifestDfeInclusion = {
        manifestId: manifest.id, manifestVersion: manifest.rowVersion, documentId: row.id, marker, loadingCityIbge: request.loadingCityIbge,
        unloadingCityIbge: request.cityIbge, keys: request.keys,
      };
      if (!(await this.deps.manifests.repository.insertDfeInclusion(tx, ctx, inclusion, ctx.actorId))) {
        // A mesma chave já gravou um pedido (o envio anterior não chegou ao emissor): só vale se for o MESMO pedido.
        const stored = (await this.deps.manifests.repository.dfeInclusions(tx, ctx, row.id)).find((item) => item.marker === marker);
        if (!stored || canonicalManifestJson([stored.loadingCityIbge, stored.unloadingCityIbge, stored.keys])
          !== canonicalManifestJson([inclusion.loadingCityIbge, inclusion.unloadingCityIbge, inclusion.keys])) {
          throw new ManifestError('FISCAL_IDEMPOTENCY_CONFLICT');
        }
      }
      return { data, note: 'dfe' };
    });
  }

  /* ------------------------------------------------ registro comum ------------------------------------------------ */

  private async register(
    ctx: FiscalActorContext, documentId: string, kind: MdfeEventKind, idempotencyKey: string, requestCanonical: string,
    prepare: (tx: Tx, row: FiscalDocumentRow, closure: MdfeClosure, events: FiscalDocumentEvent[], marker: string) => Promise<{
      data: Record<string, unknown>; note: string; onRegistered?: (tx: Tx) => Promise<void>;
    }>,
  ): Promise<MdfeEventResult> {
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) throw invalid('idempotencyKey', '16 a 128 caracteres', 'DZ23');
    if (typeof documentId !== 'string' || !UUID.test(documentId)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const marker = sha256(`${documentId.toLowerCase()}|${kind}|${idempotencyKey}`).slice(0, 32);
    const bodyHash = sha256(requestCanonical).slice(0, 16);

    const loadWithPrevious = async (tx: Tx) => {
      const loaded = await this.load(tx, ctx, documentId);
      return { ...loaded, previous: loaded.events.filter((event) => event.kind === kind && markerOf(event.message) === marker) };
    };
    const replay = (loaded: Awaited<ReturnType<typeof loadWithPrevious>>): MdfeEventResult => {
      const last = loaded.previous.find((event) => FINAL.includes(event.result)) ?? loaded.previous.at(-1)!;
      if (!(last.message ?? '').includes(`corpo:${bodyHash}`)) throw new ManifestError('FISCAL_IDEMPOTENCY_CONFLICT');
      return {
        document: toFiscalDocumentView(loaded.row), closure: loaded.closure, event: last, replayed: true,
        outcome: { status: last.result === 'registrado' ? 'registrado' : last.result === 'rejeitado' ? 'rejeitado' : last.result === 'processando' ? 'processando' : 'situacao_incerta',
          protocol: last.protocol, sequence: null, rejection: last.result === 'rejeitado' ? { code: last.errorCode ?? 'rejeitado', message: last.message ?? '' } : null },
      };
    };

    const seen = await this.deps.backend.transaction(scope, async (tx) => {
      const loaded = await loadWithPrevious(tx);
      if (loaded.previous.length === 0) this.assertAuthorized(loaded.row, loaded.closure, kind);
      return loaded;
    });
    if (seen.previous.length > 0) {
      if (!claimExpired(seen.previous, this.deps.clock.now().getTime())) return replay(seen);
      return this.resumeExpiredClaim(scope, ctx, seen, { kind, marker, bodyHash, loadWithPrevious, replay });
    }
    const resolved = await this.resolve(scope, seen.row, kind);
    // F4-FIX-DS-C (C-03): reserva (evento `processando` com a marca da chave) gravada ANTES de chamar o emissor — o segundo
    // pedido com a mesma chave (clique duplo) vê a reserva e vira repetição; quem chega junto é desempatado pelo índice
    // único da sequência do evento. Reserva sem resultado: a rotina `manifestos-abertos` reenvia com a MESMA chave.
    const before = await claimOnce(this.deps.backend, scope, async (tx) => {
      const loaded = await loadWithPrevious(tx);
      if (loaded.previous.length > 0) return loaded;
      this.assertAuthorized(loaded.row, loaded.closure, kind);
      const prepared = await prepare(tx, loaded.row, loaded.closure, loaded.events, marker);
      const claim = await this.repository.appendEvent(tx, scope, {
        documentId: loaded.row.id, kind, result: 'processando', statusBefore: loaded.row.status, statusAfter: loaded.row.status, protocol: null,
        providerStatus: 'enviando', httpStatus: null, errorCode: null,
        message: `${EVENT_LABEL[kind]}: ${CLAIM_NOTE}. ${prepared.note} ${MARK}${marker} corpo:${bodyHash}`,
        actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: this.deps.clock.now().toISOString(),
      });
      // Ganha a reserva de menor sequência (a ordem de gravação; o instante do evento é o do início da transação).
      const claims = (await this.repository.listEvents(tx, scope, loaded.row.id)).filter((event) => event.kind === kind && markerOf(event.message) === marker);
      if (claims.some((event) => event.sequence < claim.sequence)) throw LOST_CLAIM;
      return { ...loaded, prepared };
    });
    if (!('prepared' in before)) return replay(before);
    const outcome = await this.sendWith(resolved, before.row, kind, marker, before.prepared.data);
    return this.record(scope, ctx, before.row, kind, marker, bodyHash, before.prepared.note, outcome, before.prepared.onRegistered);
  }

  /**
   * Achado 8 (auditoria Codex, TRADUTOR-2): pedido repetido com a reserva VENCIDA (2 min sem resultado do emissor). Antes a
   * repetição devolvia o `processando` da reserva para sempre (só a rotina olhava o prazo). Agora: confere o corpo (outro
   * corpo com a mesma chave → 409, nada enviado), grava uma reserva nova — duas retomadas ao mesmo tempo são desempatadas
   * pela sequência, como a primeira reserva — e reenvia com a MESMA chave de idempotência ao emissor (que devolve o mesmo
   * evento, nunca dois), gravando o resultado como a rotina `manifestos-abertos` faria.
   */
  private async resumeExpiredClaim<L extends { row: FiscalDocumentRow; previous: FiscalDocumentEvent[] }>(
    scope: FiscalScope, ctx: FiscalActorContext, seen: L,
    parts: { kind: MdfeEventKind; marker: string; bodyHash: string; loadWithPrevious: (tx: Tx) => Promise<L>; replay: (loaded: L) => MdfeEventResult },
  ): Promise<MdfeEventResult> {
    const { kind, marker, bodyHash, loadWithPrevious, replay } = parts;
    replay(seen);
    if (seen.row.status !== 'autorizada') return replay(seen);
    const resolved = await this.resolve(scope, seen.row, kind);
    const note = noteOf(kind, seen.previous[0]!.message);
    // Desempate SEM relógio: o instante do evento é o do banco (`occurred_at`) e o prazo usa o relógio injetado, então
    // "reserva nova" se decide pela sequência — qualquer evento da chave depois da reserva vencida é de outra retomada.
    const expiredSequence = Math.max(...seen.previous.map((event) => event.sequence));
    const retaken = await claimOnce(this.deps.backend, scope, async (tx) => {
      const loaded = await loadWithPrevious(tx);
      const nowMs = this.deps.clock.now().getTime();
      if (loaded.previous.some((event) => event.sequence > expiredSequence) || !claimExpired(loaded.previous, nowMs)) return { loaded, won: false };
      const claim = await this.repository.appendEvent(tx, scope, {
        documentId: loaded.row.id, kind, result: 'processando', statusBefore: loaded.row.status, statusAfter: loaded.row.status, protocol: null,
        providerStatus: 'enviando', httpStatus: null, errorCode: null,
        message: `${EVENT_LABEL[kind]}: ${CLAIM_NOTE} (retomada da reserva vencida). ${note} ${MARK}${marker} corpo:${bodyHash}`,
        actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: new Date(nowMs).toISOString(),
      });
      const others = (await this.repository.listEvents(tx, scope, loaded.row.id))
        .filter((event) => event.kind === kind && markerOf(event.message) === marker && event.sequence > expiredSequence);
      if (others.some((event) => event.sequence < claim.sequence)) throw LOST_CLAIM;
      return { loaded, won: true };
    });
    if (!retaken.won) return replay(retaken.loaded);
    const data = await this.dataFromNote(scope, retaken.loaded.row, note, marker);
    if (!data) return replay(await this.deps.backend.transaction(scope, loadWithPrevious));
    const outcome = await this.sendWith(resolved, retaken.loaded.row, kind, marker, data.data);
    return this.record(scope, ctx, retaken.loaded.row, kind, marker, bodyHash, note, outcome, data.onRegistered);
  }

  /** Provedor e ambiente que emitiram o MDF-e, com a capacidade do evento conferida (nada é enviado sem ela). */
  private async resolve(scope: FiscalScope, row: FiscalDocumentRow, kind: MdfeEventKind) {
    const resolved = await this.deps.providers.forDocument(scope, row);
    const capabilities = resolved.client.capabilities().byModel.mdfe;
    if (!resolved.client.registerEvent || !capabilities?.events.includes(kind)) {
      throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
        message: `O emissor deste MDF-e não oferece o evento de ${EVENT_LABEL[kind].toLowerCase()}. Nada foi enviado.`,
      });
    }
    return resolved;
  }

  private sendWith(resolved: Awaited<ReturnType<MdfeEventsService<Tx>['resolve']>>, row: FiscalDocumentRow, kind: MdfeEventKind, marker: string,
    data: Record<string, unknown>): Promise<ProviderEventOutcome> {
    return resolved.client.registerEvent!(resolved.context, { type: 'mdfe', reference: row.reference, kind, idempotencyKey: `mdfe-${marker}`, data });
  }
  /** Grava o resultado; "registrado" só com protocolo de 15 dígitos (senão vira `situacao_incerta`). */
  private async record(
    scope: FiscalScope, actor: Pick<FiscalActorContext, 'actorId' | 'actorKind'> & { audit: (event: FiscalAuditEventInput, tx: unknown) => Promise<void> },
    row: FiscalDocumentRow, kind: MdfeEventKind, marker: string, bodyHash: string, note: string, outcome: ProviderEventOutcome,
    onRegistered?: (tx: Tx) => Promise<void>,
  ): Promise<MdfeEventResult> {
    const proved = outcome.status === 'registrado' && PROTOCOL.test(outcome.protocol ?? '');
    const result: FiscalDocumentEventResult = proved ? 'registrado' : outcome.status === 'rejeitado' ? 'rejeitado'
      : outcome.status === 'processando' ? 'processando' : 'situacao_incerta';
    const label = `${EVENT_LABEL[kind]} ${kind === 'encerramento' ? 'do' : 'no'} MDF-e`;
    const recorded = await this.deps.backend.transaction(scope, async (tx): Promise<MdfeEventResult> => {
      const event = await this.repository.appendEvent(tx, scope, {
        documentId: row.id, kind, result, statusBefore: row.status, statusAfter: row.status, protocol: proved ? outcome.protocol! : null,
        providerStatus: outcome.status, httpStatus: null, errorCode: outcome.rejection?.code ?? null,
        message: `${label}: ${result}${outcome.rejection ? ` — ${outcome.rejection.message.slice(0, 300)}` : ''}. ${note} ${MARK}${marker} corpo:${bodyHash}`,
        actorId: actor.actorId, actorKind: actor.actorKind, occurredAt: this.deps.clock.now().toISOString(),
        // F4-FIX-O7 (item 1): o nSeqEvento do emissor vai com o evento registrado, na MESMA transação — é por ele que a rotina
        // `arquivo-fiscal-pendente` baixa o XML do evento se a guarda da primeira leitura falhar (a pendência nasce aqui).
        providerSequence: proved ? providerEventSequence(outcome) : null,
      });
      if (proved && onRegistered) await onRegistered(tx);
      const auditEvent: FiscalAuditEventInput = {
        action: EVENT_AUDIT_ACTION[kind], resource: 'fiscal_document', recordId: row.id,
        summary: `${label}: ${result}.`,
        after: { kind, result, protocol: proved ? outcome.protocol : null, sequence: outcome.sequence ?? null, ...(kind === 'encerramento' ? { encerramento: note.replace(/^enc:/u, '') } : {}) },
      };
      await actor.audit(auditEvent, tx);
      const events = await this.repository.listEvents(tx, scope, row.id);
      return {
        document: toFiscalDocumentView(row), closure: mdfeClosureOf(row, events), event, replayed: false,
        outcome: { status: result === 'registrado' ? 'registrado' : outcome.status === 'registrado' ? 'situacao_incerta' : outcome.status,
          protocol: proved ? outcome.protocol! : null, sequence: outcome.sequence ?? null, rejection: outcome.rejection ?? null },
      };
    });
    if (proved && outcome.xml) await this.archiveEventXml(scope, actor, row, recorded.event.id, outcome.xml);
    return recorded;
  }

  /**
   * FIX-CODEX-O6 (C8): o XML do evento lido pelo adaptador na resposta do pedido vai ao arquivo fiscal (`xml_evento`, com
   * SHA-256, idempotente por nota + evento + hash; o arquivo confere chave, emitente e ambiente). Falha do arquivo nunca
   * desfaz o evento registrado: o evento registrado sem `xml_evento` é pendência da rotina `arquivo-fiscal-pendente`, que
   * baixa o XML do emissor pelo nSeqEvento gravado com o evento (F4-FIX-O7, item 1). Sem os bytes na resposta (open_notas_br),
   * a primeira guarda já é da rotina.
   */
  private async archiveEventXml(
    scope: FiscalScope, actor: Pick<FiscalActorContext, 'actorId' | 'actorKind'> & { audit: (event: FiscalAuditEventInput, tx: unknown) => Promise<void> },
    row: FiscalDocumentRow, eventId: string, body: Uint8Array,
  ): Promise<void> {
    const archive = this.deps.archive;
    if (!archive) return;
    const ctx: FiscalArchiveContext = { ...scope, actorId: actor.actorId, actorKind: actor.actorKind, ownOnly: false, audit: (event, tx) => actor.audit(event as FiscalAuditEventInput, tx) };
    try {
      await this.deps.backend.transaction(scope, (tx) => archive.store(tx, ctx, { documentId: row.id, kind: 'xml_evento', eventId, body, source: row.providerId }));
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.mdfe_event.archive_failed', documentId: row.id, eventId, code: (error as { code?: string }).code ?? null },
        'XML do evento do MDF-e não guardado agora');
    }
  }

  /* ------------------------------------------------ reconsulta (rotina) ------------------------------------------------ */

  /**
   * Eventos 110112/110114/110115 sem prova (processando/incerto): reenvia com a MESMA chave de idempotência ao provedor que
   * emitiu (o provedor devolve o mesmo evento — nunca registra dois) e grava o resultado. Só consulta/confirma: nunca
   * cria evento novo por conta própria (regra 6).
   *
   * F4-FIX-DS-C (C-07): lê só os MDF-e com evento pendente (`mdfesWithPendingEvents`, uma consulta), não todos os
   * autorizados; a reserva de um pedido em andamento (sem resultado do provedor, mais nova que 2 minutos) fica com quem
   * reservou; `processed` conta só o que foi de fato reenviado (pedido sem dados para refazer não conta).
   */
  async reconcilePending(scope: FiscalScope, options: { audit: MdfeSystemAudit; limit?: number }): Promise<{ processed: number; registered: number; failed: number }> {
    const report = { processed: 0, registered: 0, failed: 0 };
    const limit = options.limit ?? 50;
    const now = this.deps.clock.now().getTime();
    const pending = await this.deps.backend.transaction(scope, async (tx) => {
      const out: Array<{ row: FiscalDocumentRow; kind: MdfeEventKind; marker: string; bodyHash: string; note: string }> = [];
      for (const id of await this.deps.manifests.repository.mdfesWithPendingEvents(tx, scope, limit)) {
        const row = await this.repository.findById(tx, scope, id);
        if (!row || row.type !== 'mdfe' || row.status !== 'autorizada') continue;
        const events = await this.repository.listEvents(tx, scope, row.id);
        for (const kind of ['encerramento', 'inclusao_condutor', 'inclusao_dfe'] as const) {
          const markers = new Set(events.filter((event) => event.kind === kind).map((event) => markerOf(event.message)).filter((value): value is string => value !== null));
          for (const marker of markers) {
            const own = events.filter((event) => event.kind === kind && markerOf(event.message) === marker);
            if (own.some((event) => FINAL.includes(event.result)) || !PENDING.includes(own.at(-1)!.result)) continue;
            if (own.every(isClaim) && !claimExpired(own, now)) continue;
            const message = own[0]!.message ?? '';
            const note = noteOf(kind, message);
            const bodyHash = /corpo:([0-9a-f]{16})/u.exec(message)?.[1] ?? '';
            out.push({ row, kind, marker, bodyHash, note });
          }
        }
      }
      return out.slice(0, limit);
    });
    for (const item of pending) {
      try {
        const data = await this.dataFromNote(scope, item.row, item.note, item.marker);
        if (!data) continue;
        report.processed += 1;
        const outcome = await this.sendWith(await this.resolve(scope, item.row, item.kind), item.row, item.kind, item.marker, data.data);
        const actor = { actorId: SYSTEM_ACTOR, actorKind: 'sistema' as const, audit: (event: FiscalAuditEventInput, tx: unknown) => options.audit(scope, event, tx) };
        const result = await this.record(scope, actor, item.row, item.kind, item.marker, item.bodyHash, item.note, outcome, data.onRegistered);
        if (result.outcome.status === 'registrado') report.registered += 1;
      } catch {
        report.failed += 1;
      }
    }
    return report;
  }
  /**
   * Refaz os dados do evento a partir da marca gravada (sem CPF na marca: o condutor é lido do cadastro; a inclusão de
   * DF-e, do pedido gravado com a mesma marca).
   */
  private async dataFromNote(
    scope: FiscalScope, row: FiscalDocumentRow, note: string, marker: string,
  ): Promise<{ data: Record<string, unknown>; onRegistered?: (tx: Tx) => Promise<void> } | null> {
    const close = /^enc:([A-Z]{2})\|(\d{7})\|(\d{4}-\d{2}-\d{2})$/u.exec(note);
    if (close) return { data: closeData(row, { uf: close[1]!, cityIbge: close[2]!, closedOn: close[3]! }) };
    if (note === 'dfe') {
      return this.deps.backend.transaction(scope, async (tx) => {
        const inclusion = (await this.deps.manifests.repository.dfeInclusions(tx, scope, row.id)).find((item) => item.marker === marker);
        const manifest = await this.deps.manifests.repository.findById(tx, scope, row.origin.id);
        if (!inclusion || !manifest) return null;
        const loadingName = await this.deps.manifests.municipalities.nameOf(scope, inclusion.loadingCityIbge, manifest.factDate);
        const unloadingName = await this.deps.manifests.municipalities.nameOf(scope, inclusion.unloadingCityIbge, manifest.factDate);
        if (!loadingName || !unloadingName) return null;
        return {
          data: {
            nProt: row.protocol, cMunCarrega: inclusion.loadingCityIbge, xMunCarrega: loadingName.trim().slice(0, 60),
            infDoc: inclusion.keys.map((chNFe) => ({ cMunDescarga: inclusion.unloadingCityIbge, xMunDescarga: unloadingName.trim().slice(0, 60), chNFe })),
          },
        };
      });
    }
    const driverMatch = /^condutor:([0-9a-f-]{36})$/u.exec(note);
    if (!driverMatch) return null;
    return this.deps.backend.transaction(scope, async (tx) => {
      const driver = await this.deps.manifests.fleet.findDriver(tx, scope, driverMatch[1]!);
      const manifest = await this.deps.manifests.repository.findById(tx, scope, row.origin.id);
      if (!driver || !manifest) return null;
      return {
        data: { xNome: driver.name.trim().slice(0, 60), CPF: driver.cpf },
        onRegistered: (registeredTx: Tx) => this.deps.manifests.repository.addEventDriver(registeredTx, scope, {
          manifestId: manifest.id, manifestVersion: manifest.rowVersion, documentId: row.id, driverId: driver.id, actorId: SYSTEM_ACTOR,
        }),
      };
    });
  }
}
