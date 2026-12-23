/**
 * F4-M8a — cliente das rotas de transporte do domínio novo: prestações (origem do CT-e), manifestos (origem do MDF-e), eventos do
 * MDF-e e do CT-e, e a frota (veículos e condutores).
 *
 * Só HTTP: quem decide imposto, estado da nota, prazo e prévia é o servidor. Dinheiro em centavos inteiros (`*Cents`), alíquota em
 * partes por milhão (ppm). O navegador NUNCA calcula imposto nem monta XML: aqui só se lê e se manda o `previewHash` de volta.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { listFiscalDocuments, unwrap, type FiscalDocument, type FiscalDocumentModel } from "../api";
import { issueErrorInfo, type IssueGap } from "../issue/api";

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = (value: string) => encodeURIComponent(value);

/* ------------------------------------------------------------------------------------------------
 * Modelos de transporte
 * ---------------------------------------------------------------------------------------------- */

export const TRANSPORT_MODELS = ["cte", "cteos", "cte_simplificado"] as const;
export type TransportModel = (typeof TRANSPORT_MODELS)[number];
export const isTransportModel = (model: FiscalDocumentModel): model is TransportModel => (TRANSPORT_MODELS as readonly string[]).includes(model);

export type TransportServiceKind = "carga" | "carga_simplificado" | "pessoas_valores";
export const KIND_BY_MODEL: Readonly<Record<TransportModel, TransportServiceKind>> = { cte: "carga", cte_simplificado: "carga_simplificado", cteos: "pessoas_valores" };
export const MODEL_BY_KIND: Readonly<Record<TransportServiceKind, TransportModel>> = { carga: "cte", carga_simplificado: "cte_simplificado", pessoas_valores: "cteos" };

export type TransportPartyRole = "remetente" | "expedidor" | "recebedor" | "destinatario" | "tomador_outro";
export type TransportTaker = "remetente" | "expedidor" | "recebedor" | "destinatario" | "outro";
export type TransportServiceType = "normal" | "subcontratacao" | "redespacho" | "redespacho_intermediario" | "vinculado_multimodal";
export type TransportOsService = "transporte_pessoas" | "transporte_valores" | "excesso_bagagem";
export type CargoUnit = "00" | "01" | "02" | "03" | "04" | "05";

