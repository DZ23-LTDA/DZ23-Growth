/**
 * F4-I5 — apoio dos testes das Configurações fiscais: dados sintéticos e um "servidor" falso por caminho. Os testes trocam
 * `@/lib/api` por `vi.fn()` e ligam `bindSettingsApi` nele. O servidor falso confere o que o real confere (senha do
 * certificado, hash da prévia) e NUNCA devolve segredo (senha, CSC): a tela é que não pode guardá-lo.
 */
import { apiError, ok } from "@/test/parties";

import { ESTAB_MATRIZ, makeModels } from "../test-utils";

import type { FiscalModelsInfo } from "../api";
import type { PaymentNotice } from "../PaymentNoticeStrip";
import type {
  ActivationPreview,
  AutoIssuePending,
  AutoIssuePreview,
  AutoIssueScope,
  AutoIssueSettings,
  CertificateMetadata,
  CertificateStatusView,
  CompanyTaxRule,
  CompanyTaxRules,
  DeliverySettings,
  EmissionEnvironment,
  FiscalProfileVersion,
  IcmsBaseChoice,
  IcmsBaseView,
  OperationRule,
  ReleaseStatus,
  SettingsEstablishment,
} from "./api";

export const CERT_PASSWORD = "SenhaDoCertificado-123";
export const CSC_VALUE = "ABCD1234EFGH5678IJKL";
export const PREVIEW_HASH = "a".repeat(64);
export const TODAY = "2026-12-10";
/** Hash que o servidor falso espera ao ligar a emissão automática (muda para simular prévia vencida). */
export const AUTO_HASH = "c".repeat(64);
/** O texto da autorização como o servidor o escreve: a tela tem de mostrá-lo sem mudar uma palavra. */
export const AUTO_TEXT = [
  "TEXTO DO SERVIDOR 1: a partir desta confirmação o DZ23 emite sozinho as notas do estabelecimento Matriz.",
  "TEXTO DO SERVIDOR 2: vale só para o que for registrado depois desta confirmação.",
  "TEXTO DO SERVIDOR 3: desligar vale na hora.",
];
export const PENDING_ID = "bbbbbbbb-0000-4000-8000-000000000001";
export const RULE_ID = "99999999-0000-4000-8000-000000000001";

export function makeEstablishment(overrides: Partial<SettingsEstablishment> = {}): SettingsEstablishment {
  return {
    id: ESTAB_MATRIZ,
    name: "Matriz",
    isHeadOffice: true,
    active: true,
    cnpj: "11222333000181",
    stateRegistration: "123456789",
    stateRegistrationUf: "SP",
    municipalRegistration: null,
    cityIbge: "3550308",
    uf: "SP",
    address: { street: "Rua das Flores", number: "100", district: "Centro", postalCode: "01001000", complement: null },
    timeZone: "America/Sao_Paulo",
    missingFiscalData: [],
    ...overrides,
  };
}

export function makeCertificate(overrides: Partial<CertificateMetadata> = {}): CertificateMetadata {
  return {
    id: "cert-1",
    establishmentId: ESTAB_MATRIZ,
    cnpj: "11222333000181",
    subject: "EMPRESA SINTETICA LTDA:11222333000181",
    issuer: "AC SINTETICA",
    serialNumber: "0A1B2C",
    notBefore: "2026-01-10T00:00:00.000Z",
    notAfter: "2027-01-10T23:59:59.000Z",
    sha256Fingerprint: "f".repeat(64),
    chainStatus: "completa",
    uploadedAt: "2026-12-01T12:00:00.000Z",
    ...overrides,
  };
}

export function makeStatus(overrides: Partial<CertificateStatusView> = {}): CertificateStatusView {
  return { establishmentId: ESTAB_MATRIZ, certificate: null, daysToExpire: null, expired: false, expiryAlerts: [], nfceCsc: null, removal: null, ...overrides };
}

export function makeProfile(overrides: Partial<FiscalProfileVersion> = {}): FiscalProfileVersion {
  return {
    id: "perfil-1",
    establishmentId: ESTAB_MATRIZ,
    regime: "simples_nacional",
    crt: "1",
    pisCofinsRegime: "simples",
    ibsCbsRegime: "simples",
    issRetentionDefault: false,
    nfceCscConfigured: false,
    fiscalProviderOverride: null,
    fiscalProviderModels: null,
    emissionEnvironment: "homologacao",
    validFrom: "2026-01-01",
    validTo: null,
    changedBy: "pessoa-1",
    reason: "migracao F4",
    ...overrides,
  };
}

