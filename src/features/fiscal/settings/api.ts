/**
 * F4-I5 — cliente das rotas das Configurações fiscais. Só HTTP: o servidor decide o que vale (CNPJ do certificado, prévia
 * da produção, vigência do regime). Segredos (senha do certificado, CSC) saem daqui para o servidor e nunca ficam em estado,
 * cache, URL, log ou armazenamento do navegador; nenhuma resposta traz o segredo de volta.
 *
 *   POST /api/fiscal/v2/certificates                          envia o A1 (fiscal_setup: editar)
 *   GET  /api/fiscal/v2/certificates/:establishmentId         metadados do A1 e situação do CSC (fiscal_setup: ver)
 *   POST /api/fiscal/v2/nfce-csc                              grava o CSC da NFC-e (fiscal_setup: editar)
 *   GET/POST /api/fiscal/profile/:establishmentId/regime      regime por vigência (ver / editar)
 *   GET  /api/fiscal/profile/:establishmentId/release         estado da trava de emissão da Reforma (ver)
 *   POST /api/fiscal/profile/:establishmentId/activation[/preview]   produção e reserva Focus (aprovar)
 *   GET/POST /api/fiscal/operation-rules[/defaults]           regras por operação (ver / editar)
 *   GET/PUT  /api/fiscal/v2/delivery-settings/:establishmentId       envio automático (ver / aprovar)
 *   DELETE   /api/fiscal/v2/certificates/:establishmentId     remove o A1 (aprovar)
 *   GET      /api/fiscal/v2/auto-issue/:establishmentId       emissão automática: estado, escopo, autorização (ver)
 *   POST     /api/fiscal/v2/auto-issue/:establishmentId/{preview,enable}   prévia e ligar (aprovar)
 *   POST     /api/fiscal/v2/auto-issue/:establishmentId/disable            desligar (editar)
 *   GET      /api/fiscal/v2/auto-issue/pendings               pendências da emissão automática (notas fiscais: ver)
 *   POST     /api/fiscal/v2/auto-issue/pendings/:id/resolve   resolver a pendência (notas fiscais: editar)
 *   GET      /api/fiscal/v2/tax-rules                         regras tributárias da empresa e as sem fonte oficial (ver)
 *   GET/POST /api/fiscal/v2/tax-rules/icms-base               CBS e IBS na base do ICMS, por estado (ver; escolher = editar)
 *   POST     /api/fiscal/v2/tax-rules/:ruleId/validate        o contador valida a regra da empresa (editar)
 *   POST/PATCH /api/establishments                            estabelecimentos (editar)
 */
import { SIMPLES_OPTION_FIRST_DAY, simplesOptionWindow } from "../../../../backend/shared/src/simples-option";
import { dateBr } from "../format";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { IcmsBaseAct, IcmsBaseAnswer, IcmsBaseContext, IcmsBaseExceptionKind } from "../../../../backend/shared/src/icms-base-choice";

import { unwrap } from "../api";

import type { PaymentNotice } from "../PaymentNoticeStrip";

const enc = (value: string) => encodeURIComponent(value);

/* ------------------------------------------------------------------------------------------------
 * Estabelecimentos
 * ---------------------------------------------------------------------------------------------- */

export interface EstablishmentAddress {
  street: string;
  number: string;
  district: string;
  postalCode: string;
  complement?: string | null;
}

/** Linha completa de `GET /api/establishments` (a lista da área fiscal usa só uma parte). */
export interface SettingsEstablishment {
  id: string;
  name: string;
  isHeadOffice: boolean;
  active: boolean;
  cnpj: string;
  stateRegistration: string | null;
  stateRegistrationUf: string | null;
  municipalRegistration: string | null;
  cityIbge: string | null;
  uf: string | null;
  address: EstablishmentAddress | null;
  timeZone: string;
  missingFiscalData: string[];
}