export interface TransportService {
  id: string;
  establishmentId: string;
  kind: TransportServiceKind;
  cfop: string;
  operationNature: string;
  modal: "rodoviario";
  serviceType: TransportServiceType;
  osService: TransportOsService | null;
  serviceDescription: string | null;
  startUf: string;
  startCityIbge: string;
  endUf: string;
  endCityIbge: string;
  taker: TransportTaker;
  parties: Array<{ partyId: string; role: TransportPartyRole }>;
  serviceValueCents: number;
  receivableCents: number;
  components: Array<{ name: string; valueCents: number }>;
  cargo: { valueCents: number; predominantProduct: string; quantities: Array<{ unit: CargoUnit; type: string; quantityDec: string }> } | null;
  transportedKeys: string[];
  deliveries: Array<{ recipientPartyId: string; transportedKeys: string[]; valueCents: number; endCityIbge?: string }>;
  factDate: string;
  status: "rascunho" | "pronta" | "faturada";
  ownerId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** O que a tela manda para criar (o servidor calcula id, status e dono; nenhum imposto vai no corpo). */
export type TransportServiceInput = Omit<TransportService, "id" | "status" | "ownerId" | "rowVersion" | "createdAt" | "updatedAt" | "operationNature" | "deliveries"> & {
  operationNature?: string;
  /** Só no CT-e Simplificado. */
  deliveries?: TransportService["deliveries"];
};
export type TransportServicePatch = Partial<Omit<TransportServiceInput, "kind" | "establishmentId">>;

export interface TransportTaxLine {
  taxKind: string;
  cst: string | null;
  cclasstrib?: string | null;
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  informative: boolean;
  withheld: boolean;
  nominalRatePpm?: number;
  rateReductionPpm?: number;
  ruleId?: string;
  ruleVersion?: number;
  provisional?: boolean;
  source?: { act: string; article: string | null };
}

export interface RuleSource {
  kind: string;
  status: string;
  act: string;
  article: string | null;
  url: string | null;
  documentSha256?: string | null;
  validatedBy: string | null;
  label: string;
}

/** Prévia dos impostos do CT-e como o servidor devolve (ICMS da prestação e IBS/CBS; PIS/COFINS só quando houver). */
export interface TransportTaxPreview {
  previewHash: string;
  establishmentId: string;
  model: TransportModel;
  factDate: string;
  knownAt: string;
  icms: {
    group: string;
    cst: string;
    ufDue: string;
    scope: "interna" | "interestadual";
    vBC_cents: number;
    pRedBC_ppm: number | null;
    pICMS_ppm: number | null;
    vICMS_cents: number;
    ruleVersionIds: string[];
    basis: string[];
  };
  pisCofins: TransportTaxLine[];
  ibsCbs: {
    parts: Array<{ partId: string; cst: string | null; cclasstrib: string | null; baseCents: number; lines: TransportTaxLine[]; notes: string[] }>;
    totals: { baseCents: number; cbsCents: number; ibsUfCents: number; ibsMunCents: number; ibsCents: number; informativeCents: number; chargedCents: number };
  };
  totals: { vTPrest_cents: number; vTotDFe_cents: number; withheldCents: number; expectedNetCents: number; vTotTrib_cents: number | null };
  rules: Array<{ id: string; version: number; source: RuleSource }>;
  warnings: string[];
  /** A trava da Reforma vai recusar esta nota (o motivo está nos avisos): a tela não oferece a confirmação. Ausente = não trava. */
  blocked?: true;
}

/* ------------------------------------------------------------------------------------------------
 * Manifesto, frota e situação do MDF-e
 * ---------------------------------------------------------------------------------------------- */

export type ManifestEmitterType = "prestador_servico" | "carga_propria";
export type ManifestCarrierType = "etc" | "tac" | "ctc";
export type ManifestCargoUnit = "KG" | "TON";
export type ManifestInsuranceResponsible = "emitente" | "contratante";

export interface ManifestUnloading {
  cityIbge: string;
  cteKeys: string[];
  nfeKeys: string[];
}

export interface ManifestInsurance {
  responsible: ManifestInsuranceResponsible;
  responsibleDocument: string | null;
  insurerName: string | null;
  insurerCnpj: string | null;
  policy: string | null;
  endorsements: string[];
}

export interface Manifest {
  id: string;
  establishmentId: string;
  emitterType: ManifestEmitterType;
  carrierType: ManifestCarrierType | null;
  laterLoading: boolean;
  startUf: string;
  endUf: string;
  route: string[];
  loadingCities: string[];
  unloading: ManifestUnloading[];
  vehicleId: string;
  trailerIds: string[];
  driverIds: string[];
  contractorPartyIds: string[];
  cargo: { valueCents: number; quantityDec: string; unit: ManifestCargoUnit; predominantProduct: string | null; cargoType: string | null; ncm: string | null };
  insurance: ManifestInsurance[];
  factDate: string;
  status: "rascunho" | "pronto" | "emitido";
  ownerId: string;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type ManifestInput = Omit<Manifest, "id" | "status" | "ownerId" | "rowVersion" | "createdAt" | "updatedAt">;
export type ManifestPatch = Partial<Omit<ManifestInput, "establishmentId">>;

export interface Vehicle {
  id: string;
  establishmentId: string;
  kind: "tracao" | "reboque";
  plate: string;
  renavam: string | null;
  tareKg: number;
  capacityKg: number | null;
  capacityM3: number | null;
  bodyType: string;
  wheelType: string | null;
  ownership: "proprio" | "terceiro";
  ownerPartyId: string | null;
  ownerRntrc: string | null;
  ownerType: "tac_agregado" | "tac_independente" | "outros" | null;
  uf: string | null;
  active: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** `cpfMasked` é tudo que o servidor devolve do CPF (`***.456.789-**`): o número inteiro nunca volta. */
export interface Driver {
  id: string;
  name: string;
  cpfMasked: string;
  active: boolean;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface MdfeClosure {
  state: "aberto" | "encerramento_pendente" | "encerrado";
  protocol: string | null;
  closedAt: string | null;
}

export interface MdfeStatusView {
  document: FiscalDocument;
  closure: MdfeClosure;
  addedDrivers: Array<{ id: string; name: string; cpfMasked: string }>;
  includedDocuments: Array<{ loadingCityIbge: string; cityIbge: string; keys: string[]; protocol: string }>;
}

/** Um alerta por MDF-e aberto por dia ("aberto há N dias"). */
export interface OpenManifestAlert {
  manifestId: string;
  documentId: string;
  alertDate: string;
  openDays: number;
  authorizedAt: string;
  accessKey: string | null;
}

export interface ManifestIssuePreview {
  type: "mdfe";
  origin: { kind: "manifesto"; id: string };
  establishmentId: string;
  previewHash: string;
  /** Por que o MDF-e não vai sair agora e o que fazer, como o servidor escreveu (trava da Reforma, R-27-25). */
  warnings?: string[];
  /** A trava da Reforma vai recusar esta nota (o motivo está nos avisos): a tela não oferece a confirmação. Ausente = não trava. */
  blocked?: true;
  summary: {
    emitterType?: ManifestEmitterType;
    laterLoading?: boolean;
    startUf?: string;
    endUf?: string;
    route?: string[];
    loadingCities?: Array<{ cityIbge: string; name: string | null }>;
    unloading?: Array<{ cityIbge: string; name: string | null; ctes: number; nfes: number }>;
    vehicle?: { plate: string; ownership: string };
    trailers?: string[];
    drivers?: Array<{ id: string; name: string; cpfMasked: string }>;
    cargo?: Manifest["cargo"];
    taxes?: string;
  };
}

export interface EventOutcome {
  status: "registrado" | "rejeitado" | "processando" | "situacao_incerta";
  protocol: string | null;
  sequence: number | null;
  rejection: { code: string; message: string } | null;
}

export interface MdfeEventResult {
  document: FiscalDocument;
  closure: MdfeClosure;
  outcome: EventOutcome;
  replayed: boolean;
}

export interface DeliveryProofResult {
  document: FiscalDocument;
  outcome: EventOutcome;
  replayed: boolean;
}

export interface Page<T> {
  items: T[];
  total: number;
}

function page<T>(raw: unknown): Page<T> {
  const data = unwrap<Partial<Page<T>> | null>(raw);
  return { items: Array.isArray(data?.items) ? data.items : [], total: typeof data?.total === "number" ? data.total : 0 };
}

/* ------------------------------------------------------------------------------------------------
 * Prestações e CT-e
 * ---------------------------------------------------------------------------------------------- */

export const TRANSPORT_PAGE_SIZE = 50;

export async function listTransportServices(query: { kind?: TransportServiceKind | undefined }): Promise<Page<TransportService>> {
  return page(await api.get("/api/fiscal/v2/transport-services", { query: { ...(query.kind ? { kind: query.kind } : {}), limit: TRANSPORT_PAGE_SIZE, offset: 0 }, ...OPTIONS }));
}

export async function createTransportService(input: TransportServiceInput & { idempotencyKey: string }): Promise<TransportService> {
  return unwrap<{ transportService: TransportService }>(await api.post("/api/fiscal/v2/transport-services", input, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).transportService;
}

export async function updateTransportService(id: string, patch: TransportServicePatch & { expectedRowVersion: number; idempotencyKey: string }): Promise<TransportService> {
  return unwrap<{ transportService: TransportService }>(await api.patch(`/api/fiscal/v2/transport-services/${enc(id)}`, patch, { idempotencyKey: patch.idempotencyKey, ...OPTIONS })).transportService;
}

/** Prévia do ICMS e do IBS/CBS do CT-e, calculados no servidor (nada é gravado; vai por POST). */
export async function previewTransportTax(id: string): Promise<TransportTaxPreview> {
  return unwrap<{ preview: TransportTaxPreview }>(await api.post(`/api/fiscal/v2/transport-services/${enc(id)}/tax-preview`, {}, OPTIONS)).preview;
}

/**
 * FIX-O9 (f): as notas de UMA operação de origem (`?originKind=&originId=`): o servidor filtra, então a nota da operação aparece
 * mesmo fora das mais recentes. Tentativas da mesma operação são poucas (uma viva por vez).
 */
export async function listOriginDocuments(origin: { kind: string; id: string }, type?: FiscalDocumentModel): Promise<FiscalDocument[]> {
  return (await listFiscalDocuments({ originKind: origin.kind, originId: origin.id, ...(type ? { type } : {}), limit: 20, offset: 0 })).items;
}

/** Notas dos modelos pedidos (as mais recentes): a tela liga cada nota à operação de origem pelo `origin.id`. */
export async function listTransportDocuments(models: readonly FiscalDocumentModel[]): Promise<FiscalDocument[]> {
  const base = { limit: 100, offset: 0 };
  const result = await listFiscalDocuments(models.length > 1 ? { ...base, types: [...models] } : { ...base, type: models[0]! });
  return result.items;
}

/** NF-e autorizadas do DZ23, para escolher as notas transportadas sem digitar a chave. */
export async function listAuthorizedNfe(): Promise<FiscalDocument[]> {
  return (await listFiscalDocuments({ limit: 50, offset: 0, type: "nfe", status: "autorizada" })).items;
}

export type TransportOrigin = { kind: "prestacao_transporte" | "manifesto"; id: string };

/** Emite a partir da operação de origem guardada no servidor: o corpo leva só o tipo, a origem, o `previewHash` e a chave. */
export async function issueFromTransportOrigin(origin: TransportOrigin, input: { type: string; establishmentId: string; previewHash: string; idempotencyKey: string }): Promise<FiscalDocument> {
  return unwrap<{ document: FiscalDocument }>(await api.post("/api/fiscal/v2/documents", { ...input, origin }, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).document;
}

export interface DeliveryProofInput {
  deliveredAt: string;
  receiverDocument: string;
  receiverName: string;
  latitude?: string | null;
  longitude?: string | null;
  deliveryHash: string;
  deliveryHashAt: string;
  idempotencyKey: string;
}

export async function registerDeliveryProof(documentId: string, input: DeliveryProofInput): Promise<DeliveryProofResult> {
  return unwrap<DeliveryProofResult>(await api.post(`/api/fiscal/v2/documents/${enc(documentId)}/delivery-proof`, input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

/** FIX-O9 (g): cancela o comprovante de entrega (evento 110181) pelo protocolo do comprovante registrado. */
export async function cancelDeliveryProof(documentId: string, input: { proofProtocol: string; idempotencyKey: string }): Promise<DeliveryProofResult> {
  return unwrap<DeliveryProofResult>(await api.post(`/api/fiscal/v2/documents/${enc(documentId)}/delivery-proof/cancel`, input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

/* ------------------------------------------------------------------------------------------------
 * Manifestos e MDF-e
 * ---------------------------------------------------------------------------------------------- */

export async function listManifests(): Promise<Page<Manifest>> {
  return page(await api.get("/api/fiscal/v2/manifests", { query: { limit: TRANSPORT_PAGE_SIZE, offset: 0 }, ...OPTIONS }));
}

export async function createManifest(input: ManifestInput & { idempotencyKey: string }): Promise<Manifest> {
  return unwrap<{ manifest: Manifest }>(await api.post("/api/fiscal/v2/manifests", input, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).manifest;
}

export async function updateManifest(id: string, patch: ManifestPatch & { expectedRowVersion: number; idempotencyKey: string }): Promise<Manifest> {
  return unwrap<{ manifest: Manifest }>(await api.patch(`/api/fiscal/v2/manifests/${enc(id)}`, patch, { idempotencyKey: patch.idempotencyKey, ...OPTIONS })).manifest;
}

export async function previewManifestIssue(id: string): Promise<ManifestIssuePreview> {
  return unwrap<ManifestIssuePreview>(await api.post(`/api/fiscal/v2/manifests/${enc(id)}/preview`, {}, OPTIONS));
}

export async function listOpenManifestAlerts(): Promise<OpenManifestAlert[]> {
  return page<OpenManifestAlert>(await api.get("/api/fiscal/v2/manifests/open-alerts", OPTIONS)).items;
}

export async function getMdfeStatus(documentId: string): Promise<MdfeStatusView> {
  const data = unwrap<Partial<MdfeStatusView>>(await api.get(`/api/fiscal/v2/documents/${enc(documentId)}/mdfe`, OPTIONS));
  return {
    document: data.document as FiscalDocument,
    closure: data.closure ?? { state: "aberto", protocol: null, closedAt: null },
    addedDrivers: data.addedDrivers ?? [],
    includedDocuments: data.includedDocuments ?? [],
  };
}

export interface EventPreview {
  previewHash: string;
  /** Texto da fonte do evento (MOC MDF-e 3.00b, evento 11xxxx). */
  source: string;
}

export interface ClosePreview extends EventPreview {
  closure: MdfeClosure;
  data: Record<string, unknown>;
}

export interface DriverPreview extends EventPreview {
  driver: { id: string; name: string; cpfMasked: string };
}

export interface DocumentsPreview extends EventPreview {
  data: Record<string, unknown>;
}

export interface CloseFields {
  uf: string;
  cityIbge: string;
  closedOn: string;
}

export interface DocumentsFields {
  cityIbge: string;
  loadingCityIbge?: string;
  keys: string[];
}

const mdfePath = (documentId: string, suffix: string) => `/api/fiscal/v2/documents/${enc(documentId)}/mdfe/${suffix}`;

export async function previewClose(documentId: string, fields: CloseFields): Promise<ClosePreview> {
  return unwrap<ClosePreview>(await api.post(mdfePath(documentId, "close/preview"), fields, OPTIONS));
}

export async function closeMdfe(documentId: string, input: CloseFields & { previewHash: string; idempotencyKey: string }): Promise<MdfeEventResult> {
  return unwrap<MdfeEventResult>(await api.post(mdfePath(documentId, "close"), input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

export async function previewAddDriver(documentId: string, driverId: string): Promise<DriverPreview> {
  return unwrap<DriverPreview>(await api.post(mdfePath(documentId, "drivers/preview"), { driverId }, OPTIONS));
}

export async function addDriver(documentId: string, input: { driverId: string; previewHash: string; idempotencyKey: string }): Promise<MdfeEventResult> {
  return unwrap<MdfeEventResult>(await api.post(mdfePath(documentId, "drivers"), input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

export async function previewAddDocuments(documentId: string, fields: DocumentsFields): Promise<DocumentsPreview> {
  return unwrap<DocumentsPreview>(await api.post(mdfePath(documentId, "documents/preview"), fields, OPTIONS));
}

export async function addDocuments(documentId: string, input: DocumentsFields & { previewHash: string; idempotencyKey: string }): Promise<MdfeEventResult> {
  return unwrap<MdfeEventResult>(await api.post(mdfePath(documentId, "documents"), input, { idempotencyKey: input.idempotencyKey, ...OPTIONS }));
}

/* ------------------------------------------------------------------------------------------------
 * Frota
 * ---------------------------------------------------------------------------------------------- */

export type VehicleInput = Omit<Vehicle, "id" | "active" | "rowVersion" | "createdAt" | "updatedAt">;
export type VehiclePatch = Partial<Omit<VehicleInput, "kind" | "establishmentId">> & { active?: boolean };

export async function listVehicles(query: { kind?: Vehicle["kind"]; active?: boolean; establishmentId?: string } = {}): Promise<Vehicle[]> {
  const params = {
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.active === undefined ? {} : { active: String(query.active) }),
    ...(query.establishmentId ? { establishmentId: query.establishmentId } : {}),
    limit: 100,
    offset: 0,
  };
  return page<Vehicle>(await api.get("/api/fiscal/v2/fleet/vehicles", { query: params, ...OPTIONS })).items;
}

export async function createVehicle(input: Partial<VehicleInput> & Pick<VehicleInput, "establishmentId" | "kind" | "plate" | "tareKg" | "bodyType" | "ownership"> & { idempotencyKey: string }): Promise<Vehicle> {
  return unwrap<{ vehicle: Vehicle }>(await api.post("/api/fiscal/v2/fleet/vehicles", input, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).vehicle;
}

export async function updateVehicle(id: string, patch: VehiclePatch & { expectedRowVersion: number; idempotencyKey: string }): Promise<Vehicle> {
  return unwrap<{ vehicle: Vehicle }>(await api.patch(`/api/fiscal/v2/fleet/vehicles/${enc(id)}`, patch, { idempotencyKey: patch.idempotencyKey, ...OPTIONS })).vehicle;
}

export async function listDrivers(): Promise<Driver[]> {
  return page<Driver>(await api.get("/api/fiscal/v2/fleet/drivers", { query: { limit: 100, offset: 0 }, ...OPTIONS })).items;
}

/** O CPF vai uma vez ao servidor e nunca volta: a resposta traz só a máscara. */
export async function createDriver(input: { name: string; cpf: string; idempotencyKey: string }): Promise<Driver> {
  return unwrap<{ driver: Driver }>(await api.post("/api/fiscal/v2/fleet/drivers", input, { idempotencyKey: input.idempotencyKey, ...OPTIONS })).driver;
}

export async function updateDriver(id: string, patch: { name?: string; active?: boolean; expectedRowVersion: number; idempotencyKey: string }): Promise<Driver> {
  return unwrap<{ driver: Driver }>(await api.patch(`/api/fiscal/v2/fleet/drivers/${enc(id)}`, patch, { idempotencyKey: patch.idempotencyKey, ...OPTIONS })).driver;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface TransportProblem {
  field: string;
  problem: string;
  source: string | null;
}

export interface TransportErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  /** Regras do leiaute que a prestação, o manifesto ou o cadastro não cumpre (com a fonte). */
  problems: TransportProblem[];
  /** O que falta para o cálculo do imposto (inclusive "aguardando o ato oficial"). */
  gaps: IssueGap[];
  forbidden: boolean;
  /** A prévia vencida: refazer a prévia e confirmar de novo (chave nova). */
  stale: boolean;
  /** O pedido pode ter chegado ao servidor (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
  /** A remoção do certificado A1 foi pedida e não terminou: a emissão está bloqueada até concluir (ver `CertificateRemovalNext`). */
  certificateRemovalPending: boolean;
}

const STALE_CODES = new Set(["FISCAL_PREVIEW_STALE", "MDFE_EVENT_PREVIEW_STALE"]);

function parseProblems(value: unknown): TransportProblem[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
    .map((entry) => ({
      field: typeof entry.field === "string" ? entry.field : "",
      problem: typeof entry.problem === "string" ? entry.problem : "Dado fora da regra.",
      source: typeof entry.source === "string" ? entry.source : null,
    }));
}

export function transportErrorInfo(error: unknown): TransportErrorInfo {
  const base = issueErrorInfo(error);
  const failure = ApiError.from(error);
  return {
    message: base.message,
    serverCode: base.serverCode,
    httpStatus: base.httpStatus,
    problems: parseProblems(failure.details?.problems),
    gaps: base.gaps,
    forbidden: base.httpStatus === 403 || failure.code === "forbidden",
    stale: base.serverCode !== null && STALE_CODES.has(base.serverCode),
    uncertain: base.uncertain,
    certificateRemovalPending: base.certificateRemovalPending,
  };
}

/* ------------------------------------------------------------------------------------------------
 * FIX-O9 (e): RNTRC do transportador por estabelecimento (GET/PUT /api/fiscal/v2/carrier-settings/:establishmentId)
 * ---------------------------------------------------------------------------------------------- */

export interface CarrierSettings {
  establishmentId: string;
  /** RNTRC do transportador (8 dígitos, registro da ANTT) ou `null`. */
  rntrc: string | null;
  /** O emissor do CT-e do estabelecimento declarou ter o RNTRC no cofre dele. */
  rntrcConfiguredAtEmitter: boolean;
  /** FIX-O16: não foi possível perguntar ao emissor agora (fora do ar): a tela diz "não foi possível confirmar agora", não "não". */
  rntrcEmitterUnavailable: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
}

function carrierOf(raw: unknown, establishmentId: string): CarrierSettings {
  const data = (raw && typeof raw === "object" ? raw : {}) as Partial<CarrierSettings>;
  return {
    establishmentId: data.establishmentId ?? establishmentId,
    rntrc: typeof data.rntrc === "string" ? data.rntrc : null,
    rntrcConfiguredAtEmitter: data.rntrcConfiguredAtEmitter === true,
    rntrcEmitterUnavailable: data.rntrcEmitterUnavailable === true,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
    updatedByName: typeof data.updatedByName === "string" ? data.updatedByName : null,
  };
}

export async function getCarrierSettings(establishmentId: string): Promise<CarrierSettings> {
  const data = unwrap<{ settings?: unknown }>(await api.get(`/api/fiscal/v2/carrier-settings/${enc(establishmentId)}`, { skipGlobalErrorHandler: true }));
  return carrierOf(data?.settings, establishmentId);
}

/** Grava (ou limpa, com `null`) o RNTRC; o formato é conferido pelo servidor (422 com a explicação). */
export async function saveCarrierRntrc(establishmentId: string, rntrc: string | null): Promise<CarrierSettings> {
  const data = unwrap<{ settings?: unknown }>(await api.put(`/api/fiscal/v2/carrier-settings/${enc(establishmentId)}`, { rntrc }, { skipGlobalErrorHandler: true }));
  if (!data?.settings) throw new ApiError({ code: "server", httpStatus: 502, message: "O servidor não confirmou o RNTRC. Confira na tela se foi gravado e tente de novo.", details: {} });
  return carrierOf(data.settings, establishmentId);
}