export function makeRule(overrides: Partial<OperationRule> = {}): OperationRule {
  return {
    id: "regra-1",
    version: 1,
    defaultKey: "venda_mercadoria",
    name: "Venda de mercadoria",
    documentType: "nfe",
    purpose: "normal",
    cfopInternal: "5102",
    cfopInterstate: "6102",
    cfopExport: null,
    icms: { cst: null, csosn: "102", ratePpm: null, baseReductionPpm: 0, cBenef: null },
    ipi: { cst: null, useTipi: false },
    pisCofins: { cst: "49" },
    iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null },
    ibsCbs: { cstIbsCbs: "000", cclasstrib: "000001" },
    validFrom: "2026-01-01",
    validTo: null,
    validatedBy: null,
    ...overrides,
  };
}

export function makeAutoIssue(overrides: Partial<AutoIssueSettings> = {}): AutoIssueSettings {
  return { establishmentId: ESTAB_MATRIZ, enabled: false, trigger: null, models: [], since: null, enabledBy: null, approval: null, openPendings: 0, ...overrides };
}

export function makeAutoIssueOn(overrides: Partial<AutoIssueSettings> = {}): AutoIssueSettings {
  return makeAutoIssue({
    enabled: true,
    trigger: "ao_receber",
    models: ["nfe"],
    since: "2026-12-05T15:00:00.000Z",
    enabledBy: "dono-1",
    approval: { id: "aprovacao-1", approvedBy: "dono-1", approvedAt: "2026-12-05T15:00:00.000Z", previewHash: AUTO_HASH, text: AUTO_TEXT },
    ...overrides,
  });
}

export function makePending(overrides: Partial<AutoIssuePending> = {}): AutoIssuePending {
  return {
    id: PENDING_ID,
    establishmentId: ESTAB_MATRIZ,
    kind: "nao_emitida",
    reasonCode: "FISCAL_CUSTOMER_MISSING",
    message: "Nota não emitida automaticamente: o cliente da venda 42 não tem CNPJ ou CPF.",
    originKind: "venda",
    originId: "0c5a0000-0000-4000-8000-0000000000d1",
    salesDocumentId: "0c5a0000-0000-4000-8000-0000000000d1",
    fiscalDocumentId: null,
    status: "aberta",
    resolution: null,
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-09T13:00:00.000Z",
    ...overrides,
  };
}

export function makeTaxRule(overrides: Partial<CompanyTaxRule> = {}): CompanyTaxRule {
  return {
    id: RULE_ID,
    version: 3,
    taxKind: "iss",
    scope: { kind: "empresa", companyId: "empresa-1" },
    match: { lc116: "1.07" },
    ratePpm: 30_000,
    baseReductionPpm: 0,
    mvaPpm: null,
    cst: null,
    csosn: null,
    cstIbsCbs: null,
    validFrom: "2026-01-01",
    validTo: null,
    source: { act: "Configuração da empresa", url: "https://empresa.exemplo/regra", article: null, publishedOn: null, capturedOn: "2026-12-01", status: "configurada_empresa", validatedBy: null },
    notes: null,
    origin: "empresa",
    explanation: "EXPLICACAO DO SERVIDOR: configuração da empresa ainda não validada pelo contador.",
    awaitingValidation: true,
    ...overrides,
  };
}

export function makeValidatedTaxRule(overrides: Partial<CompanyTaxRule> = {}): CompanyTaxRule {
  return makeTaxRule({
    id: "99999999-0000-4000-8000-000000000002",
    taxKind: "icms",
    match: { ncmPrefix: "9608" },
    ratePpm: 180_000,
    source: { act: "Configuração da empresa", url: "https://empresa.exemplo/regra-2", article: null, publishedOn: null, capturedOn: "2026-12-01", status: "configurada_empresa", validatedBy: "contador-1" },
    explanation: "EXPLICACAO DO SERVIDOR: validada pelo contador (contador-1).",
    awaitingValidation: false,
    ...overrides,
  });
}

export function makeIcmsBaseChoice(overrides: Partial<IcmsBaseChoice> = {}): IcmsBaseChoice {
  return {
    ...makeValidatedTaxRule({ id: "99999999-0000-4000-8000-0000000000b1", version: 1, ratePpm: null, match: { operationId: "base-do-icms:cbs-ibs", ufOrigin: "SP" }, validFrom: "2026-12-26", notes: "Orientação SINTETICA do contador" }),
    validatedByName: "Dona SINTETICA",
    answer: "fora",
    accountantConfirmed: false,
    ...overrides,
  };
}