export async function listSettingsEstablishments(): Promise<SettingsEstablishment[]> {
  const data = unwrap<{ items?: SettingsEstablishment[] }>(await api.get("/api/establishments", { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

export interface EstablishmentInput {
  name: string;
  cnpj: string;
  isHeadOffice?: boolean;
  stateRegistration: string | null;
  stateRegistrationUf: string | null;
  municipalRegistration: string | null;
  cityIbge: string;
  uf: string;
  address: { street: string; number: string; district: string; postalCode: string; complement?: string | null };
}

export async function createEstablishment(input: EstablishmentInput, idempotencyKey: string): Promise<SettingsEstablishment> {
  return unwrap<{ establishment: SettingsEstablishment }>(
    await api.post("/api/establishments", { ...input, idempotencyKey }, { skipGlobalErrorHandler: true }),
  ).establishment;
}

export async function updateEstablishment(id: string, input: Partial<EstablishmentInput>): Promise<SettingsEstablishment> {
  return unwrap<{ establishment: SettingsEstablishment }>(
    await api.patch(`/api/establishments/${enc(id)}`, input, { skipGlobalErrorHandler: true }),
  ).establishment;
}

/* ------------------------------------------------------------------------------------------------
 * Certificado A1 e CSC da NFC-e
 * ---------------------------------------------------------------------------------------------- */

export interface CertificateMetadata {
  id: string;
  establishmentId: string;
  cnpj: string;
  subject: string;
  issuer: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  sha256Fingerprint: string;
  chainStatus: "autoassinado" | "completa" | "incompleta";
  uploadedAt: string;
}

export interface CertificateStatusView {
  establishmentId: string;
  certificate: CertificateMetadata | null;
  daysToExpire: number | null;
  expired: boolean;
  expiryAlerts: Array<{ thresholdDays: number; notAfter: string; createdAt: string }>;
  /** Só "configurado" e o identificador público; o CSC em si nunca é devolvido. */
  nfceCsc: { configured: true; cscId: string; updatedAt: string } | null;
  /** FIX-O9 (b): remoção pedida e ainda não concluída no emissor (a emissão fica parada até concluir); senão `null`. */
  removal: { status: "pendente"; requestedAt: string; requestedByName: string | null } | null;
}

export async function getCertificateView(establishmentId: string): Promise<CertificateStatusView> {
  const data = unwrap<Partial<CertificateStatusView>>(await api.get(`/api/fiscal/v2/certificates/${enc(establishmentId)}`, { skipGlobalErrorHandler: true }));
  return {
    establishmentId,
    certificate: data.certificate ?? null,
    daysToExpire: data.daysToExpire ?? null,
    expired: data.expired === true,
    expiryAlerts: Array.isArray(data.expiryAlerts) ? data.expiryAlerts : [],
    // Só o que a tela usa: mesmo que a resposta trouxesse mais (o servidor não traz), o código CSC não entra no cache.
    nfceCsc: data.nfceCsc ? { configured: true, cscId: data.nfceCsc.cscId, updatedAt: data.nfceCsc.updatedAt } : null,
    removal: data.removal?.status === "pendente" && typeof data.removal.requestedAt === "string"
      ? { status: "pendente", requestedAt: data.removal.requestedAt, requestedByName: data.removal.requestedByName ?? null }
      : null,
  };
}

/** Maior arquivo que o servidor aceita (5 MB); a tela confere antes de ler o arquivo. */
export const CERTIFICATE_MAX_BYTES = 5 * 1024 * 1024;

/** Lê o arquivo escolhido na memória (o navegador não grava nada em disco nem em armazenamento). */
function readBytes(file: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Não foi possível ler o arquivo."));
    reader.readAsArrayBuffer(file);
  });
}

/** Bytes do arquivo em base64, em partes (sem estourar a pilha). */
function toBase64(bytes: Uint8Array): string {
  let text = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) text += String.fromCharCode(...bytes.subarray(index, index + step));
  return btoa(text);
}

export interface CertificateUpload {
  establishmentId: string;
  file: File;
  /** A senha só existe neste objeto e na requisição; quem chama não a guarda. */
  password: string;
  idempotencyKey: string;
}

/**
 * A resposta de uma gravação veio sem o que prova que gravou. Não dá para dizer "enviado" nem "falhou": a pessoa precisa
 * conferir na tela e, se não estiver lá, tentar de novo. Fica como erro do servidor (5xx) para a tela manter a mesma chave
 * de idempotência na nova tentativa.
 */
function unconfirmedWrite(what: string): ApiError {
  return new ApiError({
    code: "server",
    httpStatus: 502,
    message: `O servidor não confirmou ${what}. Confira na lista se foi gravado e tente de novo.`,
  });
}
export async function uploadCertificate(
input: CertificateUpload): Promise<CertificateMetadata> {
  const bytes = await readBytes(input.file);
  const data = unwrap<{ certificate: CertificateMetadata }>(
    await api.post("/api/fiscal/v2/certificates", {
      establishmentId: input.establishmentId,
      idempotencyKey: input.idempotencyKey,
      filename: input.file.name,
      certificateBase64: toBase64(bytes),
      password: input.password,
    }, { skipGlobalErrorHandler: true }),
  );
  if (!data?.certificate) throw unconfirmedWrite("o envio do certificado");
  return data.certificate;
}

export async function saveNfceCsc(input: { establishmentId: string; cscId: string; csc: string }): Promise<{ configured: true; cscId: string }> {
  const data = unwrap<{ configured: true; cscId: string }>(await api.post("/api/fiscal/v2/nfce-csc", input, { skipGlobalErrorHandler: true }));
  if (!data?.cscId) throw unconfirmedWrite("a gravação do CSC");
  return { configured: true, cscId: data.cscId };
}

/* ------------------------------------------------------------------------------------------------
 * Perfil fiscal: regime por vigência, ambiente e emissor
 * ---------------------------------------------------------------------------------------------- */

export const TAX_REGIMES = ["simples_nacional", "simples_excesso_sublimite", "mei", "lucro_presumido", "lucro_real", "imune_isenta"] as const;
export type TaxRegime = (typeof TAX_REGIMES)[number];

export const TAX_REGIME_LABELS: Record<TaxRegime, string> = {
  simples_nacional: "Simples Nacional",
  simples_excesso_sublimite: "Simples Nacional (excesso de sublimite)",
  mei: "MEI",
  lucro_presumido: "Lucro presumido",
  lucro_real: "Lucro real",
  imune_isenta: "Imune ou isenta",
};

export type EmissionEnvironment = "homologacao" | "producao";

/** CBS e IBS no Simples: `simples` = dentro da guia única; `simples_hibrido` = por fora, pelo regime regular; `regular` = demais regimes. */
export const IBS_CBS_REGIMES = ["regular", "simples", "simples_hibrido"] as const;
export type IbsCbsRegime = (typeof IBS_CBS_REGIMES)[number];

export interface FiscalProfileVersion {
  id: string;
  establishmentId: string;
  regime: TaxRegime;
  crt: string;
  pisCofinsRegime: string;
  ibsCbsRegime: IbsCbsRegime;
  issRetentionDefault: boolean;
  nfceCscConfigured: boolean;
  fiscalProviderOverride: "focus_nfe" | null;
  fiscalProviderModels: string[] | null;
  emissionEnvironment: EmissionEnvironment;
  validFrom: string;
  validTo: string | null;
  changedBy: string;
  reason: string;
}

export interface FiscalProfileView {
  profile: FiscalProfileVersion | null;
  versions: FiscalProfileVersion[];
  missing: { code: string; message: string } | null;
  /** Primeiro dia em que CBS e IBS são cobrados, do catálogo do servidor; `null` = o servidor não disse. */
  chargeStartsOn: string | null;
}

export async function getFiscalProfile(establishmentId: string, on: string): Promise<FiscalProfileView> {
  const data = unwrap<Partial<FiscalProfileView>>(await api.get(`/api/fiscal/profile/${enc(establishmentId)}/regime`, { query: { on }, skipGlobalErrorHandler: true }));
  return { profile: data.profile ?? null, versions: Array.isArray(data.versions) ? data.versions : [], missing: data.missing ?? null, chargeStartsOn: data.chargeStartsOn ?? null };
}

export interface RegimeChange {
  regime: TaxRegime;
  validFrom: string;
  reason: string;
  issRetentionDefault?: boolean;
  /** R27-A5: só para o Simples; ausente = o servidor mantém a opção da data (ou o padrão do regime, se não havia). */
  ibsCbsRegime?: IbsCbsRegime;
  /** Id da versão que esta tela mostrava na data (`null` = nenhuma): se outra pessoa mudou, o servidor recusa com 409. */
  expectedVersionId?: string | null;
}

/** Trava de emissão da Reforma para uma data e um contribuinte, como o servidor a lê do arquivo de liberação. */
export interface ReleaseStatus {
  on: string;
  startsOn: string;
  taxpayer: string | null;
  state: "liberada" | "parcial" | "travada";
  models: Array<{ model: string; label: string; open: boolean; gateId: string | null; message: string | null; nextStep: string | null }>;
  message: string | null;
  nextStep: string | null;
}

/** `option`: pergunta "e se a empresa escolher isto?", sem gravar. `null` = sem regime na data. */
export async function getReleaseStatus(establishmentId: string, on: string, option: IbsCbsRegime | null): Promise<ReleaseStatus | null> {
  const data = unwrap<{ release?: ReleaseStatus | null }>(
    await api.get(`/api/fiscal/profile/${enc(establishmentId)}/release`, { query: { on, ...(option ? { ibsCbsRegime: option } : {}) }, skipGlobalErrorHandler: true }),
  );
  const release = data?.release;
  if (release === null) return null;
  // Resposta sem um estado conhecido não pode parecer "liberado".
  if (!release || !["liberada", "parcial", "travada"].includes(release.state)) throw new ApiError({ code: "server", httpStatus: 502, message: "O servidor não disse se a emissão desta data está liberada. Tente de novo." });
  return release;
}

/* ------------------------------------------------------------------------------------------------
 * R27-A5 — opção do Simples por CBS e IBS fora da guia: semestres e prazos
 *
 * Fontes em `simples-option.ts`. A opção feita até 30/10/2026 vale de janeiro a junho de 2027; sem ela o 1º semestre fica na guia
 * única e há nova chance em março de 2027, para o 2º semestre. Só 2027 é "confirmado"; os semestres seguintes aparecem com aviso, sem
 * bloquear. A CGSN 200/2026 mantém a opção e suspende os efeitos dela até o início da cobrança, que o servidor informa.
 * ---------------------------------------------------------------------------------------------- */

/** Primeiro dia do primeiro semestre com a opção, e o prazo de cada escolha: a mesma lista que o servidor lê. */
export const IBS_CBS_FIRST_DAY = SIMPLES_OPTION_FIRST_DAY;
export const optionWindowOf = simplesOptionWindow;
/** Quantos semestres a tela oferece de uma vez. */
const SEMESTER_COUNT = 4;

export interface OptionSemester {
  /** Primeiro dia do semestre (AAAA-01-01 ou AAAA-07-01). */
  start: string;
  label: string;
  /** Frase curta sob o rótulo ("já em vigor", "regra ainda não confirmada"); `null` = nada a dizer. */
  hint: string | null;
  /** Semestre em que o dia de hoje já está: a opção, se foi feita, já está valendo. */
  inProgress: boolean;
  /** `false` = a notícia da Receita não cobre este semestre; a tela avisa, não bloqueia. */
  confirmed: boolean;
}

const semesterStartOf = (year: number, half: 1 | 2): string => `${year}-${half === 1 ? "01" : "07"}-01`;

/** Os semestres que se pode escolher a partir de `today`: o semestre em curso e os seguintes. Nunca antes do primeiro semestre com a opção. */
export function optionSemesters(today: string, chargeStartsOn: string | null = null): OptionSemester[] {
  const running = chargeStartsOn !== null && today < chargeStartsOn ? `semestre em curso; cobrança desde ${dateBr(chargeStartsOn)}` : "já em vigor";
  const [yearText, monthText] = today.split("-");
  const year = Number(yearText);
  const half: 1 | 2 = Number(monthText) <= 6 ? 1 : 2;
  const currentStart = semesterStartOf(year, half);
  const result: OptionSemester[] = [];
  let cursorYear = year;
  let cursorHalf: 1 | 2 = half;
  while (result.length < SEMESTER_COUNT) {
    const start = semesterStartOf(cursorYear, cursorHalf);
    if (start >= IBS_CBS_FIRST_DAY) {
      const inProgress = start === currentStart;
      const label = `${cursorHalf}º semestre de ${cursorYear} (a partir de ${start.slice(8, 10)}/${start.slice(5, 7)}/${start.slice(0, 4)})`;
      const confirmed = optionWindowOf(start) !== null;
      result.push({ start, label, hint: inProgress ? running : confirmed ? null : "regra ainda não confirmada", inProgress, confirmed });
    }
    if (cursorHalf === 1) cursorHalf = 2;
    else {
      cursorHalf = 1;
      cursorYear += 1;
    }
  }
  return result;
}

/** A versão do perfil que vale em `date` (vigência `validFrom` inclusiva, `validTo` exclusiva), na lista que o servidor devolveu. */
export function versionOn(versions: readonly FiscalProfileVersion[], date: string): FiscalProfileVersion | null {
  return [...versions].sort((a, b) => b.validFrom.localeCompare(a.validFrom)).find((version) => version.validFrom <= date && (version.validTo === null || date < version.validTo)) ?? null;
}

/** Regimes em que a pergunta existe: Simples, menos MEI (que fica sempre na guia) e os demais regimes. */
export function asksIbsCbsOption(regime: TaxRegime): boolean {
  return regime === "simples_nacional" || regime === "simples_excesso_sublimite";
}

export interface OptionRun {
  regime: IbsCbsRegime;
  validFrom: string;
  /** Primeiro dia da versão seguinte (exclusivo); `null` = em aberto. */
  validTo: string | null;
}

/** A opção de CBS e IBS ao longo do tempo, só nas versões do Simples, juntando versões vizinhas com a mesma opção. Da mais antiga para a mais nova. */
export function optionRuns(versions: readonly FiscalProfileVersion[]): OptionRun[] {
  const runs: OptionRun[] = [];
  for (const version of [...versions].sort((a, b) => a.validFrom.localeCompare(b.validFrom))) {
    if (!asksIbsCbsOption(version.regime)) continue;
    const last = runs.at(-1);
    if (last && last.regime === version.ibsCbsRegime && last.validTo === version.validFrom) last.validTo = version.validTo;
    else runs.push({ regime: version.ibsCbsRegime, validFrom: version.validFrom, validTo: version.validTo });
  }
  return runs;
}

/** Assinatura da linha do tempo da opção: muda quando outra pessoa registra algo (usada para achar conflito antes de enviar). */
export function optionSignature(versions: readonly FiscalProfileVersion[]): string {
  return [...versions].sort((a, b) => a.validFrom.localeCompare(b.validFrom)).map((version) => `${version.id}|${version.validFrom}|${version.validTo ?? ""}|${version.regime}|${version.ibsCbsRegime}`).join(";");
}

export async function changeRegime(establishmentId: string, input: RegimeChange, idempotencyKey: string): Promise<FiscalProfileVersion> {
  return unwrap<{ profile: FiscalProfileVersion }>(
    await api.post(`/api/fiscal/profile/${enc(establishmentId)}/regime`, { ...input, idempotencyKey }, { skipGlobalErrorHandler: true }),
  ).profile;
}

export interface ActivationInput {
  emissionEnvironment: EmissionEnvironment;
  validFrom: string;
  reason: string;
}

export interface ActivationPreview {
  previewHash: string;
  establishmentId: string;
  validFrom: string;
  current: { emissionEnvironment: EmissionEnvironment; fiscalProviderOverride: "focus_nfe" | null };
  proposed: { emissionEnvironment: EmissionEnvironment; fiscalProviderOverride: "focus_nfe" | null };
  affected: Array<{ validFrom: string; validTo: string | null; current: { emissionEnvironment: EmissionEnvironment }; proposed: { emissionEnvironment: EmissionEnvironment } }>;
  /** Frases do que vai acontecer; a tela mostra como vieram. */
  effects: string[];
}

export async function previewActivation(establishmentId: string, input: ActivationInput): Promise<ActivationPreview> {
  return unwrap<{ preview: ActivationPreview }>(
    await api.post(`/api/fiscal/profile/${enc(establishmentId)}/activation/preview`, input, { skipGlobalErrorHandler: true }),
  ).preview;
}

export async function activate(establishmentId: string, input: ActivationInput & { previewHash: string }, idempotencyKey: string): Promise<FiscalProfileVersion> {
  return unwrap<{ profile: FiscalProfileVersion }>(
    await api.post(`/api/fiscal/profile/${enc(establishmentId)}/activation`, { ...input, idempotencyKey }, { skipGlobalErrorHandler: true }),
  ).profile;
}

/* ------------------------------------------------------------------------------------------------
 * Regras por operação
 * ---------------------------------------------------------------------------------------------- */

export interface OperationRule {
  id: string;
  version: number;
  defaultKey: string | null;
  name: string;
  documentType: string;
  purpose: string;
  cfopInternal: string | null;
  cfopInterstate: string | null;
  cfopExport: string | null;
  icms: { cst: string | null; csosn: string | null; ratePpm: number | null; baseReductionPpm: number; cBenef: string | null };
  /** `cEnq`: código de enquadramento legal do IPI (3 dígitos, tabela oficial); sem ele a NF-e com IPI é recusada. */
  ipi: { cst: string | null; useTipi: boolean; cEnq?: string };
  pisCofins: { cst: string | null };
  iss: { lc116: string | null; ratePpm: number | null; retained: boolean | null; municipalTaxCode: string | null };
  ibsCbs: { cstIbsCbs: string | null; cclasstrib: string | null };
  validFrom: string;
  validTo: string | null;
  validatedBy: string | null;
}

export async function listOperationRules(on: string): Promise<OperationRule[]> {
  const data = unwrap<{ items?: OperationRule[] }>(await api.get("/api/fiscal/operation-rules", { query: { on }, skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function installDefaultRules(): Promise<{ created: number }> {
  const data = unwrap<{ created?: number }>(await api.post("/api/fiscal/operation-rules/defaults", {}, { skipGlobalErrorHandler: true }));
  return { created: typeof data.created === "number" ? data.created : 0 };
}

/** Corpo de `POST /api/fiscal/operation-rules`: sempre a regra inteira (a versão nova substitui a anterior). */
export interface OperationRuleSave {
  ruleId: string;
  expectedVersion: number;
  name: string;
  documentType: string;
  purpose: string;
  cfopInternal: string | null;
  cfopInterstate: string | null;
  cfopExport: string | null;
  icms: OperationRule["icms"];
  ipi: OperationRule["ipi"];
  pisCofins: OperationRule["pisCofins"];
  iss: OperationRule["iss"];
  ibsCbs: OperationRule["ibsCbs"];
  validFrom: string;
  validTo: string | null;
  validatedBy: string | null;
}

export async function saveOperationRule(input: OperationRuleSave, idempotencyKey: string): Promise<OperationRule> {
  return unwrap<{ rule: OperationRule }>(await api.post("/api/fiscal/operation-rules", { ...input, idempotencyKey }, { skipGlobalErrorHandler: true })).rule;
}

/* ------------------------------------------------------------------------------------------------
 * Envio automático da nota
 * ---------------------------------------------------------------------------------------------- */

export interface DeliverySettings {
  establishmentId: string;
  autoSendCustomer: boolean;
  autoSendAccountant: boolean;
  accountantEmail: string | null;
  autoSince: string | null;
}

export async function getDeliverySettings(establishmentId: string): Promise<DeliverySettings> {
  return unwrap<{ settings: DeliverySettings }>(await api.get(`/api/fiscal/v2/delivery-settings/${enc(establishmentId)}`, { skipGlobalErrorHandler: true })).settings;
}

export async function putDeliverySettings(establishmentId: string, input: { autoSendCustomer: boolean; autoSendAccountant: boolean; accountantEmail: string | null }): Promise<DeliverySettings> {
  return unwrap<{ settings: DeliverySettings }>(await api.put(`/api/fiscal/v2/delivery-settings/${enc(establishmentId)}`, input, { skipGlobalErrorHandler: true })).settings;
}


/* ------------------------------------------------------------------------------------------------
 * Remover o certificado A1
 * ---------------------------------------------------------------------------------------------- */

export interface CertificateRemoval {
  establishmentId: string;
  certificateId: string;
  removedAt: string;
}

/** Só devolve quando o servidor respondeu 2xx COM `removedAt`: sem isso a tela não afirma que removeu. */
export async function removeCertificate(establishmentId: string): Promise<CertificateRemoval> {
  const data = unwrap<Partial<CertificateRemoval> | null>(await api.delete(`/api/fiscal/v2/certificates/${enc(establishmentId)}`, { skipGlobalErrorHandler: true }));
  if (!data?.removedAt) throw unconfirmedWrite("a remoção do certificado");
  return { establishmentId: data.establishmentId ?? establishmentId, certificateId: data.certificateId ?? "", removedAt: data.removedAt };
}

/* ------------------------------------------------------------------------------------------------
 * Emissão automática (F4-H2): o servidor decide e escreve o texto da autorização; a tela só mostra como veio
 * ---------------------------------------------------------------------------------------------- */

export const AUTO_ISSUE_TRIGGERS = ["ao_receber", "ao_confirmar_venda"] as const;
export type AutoIssueTrigger = (typeof AUTO_ISSUE_TRIGGERS)[number];
export const AUTO_ISSUE_MODELS = ["nfe", "nfse", "nfse_nacional"] as const;
export type AutoIssueModel = (typeof AUTO_ISSUE_MODELS)[number];

export interface AutoIssueScope {
  trigger: AutoIssueTrigger;
  models: AutoIssueModel[];
}

export interface AutoIssueSettings {
  establishmentId: string;
  enabled: boolean;
  trigger: AutoIssueTrigger | null;
  models: AutoIssueModel[];
  /** Desde quando está ligada: só o que for registrado depois disso é emitido. */
  since: string | null;
  enabledBy: string | null;
  /** Nome de exibição de quem ligou (FIX-O8); ausente ou `null` = a tela usa o mecanismo antigo (`ActorName`). */
  enabledByName?: string | null;
  /** A autorização permanente vigente, com o texto exato que o dono confirmou. */
  approval: { id: string; approvedBy: string; approvedByName?: string | null; approvedAt: string; previewHash: string; text: string[] } | null;
  openPendings: number;
}

export interface AutoIssuePreview {
  establishmentId: string;
  establishment: { name: string; cnpj: string };
  scope: AutoIssueScope;
  /** O texto que o dono lê antes de confirmar. */
  text: string[];
  previewHash: string;
  current: { enabled: boolean; trigger: AutoIssueTrigger | null; models: AutoIssueModel[] };
  /** Ligada com outro escopo: confirmar revoga a autorização atual e grava outra. */
  replacesCurrentApproval: boolean;
}

export interface AutoIssuePending {
  id: string;
  establishmentId: string | null;
  kind: "nao_emitida" | "estorno_avaliar";
  reasonCode: string;
  /** "Nota não emitida automaticamente: <motivo>", como o servidor escreveu. */
  message: string;
  originKind: "venda" | "contrato_ciclo" | null;
  originId: string | null;
  salesDocumentId: string | null;
  fiscalDocumentId: string | null;
  status: "aberta" | "resolvida";
  resolution: string | null;
  resolvedBy: string | null;
  /** Nome de quem resolveu (FIX-O8); `null` = ninguém ainda, ou o sistema. */
  resolvedByName?: string | null;
  resolvedAt: string | null;
  /** Nome de quem registrou a pendência (FIX-O8); `null` = o sistema (a rotina que consome o evento). */
  createdByName?: string | null;
  createdAt: string;
}

export interface AutoIssuePendingList {
  items: AutoIssuePending[];
  /** Perfil que só vê as notas que criou: a lista vem vazia de propósito (não é "sem pendências"). */
  restricted: boolean;
  /** FIX-O9 (c): total com os mesmos filtros (além do limite), do servidor; 0 para "só os seus". */
  count: number;
  /** Desde quando a emissão automática ligada está parada (ISO, do servidor); `null` = em dia. */
  delayedSince?: string | null;
}

export interface AutoIssuePendingsQuery {
  status?: "aberta" | "resolvida";
  establishmentId?: string;
  limit?: number;
}

/** Quantas pendências a tela lista de uma vez (o servidor aceita até 200). */
export const AUTO_ISSUE_PENDINGS_LIMIT = 50;

const settingsOf = (raw: { settings?: AutoIssueSettings } | null | undefined, what: string): AutoIssueSettings => {
  if (!raw?.settings) throw unconfirmedWrite(what);
  return raw.settings;
};

/** A configuração e, junto, o aviso do estado sobre cartão e Pix deste estabelecimento (vazio quando não há). */
export async function getAutoIssue(establishmentId: string): Promise<AutoIssueSettings & { paymentNotices: PaymentNotice[] }> {
  const data = unwrap<{ settings?: AutoIssueSettings; paymentNotices?: PaymentNotice[] }>(await api.get(`/api/fiscal/v2/auto-issue/${enc(establishmentId)}`, { skipGlobalErrorHandler: true }));
  if (!data?.settings) throw unconfirmedWrite("a situação da emissão automática");
  return { ...data.settings, paymentNotices: data.paymentNotices ?? [] };
}

export async function previewAutoIssue(establishmentId: string, scope: AutoIssueScope): Promise<AutoIssuePreview> {
  const data = unwrap<{ preview?: AutoIssuePreview }>(await api.post(`/api/fiscal/v2/auto-issue/${enc(establishmentId)}/preview`, scope, { skipGlobalErrorHandler: true }));
  if (!data?.preview) throw unconfirmedWrite("a prévia da emissão automática");
  return data.preview;
}

/** Só devolve quando o servidor respondeu 2xx com a configuração JÁ ligada: sem isso a tela não afirma que ligou. */
export async function enableAutoIssue(establishmentId: string, input: AutoIssueScope & { previewHash: string; confirm: true; idempotencyKey: string }): Promise<AutoIssueSettings> {
  const settings = settingsOf(unwrap<{ settings?: AutoIssueSettings }>(await api.post(`/api/fiscal/v2/auto-issue/${enc(establishmentId)}/enable`, input, { skipGlobalErrorHandler: true })), "ter ligado a emissão automática");
  if (!settings.enabled) throw unconfirmedWrite("ter ligado a emissão automática");
  return settings;
}

/** Só devolve quando o servidor respondeu 2xx com a configuração JÁ desligada. */
export async function disableAutoIssue(establishmentId: string): Promise<AutoIssueSettings> {
  const settings = settingsOf(unwrap<{ settings?: AutoIssueSettings }>(await api.post(`/api/fiscal/v2/auto-issue/${enc(establishmentId)}/disable`, {}, { skipGlobalErrorHandler: true })), "ter desligado a emissão automática");
  if (settings.enabled) throw unconfirmedWrite("ter desligado a emissão automática");
  return settings;
}

export async function listAutoIssuePendings(query: AutoIssuePendingsQuery): Promise<AutoIssuePendingList> {
  const params: Record<string, string | number> = {};
  if (query.status) params.status = query.status;
  if (query.establishmentId) params.establishmentId = query.establishmentId;
  if (query.limit) params.limit = query.limit;
  const data = unwrap<Partial<AutoIssuePendingList>>(await api.get("/api/fiscal/v2/auto-issue/pendings", { query: params, skipGlobalErrorHandler: true }));
  const items = Array.isArray(data?.items) ? data.items : [];
  return { items, restricted: data?.restricted === true, count: typeof data?.count === "number" && Number.isSafeInteger(data.count) && data.count >= 0 ? data.count : items.length,
    delayedSince: typeof data?.delayedSince === "string" ? data.delayedSince : null };
}

export async function resolveAutoIssuePending(id: string, resolution: string): Promise<AutoIssuePending> {
  const data = unwrap<{ pending?: AutoIssuePending }>(await api.post(`/api/fiscal/v2/auto-issue/pendings/${enc(id)}/resolve`, { resolution }, { skipGlobalErrorHandler: true }));
  if (!data?.pending) throw unconfirmedWrite("a resolução da pendência");
  return data.pending;
}

/* ------------------------------------------------------------------------------------------------
 * Regras tributárias da empresa
 * ---------------------------------------------------------------------------------------------- */

export type TaxRuleSourceStatus = "oficial" | "configurada_empresa" | "pendente_fonte";

export interface CompanyTaxRule {
  id: string;
  version: number;
  taxKind: string;
  scope: { kind: "nacional" | "uf" | "municipio" | "empresa" | "estabelecimento"; uf?: string; ibge?: string; companyId?: string; establishmentId?: string };
  match: Record<string, string | boolean | undefined>;
  ratePpm: number | null;
  baseReductionPpm: number;
  mvaPpm: number | null;
  cst: string | null;
  csosn: string | null;
  cstIbsCbs: string | null;
  validFrom: string;
  validTo: string | null;
  source: {
    act: string;
    url: string;
    article: string | null;
    publishedOn: string | null;
    capturedOn: string;
    status: TaxRuleSourceStatus;
    validatedBy: string | null;
  };
  /** Nome de exibição de quem validou (FIX-O8, só o nome, nunca e-mail); ausente ou `null` = a tela usa o mecanismo antigo (`ActorName`). */
  validatedByName?: string | null;
  notes?: string | null;
  /** `empresa` (configuração da empresa) ou `catalogo` (nacional, UF, município). */
  origin: "empresa" | "catalogo";
  /** Frase pronta do servidor sobre a fonte e a validação. */
  explanation: string;
  /** Regra da empresa ainda não validada pelo contador. */
  awaitingValidation: boolean;
}

export interface CompanyTaxRules {
  companyRules: CompanyTaxRule[];
  pendingSource: CompanyTaxRule[];
}

export async function listCompanyTaxRules(): Promise<CompanyTaxRules> {
  const data = unwrap<Partial<CompanyTaxRules>>(await api.get("/api/fiscal/v2/tax-rules", { skipGlobalErrorHandler: true }));
  return { companyRules: Array.isArray(data?.companyRules) ? data.companyRules : [], pendingSource: Array.isArray(data?.pendingSource) ? data.pendingSource : [] };
}

/** PEND-257: escolha da empresa, por estado, sobre a CBS e o IBS na base do ICMS. */
export interface IcmsBaseChoice extends CompanyTaxRule {
  answer: IcmsBaseAnswer;
  accountantConfirmed: boolean;
  /** Exceção à orientação do estado: o motivo e quem confirmou. */
  exception?: { kind: IcmsBaseExceptionKind; confirmedBy: string } | null;
}

export interface IcmsBaseView extends IcmsBaseContext {
  today: string;
  acts: IcmsBaseAct[];
  choices: IcmsBaseChoice[];
}

export interface IcmsBaseSave {
  uf: string;
  answer: IcmsBaseAnswer;
  validFrom: string;
  reason: string;
  accountantConfirmed: boolean;
  /** As escolhas do estado que a pessoa via (`id@vN`). */
  seen: string[];
  /** Só para contrariar a orientação do estado. `lastDay`: último dia; `null` = enquanto a orientação valer. */
  exception?: { kind: IcmsBaseExceptionKind; confirmedBy: string; lastDay: string | null };
}

export async function getIcmsBase(): Promise<IcmsBaseView> {
  return unwrap<IcmsBaseView>(await api.get("/api/fiscal/v2/tax-rules/icms-base", { skipGlobalErrorHandler: true }));
}

export async function saveIcmsBase(input: IcmsBaseSave): Promise<IcmsBaseChoice[]> {
  const data = unwrap<{ choices?: IcmsBaseChoice[] }>(await api.post("/api/fiscal/v2/tax-rules/icms-base", input, { skipGlobalErrorHandler: true }));
  if (!Array.isArray(data?.choices)) throw unconfirmedWrite("a escolha do estado");
  return data.choices;
}

export async function validateCompanyTaxRule(ruleId: string, expectedVersion: number): Promise<CompanyTaxRule> {
  const data = unwrap<{ rule?: CompanyTaxRule }>(await api.post(`/api/fiscal/v2/tax-rules/${enc(ruleId)}/validate`, { expectedVersion }, { skipGlobalErrorHandler: true }));
  if (!data?.rule) throw unconfirmedWrite("a validação da regra");
  return data.rule;
}