/** Exemplo com ICMS de 18%, CBS de 8,8% e IBS de 0,1% (os números vêm do servidor; aqui só para mostrar). */
export function makeIcmsBase(overrides: Partial<IcmsBaseView> = {}): IcmsBaseView {
  return {
    today: "2026-12-26",
    startsOn: "2027-01-01",
    applies: true,
    companyStates: ["SP"],
    acts: [{ uf: "PR", answer: "dentro", act: "Boletim SINTETICO do estado", guidance: false, validFrom: "2027-01-01", validTo: null }],
    choices: [],
    example: { priceCents: 100_000, icmsPercent: 18, dentro: { icmsCents: 18_000, cbsIbsCents: 6_702, keepsCents: 75_298 }, fora: { icmsCents: 16_776, cbsIbsCents: 6_802, keepsCents: 76_422 } },
    ...overrides,
  };
}

export function makePendingSourceRule(overrides: Partial<CompanyTaxRule> = {}): CompanyTaxRule {
  return makeTaxRule({
    id: "99999999-0000-4000-8000-000000000003",
    taxKind: "ibs_uf",
    scope: { kind: "nacional" },
    match: {},
    ratePpm: null,
    source: { act: "Aguardando ato oficial", url: "https://gov.exemplo/ato", article: null, publishedOn: null, capturedOn: "2026-12-01", status: "pendente_fonte", validatedBy: null },
    origin: "catalogo",
    explanation: "EXPLICACAO DO SERVIDOR: aguardando ato oficial; sem fonte publicada o cálculo recusa.",
    awaitingValidation: false,
    ...overrides,
  });
}

export interface FakeSettings {
  establishments: SettingsEstablishment[];
  statuses: Map<string, CertificateStatusView>;
  profiles: Map<string, FiscalProfileVersion[]>;
  rules: OperationRule[];
  delivery: Map<string, DeliverySettings>;
  models: FiscalModelsInfo;
  /** Cada escrita que a tela mandou (o corpo inteiro, para conferir o contrato). */
  writes: Array<{ method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body: Record<string, unknown> }>;
  /** Respostas forçadas por "MÉTODO caminho". */
  forced: Map<string, () => unknown>;
  /** Hash que o servidor espera na confirmação da produção (muda para simular prévia vencida). */
  expectedHash: string;
  /** Emissão automática por estabelecimento (padrão: desligada). */
  autoIssue: Map<string, AutoIssueSettings>;
  paymentNotices: PaymentNotice[];
  /** Hash que o servidor devolve na prévia da emissão automática e espera ao ligar. */
  autoHash: string;
  pendings: AutoIssuePending[];
  /** Perfil que só vê as notas que criou: a lista vem vazia com `restricted: true`. */
  pendingsRestricted: boolean;
  taxRules: CompanyTaxRules;
  /** PEND-257: CBS e IBS na base do ICMS, por estado. */
  icmsBase: IcmsBaseView;
  /** Tabela oficial de códigos fiscais para a busca (GET /api/lookups/fiscal-codes?type=&q=). */
  fiscalCodes: Array<{ type: string; code: string; description: string }>;
  /** Pessoas da empresa (`GET /api/users`); `null` = o perfil não tem acesso à lista (403). */
  members: Array<{ id: string; name: string }> | null;
  /** Trava da Reforma (`GET .../release`): `true` = tudo liberado para fatos de 2027. Padrão: travado, como no arquivo entregue. */
  releaseOpen: boolean;
}

export function newSettingsFake(partial: Partial<FakeSettings> = {}): FakeSettings {
  return {
    establishments: partial.establishments ?? [makeEstablishment()],
    statuses: partial.statuses ?? new Map(),
    profiles: partial.profiles ?? new Map([[ESTAB_MATRIZ, [makeProfile()]]]),
    rules: partial.rules ?? [makeRule()],
    delivery: partial.delivery ?? new Map(),
    models: partial.models ?? makeModels("comercio"),
    writes: [],
    forced: new Map(),
    expectedHash: partial.expectedHash ?? PREVIEW_HASH,
    autoIssue: partial.autoIssue ?? new Map(),
    paymentNotices: partial.paymentNotices ?? [],
    autoHash: partial.autoHash ?? AUTO_HASH,
    pendings: partial.pendings ?? [],
    pendingsRestricted: partial.pendingsRestricted ?? false,
    taxRules: partial.taxRules ?? { companyRules: [], pendingSource: [] },
    icmsBase: partial.icmsBase ?? makeIcmsBase(),
    fiscalCodes: partial.fiscalCodes ?? [],
    members: partial.members ?? null,
    releaseOpen: partial.releaseOpen ?? false,
  };
}

const estabOf = (path: string, pattern: RegExp): string => decodeURIComponent(pattern.exec(path)?.[1] ?? "");

function previewFor(fake: FakeSettings, establishmentId: string, input: { emissionEnvironment: EmissionEnvironment; validFrom: string }): ActivationPreview {
  const current = (fake.profiles.get(establishmentId) ?? []).at(-1)?.emissionEnvironment ?? "homologacao";
  return {
    previewHash: fake.expectedHash,
    establishmentId,
    validFrom: input.validFrom,
    current: { emissionEnvironment: current, fiscalProviderOverride: null },
    proposed: { emissionEnvironment: input.emissionEnvironment, fiscalProviderOverride: null },
    affected: [{ validFrom: "2026-01-01", validTo: null, current: { emissionEnvironment: current }, proposed: { emissionEnvironment: input.emissionEnvironment } }],
    effects: input.emissionEnvironment === "producao"
      ? ["As notas emitidas a partir de 10/12/2026 passam a ter valor fiscal e vão para a SEFAZ de verdade.", "Nota autorizada em produção só se desfaz por cancelamento dentro do prazo legal."]
      : ["As notas emitidas a partir de 10/12/2026 voltam a ser de homologação, sem valor fiscal."],
  };
}

const REGIME_MISSING = { code: "FISCAL_PROFILE_MISSING", message: "Este estabelecimento ainda não tem regime tributário. Informe o regime e a data de início." };
const coverOf = (versions: readonly FiscalProfileVersion[], on: string) => versions.find((version) => version.validFrom <= on && (version.validTo === null || on < version.validTo)) ?? null;

/**
 * Gravação do regime como o servidor faz (`planChange`): fecha a versão que cobre a data, abre a nova até a próxima mudança, mantém a opção de
 * CBS e IBS quando o pedido não fala dela (Simples, menos MEI) e recusa quem viu outra versão (`expectedVersionId`).
 */
export function applyRegimeChange(fake: FakeSettings, establishmentId: string, body: Record<string, unknown>): FiscalProfileVersion {
  const versions = [...(fake.profiles.get(establishmentId) ?? [])].sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  const validFrom = String(body.validFrom);
  const cover = coverOf(versions, validFrom);
  if (body.expectedVersionId !== undefined && body.expectedVersionId !== (cover?.id ?? null)) {
    throw apiError(409, "FISCAL_PROFILE_VERSION_CONFLICT", "O regime ou a opção de CBS e IBS desta data mudou enquanto você preenchia. Nada foi gravado: confira a situação atual e confirme de novo.");
  }
  const regime = body.regime as FiscalProfileVersion["regime"];
  const choosesOption = (value: FiscalProfileVersion["regime"]) => value === "simples_nacional" || value === "simples_excesso_sublimite";
  const kept = choosesOption(regime) && cover && choosesOption(cover.regime) ? cover.ibsCbsRegime : null;
  const byDefault = choosesOption(regime) || regime === "mei" ? "simples" : "regular";
  const created = makeProfile({
    ...(cover ?? {}),
    id: `perfil-gravado-${versions.length + 1}`,
    establishmentId,
    regime,
    ibsCbsRegime: (body.ibsCbsRegime as FiscalProfileVersion["ibsCbsRegime"] | undefined) ?? kept ?? byDefault,
    validFrom,
    validTo: cover ? cover.validTo : (versions.find((version) => version.validFrom > validFrom)?.validFrom ?? null),
    reason: String(body.reason),
  });
  const closed = cover && cover.validFrom < validFrom ? [{ ...cover, id: `${cover.id}-ate-${validFrom}`, validTo: validFrom }] : [];
  fake.profiles.set(establishmentId, [...versions.filter((version) => version !== cover), ...closed, created].sort((a, b) => a.validFrom.localeCompare(b.validFrom)));
  return created;
}

/** O que `GET /api/fiscal/profile/:id/release` responde (o texto é o do servidor, `release-gates-status.ts`). */
function releaseFor(fake: FakeSettings, profile: FiscalProfileVersion, on: string, option: string | undefined): ReleaseStatus {
  const outside = (option ?? profile.ibsCbsRegime) === "simples_hibrido";
  const open = on < "2027-01-01" || fake.releaseOpen;
  // Contribuinte e texto de `release-gates.ts` (`TAXPAYER_LABELS`).
  const [taxpayer, who] = outside
    ? ["simples_por_fora", "empresa do Simples Nacional que paga CBS e IBS por fora da guia"]
    : profile.ibsCbsRegime === "regular" ? [profile.regime, profile.regime === "lucro_real" ? "empresa do Lucro Real" : "empresa do Lucro Presumido"]
      : ["simples_guia_unica", "empresa do Simples Nacional que paga tudo na guia única"];
  return {
    on,
    startsOn: "2027-01-01",
    taxpayer,
    state: open ? "liberada" : "travada",
    models: [],
    message: open ? null : `Com data a partir de 01/01/2027, ainda não sai pelo DZ23 para ${who}: nenhum documento fiscal. Se você tentar emitir, o DZ23 recusa antes de usar um número da sua série e antes de enviar qualquer coisa à SEFAZ, e explica o motivo na tela.`,
    nextStep: open ? null : "Emita a nota por outro sistema autorizado e avise o seu contador. Notas com data até 31/12/2026 continuam saindo normalmente pelo DZ23.",
  };
}

type Handler = (path: string, arg?: unknown) => unknown;

const sameScope = (a: AutoIssueScope, b: { trigger: string | null; models: readonly string[] }) => a.trigger === b.trigger && a.models.join(",") === [...b.models].join(",");

export function settingsRoutes(fake: FakeSettings): { get: Handler; post: Handler; put: Handler; patch: Handler; delete: Handler } {
  const forced = (method: string, path: string) => {
    const handler = fake.forced.get(`${method} ${path}`);
    return handler ? { hit: true as const, value: handler() } : { hit: false as const, value: undefined };
  };
  const write = (method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body: unknown) => {
    fake.writes.push({ method, path, body: { ...(body as Record<string, unknown>) } });
  };
  const autoOf = (id: string): AutoIssueSettings => {
    const stored = fake.autoIssue.get(id) ?? makeAutoIssue({ establishmentId: id });
    return { ...stored, openPendings: fake.pendings.filter((pending) => pending.status === "aberta" && pending.establishmentId === id).length };
  };

  const get: Handler = (path, arg) => {
    const f = forced("GET", path);
    if (f.hit) return f.value;
    const query = (arg as { query?: Record<string, string> } | undefined)?.query ?? {};
    if (path === "/api/establishments") return ok({ items: fake.establishments });
    if (path === "/api/fiscal/v2/models") return ok(fake.models);
    const cert = /^\/api\/fiscal\/v2\/certificates\/([^/]+)$/u;
    if (cert.test(path)) {
      const id = estabOf(path, cert);
      return ok(fake.statuses.get(id) ?? makeStatus({ establishmentId: id }));
    }
    const regime = /^\/api\/fiscal\/profile\/([^/]+)\/regime$/u;
    if (regime.test(path)) {
      const versions = fake.profiles.get(estabOf(path, regime)) ?? [];
      const on = query.on ?? TODAY;
      const profile = [...versions].reverse().find((version) => version.validFrom <= on && (version.validTo === null || on < version.validTo)) ?? null;
      return ok({ profile, versions, missing: profile ? null : REGIME_MISSING, chargeStartsOn: "2027-03-01" });
    }
    const release = /^\/api\/fiscal\/profile\/([^/]+)\/release$/u;
    if (release.test(path)) {
      const profile = coverOf(fake.profiles.get(estabOf(path, release)) ?? [], query.on ?? TODAY);
      return ok(profile ? { release: releaseFor(fake, profile, query.on ?? TODAY, query.ibsCbsRegime), missing: null } : { release: null, missing: REGIME_MISSING });
    }
    if (path === "/api/fiscal/operation-rules") return ok({ items: fake.rules });
    const delivery = /^\/api\/fiscal\/v2\/delivery-settings\/([^/]+)$/u;
    if (delivery.test(path)) {
      const id = estabOf(path, delivery);
      return ok({ settings: fake.delivery.get(id) ?? { establishmentId: id, autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null, autoSince: null } });
    }
    if (path === "/api/fiscal/v2/auto-issue/pendings") {
      if (fake.pendingsRestricted) return ok({ items: [], count: 0, restricted: true });
      const items = fake.pendings.filter((pending) => (!query.status || pending.status === query.status) && (!query.establishmentId || pending.establishmentId === query.establishmentId));
      return ok({ items: items.slice(0, Number(query.limit ?? 50)), count: items.length, restricted: false });
    }
    // FIX-O9 (e): RNTRC do transportador por estabelecimento (sem cadastro por padrão).
    const carrier = /^\/api\/fiscal\/v2\/carrier-settings\/([^/]+)$/u;
    if (carrier.test(path)) {
      return ok({ settings: { establishmentId: estabOf(path, carrier), rntrc: null, rntrcConfiguredAtEmitter: false, updatedAt: null, updatedByName: null } });
    }
    const auto = /^\/api\/fiscal\/v2\/auto-issue\/([^/]+)$/u;
    if (auto.test(path)) return ok({ settings: autoOf(estabOf(path, auto)), paymentNotices: fake.paymentNotices });
    if (path === "/api/fiscal/v2/tax-rules") return ok(fake.taxRules);
    if (path === "/api/fiscal/v2/tax-rules/icms-base") return ok(fake.icmsBase);
    if (path === "/api/users") {
      if (fake.members === null) throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso à lista de pessoas.");
      return ok({ items: fake.members.map((member) => ({ ...member, email: `${member.id}@exemplo.test`, role: "user", membershipRole: "company_admin", membershipStatus: "active" })), total: fake.members.length });
    }
    if (path === "/api/lookups/fiscal-codes") {
      const term = (query.q ?? "").toLowerCase();
      const items = fake.fiscalCodes.filter((item) => item.type === query.type && (item.code.includes(term) || item.description.toLowerCase().includes(term)));
      return ok({ items: items.map(({ code, description }) => ({ code, description })) });
    }
    throw new Error(`GET inesperado ${path}`);
  };

  const post: Handler = (path, arg) => {
    const body = (arg ?? {}) as Record<string, unknown>;
    write("POST", path, body);
    const f = forced("POST", path);
    if (f.hit) return f.value;
    if (path === "/api/fiscal/v2/certificates") {
      if (body.password !== CERT_PASSWORD) throw apiError(422, "CERTIFICATE_PASSWORD_INVALID", "A senha do certificado não confere. Confira a senha e envie de novo.");
      const certificate = makeCertificate({ establishmentId: String(body.establishmentId), uploadedAt: "2026-12-10T12:00:00.000Z" });
      fake.statuses.set(certificate.establishmentId, makeStatus({ establishmentId: certificate.establishmentId, certificate, daysToExpire: 31, nfceCsc: fake.statuses.get(certificate.establishmentId)?.nfceCsc ?? null }));
      return ok({ certificate });
    }
    if (path === "/api/fiscal/v2/nfce-csc") {
      const id = String(body.establishmentId);
      const previous = fake.statuses.get(id) ?? makeStatus({ establishmentId: id });
      const cscId = String(body.cscId).padStart(6, "0");
      fake.statuses.set(id, { ...previous, nfceCsc: { configured: true, cscId, updatedAt: "2026-12-10T12:00:00.000Z" } });
      return ok({ configured: true, cscId, sentToProvider: true });
    }
    const regime = /^\/api\/fiscal\/profile\/([^/]+)\/regime$/u;
    if (regime.test(path)) {
      return ok({ profile: applyRegimeChange(fake, estabOf(path, regime), body) });
    }
    const preview = /^\/api\/fiscal\/profile\/([^/]+)\/activation\/preview$/u;
    if (preview.test(path)) return ok({ preview: previewFor(fake, estabOf(path, preview), body as { emissionEnvironment: EmissionEnvironment; validFrom: string }) });
    const activation = /^\/api\/fiscal\/profile\/([^/]+)\/activation$/u;
    if (activation.test(path)) {
      if (body.previewHash !== fake.expectedHash) throw apiError(409, "FISCAL_PREVIEW_STALE", "O perfil mudou depois da prévia. Veja a prévia de novo.");
      const id = estabOf(path, activation);
      const versions = fake.profiles.get(id) ?? [];
      const created = makeProfile({ ...(versions.at(-1) ?? {}), id: `perfil-${versions.length + 1}`, emissionEnvironment: body.emissionEnvironment as EmissionEnvironment, validFrom: String(body.validFrom), reason: String(body.reason) });
      fake.profiles.set(id, [...versions, created]);
      return ok({ profile: created });
    }
    if (path === "/api/fiscal/operation-rules/defaults") {
      if (fake.rules.length === 0) fake.rules = [makeRule(), makeRule({ id: "regra-2", defaultKey: "prestacao_servico", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, icms: { cst: null, csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null }, iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null } })];
      return ok({ created: fake.rules.length, rules: fake.rules });
    }
    if (path === "/api/fiscal/operation-rules") {
      const current = fake.rules.find((rule) => rule.id === body.ruleId);
      if (!current || current.version !== body.expectedVersion) throw apiError(409, "FISCAL_RULE_VERSION_CONFLICT", "A regra mudou desde que você abriu. Atualize a tela.");
      const saved: OperationRule = { ...current, ...(body as Partial<OperationRule>), version: current.version + 1 };
      fake.rules = fake.rules.map((rule) => (rule.id === saved.id ? saved : rule));
      return ok({ rule: saved });
    }
    if (path === "/api/establishments") {
      const created = makeEstablishment({ id: `estab-${fake.establishments.length + 1}`, name: String(body.name), cnpj: String(body.cnpj), isHeadOffice: body.isHeadOffice === true });
      fake.establishments = [...fake.establishments, created];
      return ok({ establishment: created });
    }
    const autoPreview = /^\/api\/fiscal\/v2\/auto-issue\/([^/]+)\/preview$/u;
    if (autoPreview.test(path)) {
      const id = estabOf(path, autoPreview);
      const scope = { trigger: body.trigger, models: body.models } as AutoIssueScope;
      if (scope.models.includes("nfse") && scope.models.includes("nfse_nacional")) throw apiError(400, "AUTO_ISSUE_SCOPE_INVALID", "Escolha só um tipo de NFS-e.");
      const current = autoOf(id);
      const preview: AutoIssuePreview = {
        establishmentId: id,
        establishment: { name: "Matriz", cnpj: "11222333000181" },
        scope,
        text: AUTO_TEXT,
        previewHash: fake.autoHash,
        current: { enabled: current.enabled, trigger: current.trigger, models: current.models },
        replacesCurrentApproval: current.enabled && !sameScope(scope, current),
      };
      return ok({ preview });
    }
    const autoEnable = /^\/api\/fiscal\/v2\/auto-issue\/([^/]+)\/enable$/u;
    if (autoEnable.test(path)) {
      const id = estabOf(path, autoEnable);
      if (body.confirm !== true) throw apiError(422, "AUTO_ISSUE_CONFIRMATION_REQUIRED", "Ligar a emissão automática exige a sua confirmação expressa depois de ler a prévia.");
      if (typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/u.test(body.idempotencyKey)) throw apiError(400, "VALIDATION_ERROR", "Chave de idempotência inválida.");
      if (body.previewHash !== fake.autoHash) throw apiError(409, "FISCAL_PREVIEW_STALE", "O que você confirmou não é mais o que está na prévia. Abra a prévia de novo e confirme.");
      const settings = makeAutoIssueOn({ establishmentId: id, trigger: body.trigger as AutoIssueScope["trigger"], models: body.models as AutoIssueScope["models"], since: "2026-12-10T12:00:00.000Z" });
      fake.autoIssue.set(id, settings);
      return ok({ settings: autoOf(id) });
    }
    const autoDisable = /^\/api\/fiscal\/v2\/auto-issue\/([^/]+)\/disable$/u;
    if (autoDisable.test(path)) {
      const id = estabOf(path, autoDisable);
      fake.autoIssue.set(id, makeAutoIssue({ establishmentId: id }));
      return ok({ settings: autoOf(id) });
    }
    const resolve = /^\/api\/fiscal\/v2\/auto-issue\/pendings\/([^/]+)\/resolve$/u;
    if (resolve.test(path)) {
      const id = estabOf(path, resolve);
      const found = fake.pendings.find((pending) => pending.id === id);
      if (!found) throw apiError(404, "AUTO_ISSUE_PENDING_NOT_FOUND", "Pendência não encontrada nesta empresa. Atualize a lista.");
      if (found.status === "resolvida") throw apiError(409, "AUTO_ISSUE_PENDING_ALREADY_RESOLVED", "Esta pendência já foi resolvida. Atualize a lista.");
      const text = String(body.resolution ?? "").trim();
      if (text.length < 3 || text.length > 500) throw apiError(400, "VALIDATION_ERROR", "Descreva o que foi feito (de 3 a 500 letras).");
      const saved: AutoIssuePending = { ...found, status: "resolvida", resolution: text, resolvedBy: "pessoa-1", resolvedAt: "2026-12-10T15:00:00.000Z" };
      fake.pendings = fake.pendings.map((pending) => (pending.id === id ? saved : pending));
      return ok({ pending: saved });
    }
    if (path === "/api/fiscal/v2/tax-rules/icms-base") {
      const saved = makeIcmsBaseChoice({ version: 2, answer: body.answer as IcmsBaseChoice["answer"], match: { ufOrigin: String(body.uf) }, notes: String(body.reason), validFrom: String(body.validFrom), accountantConfirmed: body.accountantConfirmed === true });
      fake.icmsBase = { ...fake.icmsBase, choices: [saved] };
      return ok({ choices: [saved] });
    }
    const validate = /^\/api\/fiscal\/v2\/tax-rules\/([^/]+)\/validate$/u;
    if (validate.test(path)) {
      const id = estabOf(path, validate);
      const found = fake.taxRules.companyRules.find((rule) => rule.id === id);
      if (!found) throw apiError(422, "TAX_RULE_INVALID", "Regra da empresa não encontrada. Atualize a lista.");
      if (found.version !== body.expectedVersion) throw apiError(409, "TAX_RULE_VERSION_CONFLICT", "A regra mudou enquanto você validava. Atualize a lista.");
      const saved: CompanyTaxRule = { ...found, version: found.version + 1, awaitingValidation: false, source: { ...found.source, validatedBy: "contador-1" }, explanation: "EXPLICACAO DO SERVIDOR: validada pelo contador (contador-1)." };
      fake.taxRules = { ...fake.taxRules, companyRules: fake.taxRules.companyRules.map((rule) => (rule.id === id ? saved : rule)) };
      return ok({ rule: saved });
    }
    throw new Error(`POST inesperado ${path}`);
  };

  const put: Handler = (path, arg) => {
    const body = (arg ?? {}) as Record<string, unknown>;
    write("PUT", path, body);
    const f = forced("PUT", path);
    if (f.hit) return f.value;
    const delivery = /^\/api\/fiscal\/v2\/delivery-settings\/([^/]+)$/u;
    if (delivery.test(path)) {
      const id = estabOf(path, delivery);
      const settings: DeliverySettings = {
        establishmentId: id,
        autoSendCustomer: body.autoSendCustomer === true,
        autoSendAccountant: body.autoSendAccountant === true,
        accountantEmail: (body.accountantEmail as string | null) ?? null,
        autoSince: body.autoSendCustomer === true || body.autoSendAccountant === true ? "2026-12-10T12:00:00.000Z" : null,
      };
      fake.delivery.set(id, settings);
      return ok({ settings });
    }
    throw new Error(`PUT inesperado ${path}`);
  };

  const patch: Handler = (path, arg) => {
    const body = (arg ?? {}) as Record<string, unknown>;
    write("PATCH", path, body);
    const f = forced("PATCH", path);
    if (f.hit) return f.value;
    const match = /^\/api\/establishments\/([^/]+)$/u.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      const next = fake.establishments.map((item) => (item.id === id ? { ...item, ...(body as Partial<SettingsEstablishment>), missingFiscalData: [] } : item));
      fake.establishments = next;
      return ok({ establishment: next.find((item) => item.id === id) });
    }
    throw new Error(`PATCH inesperado ${path}`);
  };

  const del: Handler = (path) => {
    write("DELETE", path, {});
    const f = forced("DELETE", path);
    if (f.hit) return f.value;
    const cert = /^\/api\/fiscal\/v2\/certificates\/([^/]+)$/u;
    if (cert.test(path)) {
      const id = estabOf(path, cert);
      const current = fake.statuses.get(id);
      if (!current?.certificate) throw apiError(404, "CERTIFICATE_NOT_FOUND", "Este estabelecimento não tem certificado.");
      fake.statuses.set(id, { ...current, certificate: null, daysToExpire: null, expired: false, expiryAlerts: [], removal: null });
      return ok({ establishmentId: id, certificateId: current.certificate.id, removedAt: "2026-12-10T15:00:00.000Z" });
    }
    throw new Error(`DELETE inesperado ${path}`);
  };

  return { get, post, put, patch, delete: del };
}

interface MockedMethod {
  mockImplementation: (implementation: (path: string, arg?: unknown) => Promise<unknown>) => unknown;
}

/** Liga o `api` falso (get/post/put/patch/delete) ao servidor de configurações. */
export function bindSettingsApi(mocked: { get: MockedMethod; post: MockedMethod; put: MockedMethod; patch: MockedMethod; delete: MockedMethod }, fake: FakeSettings): void {
  const routes = settingsRoutes(fake);
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    mocked[method].mockImplementation(async (path, arg) => routes[method](path, arg));
  }
}

export { apiError, ESTAB_MATRIZ };
