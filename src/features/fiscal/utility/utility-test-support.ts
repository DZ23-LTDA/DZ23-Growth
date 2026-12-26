/**
 * F4-M8b — apoio dos testes das telas de NFCom, NFGás e DC-e: contratos e ciclos, perfis e assinantes da NFCom, unidades e
 * leituras do gás, declarações de conteúdo e um "servidor" falso por caminho. Todos os números, textos e hashes da prévia são do
 * servidor falso: o que o teste confere é que a tela mostra exatamente o que veio e devolve o `previewHash` certo. Nenhum
 * cálculo de imposto, de consumo nem de XML aqui.
 */
import { act } from "@testing-library/react";

import { apiError, ok } from "@/test/parties";

import { ESTAB_MATRIZ, PESSOA_MARIA, PESSOA_PADARIA, PARTIES, fiscalRoutes, makeDoc, newFake, type FakeFiscal } from "../test-utils";

import type { FiscalDocument } from "../api";
import type { ContractBillingRow, ContractDetail, ContractSummary } from "../../sales/api";
import type { DceDeclaration, DcePreview } from "../dce/api";
import type { GasReading, GasUnit } from "../gas/api";
import type { NfcomProfile, NfcomSubscriber } from "../telecom/api";
import type { UtilityPreview } from "./api";

export { ESTAB_MATRIZ, PESSOA_MARIA, PESSOA_PADARIA, makeDoc, newFake };

export const CONTRACT_ID = "c0c0c0c0-0000-4000-8000-000000000001";
export const CONTRACT_2_ID = "c0c0c0c0-0000-4000-8000-000000000002";
export const CYCLE_ID = "cccc0000-0000-4000-8000-000000000001";
export const CYCLE_2_ID = "cccc0000-0000-4000-8000-000000000002";
export const PRODUCT_ID = "bbbb0000-0000-4000-8000-000000000001";
export const PRODUCT_2_ID = "bbbb0000-0000-4000-8000-000000000002";
export const UNIT_ID = "dddd0000-0000-4000-8000-000000000001";
export const DECLARATION_ID = "eeee0000-0000-4000-8000-000000000001";
export const NFCOM_DOC_ID = "aaaaaaaa-2222-4000-8000-000000000001";
export const NFGAS_DOC_ID = "aaaaaaaa-2222-4000-8000-000000000002";
export const DCE_DOC_ID = "aaaaaaaa-2222-4000-8000-000000000003";
export const PREVIEW_HASH = "a".repeat(64);
export const DCE_HASH = "d".repeat(64);

export function makeContract(overrides: Partial<ContractSummary> = {}): ContractSummary {
  return {
    id: CONTRACT_ID,
    number: 12,
    partyId: PESSOA_MARIA,
    status: "ativo",
    billing: { frequency: "mensal", dayOfMonth: 10, startDate: "2026-01-10", end: { mode: "sem_fim" }, paymentMethod: "boleto" },
    billingsGenerated: 2,
    ownerId: "usuario-1",
    createdAt: "2026-01-05T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    version: "2026-12-01T10:00:00.000000Z",
    ...overrides,
  };
}

export function makeBilling(overrides: Partial<ContractBillingRow> = {}): ContractBillingRow {
  return { id: CYCLE_ID, competence: "2026-12", dueDate: "2026-12-10", amountCents: 10000, salesDocumentId: "venda-1", status: "gerada", ...overrides };
}

export function makeContractDetail(overrides: Partial<ContractDetail> = {}): ContractDetail {
  return {
    ...makeContract(),
    amountCents: 10000,
    items: [{ id: "item-1", description: "Internet 300 Mega", quantity: "1", unitPriceCents: 10000, discountCents: 0 }],
    billings: [makeBilling(), makeBilling({ id: CYCLE_2_ID, competence: "2026-11", dueDate: "2026-11-10", status: "cancelada" })],
    next: null,
    ...overrides,
  };
}

export function makeProfile(overrides: Partial<NfcomProfile> = {}): NfcomProfile {
  return {
    id: "pf-1", productId: PRODUCT_ID, cClass: "0100101", prepaid: false, unit: "4", fustFunttel: false, rowVersion: 1,
    createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...overrides,
  };
}

export function makeSubscriber(overrides: Partial<NfcomSubscriber> = {}): NfcomSubscriber {
  return {
    id: "sb-1", contractId: CONTRACT_ID, subscriberCode: "A-1001", subscriberType: "1", serviceType: "4", serviceAddressCityIbge: "5208707",
    mainTerminal: null, mainTerminalUf: null, rowVersion: 1, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...overrides,
  };
}

export function makeUnit(overrides: Partial<GasUnit> = {}): GasUnit {
  return {
    id: UNIT_ID, contractId: CONTRACT_ID, productId: PRODUCT_2_ID, unitCode: "UC-77", installationType: "1", consumptionClass: "01", classDescription: null,
    serviceAddressCityIbge: "5208707", cClass: "0200101", meter: { equipmentType: "1", meterType: "3", serial: "MED-0099" }, rowVersion: 1,
    createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...overrides,
  };
}

export function makeReading(overrides: Partial<GasReading> = {}): GasReading {
  return {
    id: "rd-1", unitId: UNIT_ID, previousReadOn: "2026-10-10", previousDec: "1000.0000", readOn: "2026-11-10", currentDec: "1234.5000",
    consumptionDec: "234.5000", correctionFactorDec: null, nextReadOn: "2026-12-10", createdAt: "2026-11-10T10:00:00.000Z", ...overrides,
  };
}

export function makeDce(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return makeDoc({ id: DCE_DOC_ID, type: "dce", number: "3", origin: { kind: "declaracao_conteudo", id: DECLARATION_ID }, totals: { documentCents: 7500, withheldCents: 0, expectedNetCents: 7500 }, ...overrides });
}

export function makeDeclaration(overrides: Partial<DceDeclaration & { locked: boolean }> = {}): DceDeclaration & { locked: boolean } {
  return {
    id: DECLARATION_ID, establishmentId: ESTAB_MATRIZ, emitterRole: "proprio", senderPartyId: null, recipientPartyId: PESSOA_PADARIA, factDate: "2026-12-09",
    items: [{ description: "Livros usados", ncm: null, quantityDec: "3", unitValueCents: 2500, additionalInfo: null }],
    transport: { mode: "correios", carrierCnpj: null }, additionalInfo: null, marketplaceSite: null,
    totalCents: 7500, createdBy: "usuario-1", createdAt: "2026-12-09T14:00:00.000Z", updatedAt: "2026-12-09T14:00:00.000Z", locked: false,
    ...overrides,
  };
}

export function makeDcePreview(overrides: Partial<DcePreview> = {}): DcePreview {
  return {
    declarationId: DECLARATION_ID, previewHash: DCE_HASH, factDate: "2026-12-09", totalCents: 7500,
    items: [{ nItem: 1, description: "Livros usados", quantityDec: "3", unitValueCents: 2500, valueCents: 7500 }],
    sender: { name: "Empresa A", document: "11.222.333/0001-81" },
    recipient: { name: "Padaria Sol", document: "***.456.789-**" },
    issues: [], canEmit: true,
    role: { role: "proprio", credentialed: true, step: null },
    notice: "A DC-e é uma declaração para transportar bens ou mercadorias quando nota fiscal não é exigida. Ela não substitui nem desobriga a nota fiscal.",
    ...overrides,
  };
}

/** Prévia da NFCom ou da NFGás como o servidor devolve: grupos de imposto no leiaute (tag → campos), centavos e ppm. */
export function makeUtilityPreview(model: "nfcom" | "nfgas" = "nfcom", overrides: Partial<UtilityPreview> = {}): UtilityPreview {
  return {
    previewHash: PREVIEW_HASH,
    model,
    origin: { kind: "contrato_ciclo", id: `${CONTRACT_ID}:${CYCLE_ID}` },
    factDate: "2026-12-01",
    knownAt: "2026-12-10T12:00:00.000Z",
    items: [{
      itemId: "item-1",
      icms: { ICMS00: { CST: "00", vBC_cents: 10000, pICMS_ppm: 170000, vICMS_cents: 1700 } },
      pis: { CST: "01", vBC_cents: 10000, pPIS_ppm: 6500, vPIS_cents: 65 },
      cofins: { CST: "01", vBC_cents: 10000, pCOFINS_ppm: 30000, vCOFINS_cents: 300 },
      ibsCbs: { CST: "000", cClassTrib: "000001", gIBSCBS: { vBC_cents: 7935, gIBSUF: { pIBSUF_ppm: 1000, vIBSUF_cents: 8 } } },
      ibsCbsBaseCents: 7935,
    }],
    totals: { documentCents: 10000, withheldCents: 0, expectedNetCents: 10000 },
    rules: [{ id: "icms-go", version: 1, source: { kind: "empresa", status: "configurada_empresa", act: "Regra de ICMS da empresa", article: null, url: null, documentSha256: null, validatedBy: null, label: "Regra de ICMS da empresa" } }],
    warnings: ["Regra da empresa ainda não validada pelo contador."],
    ...overrides,
  };
}

export const FUST_GAP = {
  code: "TAX_RULE_PENDING_OFFICIAL_SOURCE", itemId: "item-1", taxKind: "fust",
  message: "FUST e FUNTTEL aguardando ato oficial: a Lei 9.998/2000 e a Lei 10.052/2000 ainda não foram carregadas (PEND-55). A emissão da NFCom com FUST fica bloqueada.",
};

export interface UtilityFake {
  fiscal: FakeFiscal;
  contracts: ContractSummary[];
  details: Map<string, ContractDetail>;
  products: Array<{ id: string; name: string; type: "produto" | "servico" }>;
  profiles: NfcomProfile[];
  subscribers: NfcomSubscriber[];
  units: GasUnit[];
  readings: Map<string, GasReading[]>;
  declarations: Array<DceDeclaration & { locked: boolean }>;
  preview: UtilityPreview;
  dcePreview: DcePreview;
  calls: Array<{ method: string; path: string; body?: unknown; options?: unknown }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
  /** O que o servidor devolve ao emitir (padrão: nota em processamento, nunca "autorizada" por conta própria). */
  afterIssue: (type: string, originId: string) => FiscalDocument;
}

export function newUtilityFake(partial: Partial<UtilityFake> = {}): UtilityFake {
  const fiscal = partial.fiscal ?? newFake({ documents: [] });
  return {
    fiscal,
    contracts: partial.contracts ?? [makeContract()],
    details: partial.details ?? new Map([[CONTRACT_ID, makeContractDetail()]]),
    products: partial.products ?? [{ id: PRODUCT_ID, name: "Internet 300 Mega", type: "servico" }, { id: PRODUCT_2_ID, name: "Gás canalizado", type: "servico" }],
    profiles: partial.profiles ?? [makeProfile()],
    subscribers: partial.subscribers ?? [makeSubscriber()],
    units: partial.units ?? [makeUnit()],
    readings: partial.readings ?? new Map([[UNIT_ID, [makeReading()]]]),
    declarations: partial.declarations ?? [makeDeclaration()],
    preview: partial.preview ?? makeUtilityPreview("nfcom"),
    dcePreview: partial.dcePreview ?? makeDcePreview(),
    calls: [],
    forced: new Map(),
    afterIssue: partial.afterIssue ?? ((type, originId) => makeDoc({
      id: type === "dce" ? DCE_DOC_ID : type === "nfgas" ? NFGAS_DOC_ID : NFCOM_DOC_ID, type: type as FiscalDocument["type"], status: "processando",
      accessKey: null, number: null, protocol: null, authorizedAt: null, origin: { kind: type === "dce" ? "declaracao_conteudo" : "contrato_ciclo", id: originId },
    })),
  };
}

/** FIX-O10 (g): o `previewHash` é por origem (contrato:ciclo), como no servidor: a prévia de um ciclo não serve para emitir outro. */
export const previewHashOf = (originId: string, base: string = PREVIEW_HASH): string => {
  let sum = 2166136261;
  for (const char of originId) sum = Math.imul(sum ^ char.charCodeAt(0), 16777619) >>> 0;
  return base.slice(0, 56) + sum.toString(16).padStart(8, "0");
};

const page = <T>(items: T[]) => ok({ items: [...items], total: items.length });
const lastId = (path: string) => decodeURIComponent(path.split("?")[0]!.split("/").filter(Boolean).at(-1) ?? "");
const idAfter = (path: string, segment: string) => new RegExp(`/${segment}/([^/]+)`, "u").exec(path)?.[1] ?? "";

/** Liga o `api` falso ao servidor da NFCom, do gás e da DC-e; o que não é deles (modelos, notas, estabelecimentos) vai ao servidor fiscal. */
type Handler3 = (path: string, arg?: unknown, options?: unknown) => unknown;

export function utilityRoutes(fake: UtilityFake): { get: Handler3; post: Handler3; put: Handler3 } {
  const base = fiscalRoutes(fake.fiscal);
  const forced = (method: string, path: string) => fake.forced.get(`${method} ${path}`);
  const record = (method: string, path: string, body?: unknown, options?: unknown) => fake.calls.push({ method, path, body, options });
  const now = "2026-12-10T12:00:00.000Z";
  return {
    get: (path, arg) => {
      record("GET", path, undefined, arg);
      const override = forced("GET", path);
      if (override) return override();
      if (path === "/api/sales/contracts") return page(fake.contracts);
      if (/^\/api\/sales\/contracts\/[^/]+$/u.test(path)) {
        const found = fake.details.get(lastId(path));
        if (!found) throw apiError(404, "CONTRACT_NOT_FOUND", "Contrato não encontrado.");
        return ok(found);
      }
      if (/^\/api\/parties\/[^/]+$/u.test(path)) {
        const party = PARTIES.find((item) => item.id === lastId(path));
        return ok(party ?? PARTIES[0]);
      }
      if (path === "/api/lookups/fiscal-codes") return ok({ items: [{ code: "0100101", description: "Acesso à internet banda larga" }] });
      if (path === "/api/catalog/items") return ok({ items: fake.products.map((item) => ({ ...item, active: true })), total: fake.products.length, page: 1, pageSize: 100 });
      if (path === "/api/fiscal/v2/telecom/product-profiles") return page(fake.profiles);
      if (path === "/api/fiscal/v2/telecom/subscribers") return page(fake.subscribers);
      if (path === "/api/fiscal/v2/gas/units") return page(fake.units);
      if (/\/gas\/units\/[^/]+\/readings$/u.test(path)) return ok({ items: [...(fake.readings.get(idAfter(path, "units")) ?? [])] });
      if (path === "/api/fiscal/v2/dce/declarations") return page(fake.declarations);
      if (/\/dce\/declarations\/[^/]+$/u.test(path)) {
        const found = fake.declarations.find((item) => item.id === lastId(path));
        if (!found) throw apiError(404, "DCE_DECLARATION_NOT_FOUND", "Declaração de conteúdo não encontrada nesta empresa.");
        return ok({ declaration: found });
      }
      return base.get!(path, arg);
    },
    post: (path, body, options) => {
      record("POST", path, body, options);
      const override = forced("POST", path);
      if (override) return override();
      const input = (body ?? {}) as Record<string, unknown>;
      const previewOf = (model: "nfcom" | "nfgas", request: Record<string, unknown>) => {
        const originId = `${String(request.contractId)}:${String(request.cycleId)}`;
        return { ...fake.preview, model, origin: { kind: "contrato_ciclo", id: originId }, previewHash: previewHashOf(originId, fake.preview.previewHash) };
      };
      if (path === "/api/fiscal/v2/telecom/nfcom/preview") return ok(previewOf("nfcom", input));
      if (path === "/api/fiscal/v2/gas/nfgas/preview") return ok(previewOf("nfgas", input));
      if (/\/gas\/units\/[^/]+\/readings$/u.test(path)) {
        const unitId = idAfter(path, "units");
        const list = fake.readings.get(unitId) ?? [];
        const reading = makeReading({
          id: `rd-${list.length + 1}`, unitId, previousReadOn: String(input.previousReadOn), previousDec: String(input.previousDec), readOn: String(input.readOn), currentDec: String(input.currentDec),
          consumptionDec: "0.0000", correctionFactorDec: (input.correctionFactorDec as string | null) ?? null, nextReadOn: String(input.nextReadOn),
        });
        fake.readings.set(unitId, [...list, reading]);
        return ok({ reading, replayed: false });
      }
      if (path === "/api/fiscal/v2/dce/declarations") {
        const created = makeDeclaration({ id: "eeee0000-0000-4000-8000-0000000000aa", ...(input as Partial<DceDeclaration>), totalCents: 7500, locked: false });
        fake.declarations.push(created);
        return ok({ declaration: created });
      }
      if (/\/dce\/declarations\/[^/]+\/preview$/u.test(path)) return ok({ preview: { ...fake.dcePreview, declarationId: idAfter(path, "declarations") } });
      if (path === "/api/fiscal/v2/documents") {
        // FIX-O9 (28): como o servidor, só emite com o previewHash da última prévia (DC-e: a da declaração; NFCom/NFGás: a do ciclo).
        const origin = input.origin as { kind: string; id: string };
        const expected = input.type === "dce" ? fake.dcePreview.previewHash : previewHashOf(origin.id, fake.preview.previewHash);
        if (input.previewHash !== expected) throw apiError(409, "FISCAL_PREVIEW_STALE", "O que você confirmou não é mais o que está na prévia.");
        const document = fake.afterIssue(String(input.type), origin.id);
        fake.fiscal.documents.push(document);
        return ok({ document });
      }
      return base.post!(path, body);
    },
    put: (path, body, options) => {
      record("PUT", path, body, options);
      const override = forced("PUT", path);
      if (override) return override();
      const input = (body ?? {}) as Record<string, unknown>;
      const version = input.expectedRowVersion as number | undefined;
      if (/\/telecom\/product-profiles\/[^/]+$/u.test(path)) {
        const productId = lastId(path);
        const index = fake.profiles.findIndex((item) => item.productId === productId);
        if (index >= 0 && fake.profiles[index]!.rowVersion !== version) throw apiError(409, "NFCOM_VERSION_CONFLICT", "O cadastro mudou desde que você abriu. Abra de novo e repita a alteração.", { currentRowVersion: fake.profiles[index]!.rowVersion });
        const saved = makeProfile({ id: index >= 0 ? fake.profiles[index]!.id : `pf-${fake.profiles.length + 1}`, productId, ...(input as Partial<NfcomProfile>), rowVersion: index >= 0 ? fake.profiles[index]!.rowVersion + 1 : 1, updatedAt: now });
        if (index >= 0) fake.profiles[index] = saved; else fake.profiles.push(saved);
        return ok({ profile: saved, created: index < 0 });
      }
      if (/\/telecom\/subscribers\/[^/]+$/u.test(path)) {
        const contractId = lastId(path);
        const index = fake.subscribers.findIndex((item) => item.contractId === contractId);
        if (index >= 0 && fake.subscribers[index]!.rowVersion !== version) throw apiError(409, "NFCOM_VERSION_CONFLICT", "O cadastro mudou desde que você abriu. Abra de novo e repita a alteração.", { currentRowVersion: fake.subscribers[index]!.rowVersion });
        const saved = makeSubscriber({ id: index >= 0 ? fake.subscribers[index]!.id : `sb-${fake.subscribers.length + 1}`, contractId, ...(input as Partial<NfcomSubscriber>), rowVersion: index >= 0 ? fake.subscribers[index]!.rowVersion + 1 : 1, updatedAt: now });
        if (index >= 0) fake.subscribers[index] = saved; else fake.subscribers.push(saved);
        return ok({ subscriber: saved, created: index < 0 });
      }
      if (/\/gas\/contracts\/[^/]+\/unit$/u.test(path)) {
        const contractId = idAfter(path, "contracts");
        const index = fake.units.findIndex((item) => item.contractId === contractId);
        if (index >= 0 && fake.units[index]!.rowVersion !== version) throw apiError(409, "GAS_VERSION_CONFLICT", "A unidade consumidora mudou desde que você abriu (ou o código já está em uso). Abra de novo e repita a alteração.", { currentRowVersion: fake.units[index]!.rowVersion });
        const saved = makeUnit({ id: index >= 0 ? fake.units[index]!.id : `dddd0000-0000-4000-8000-0000000000${String(fake.units.length + 10)}`, contractId, ...(input as Partial<GasUnit>), rowVersion: index >= 0 ? fake.units[index]!.rowVersion + 1 : 1, updatedAt: now });
        if (index >= 0) fake.units[index] = saved; else fake.units.push(saved);
        return ok({ unit: saved, created: index < 0 });
      }
      if (/\/dce\/declarations\/[^/]+$/u.test(path)) {
        const id = lastId(path);
        const index = fake.declarations.findIndex((item) => item.id === id);
        if (index < 0) throw apiError(404, "DCE_DECLARATION_NOT_FOUND", "Declaração de conteúdo não encontrada nesta empresa.");
        fake.declarations[index] = { ...fake.declarations[index]!, ...(input as Partial<DceDeclaration>) };
        return ok({ declaration: fake.declarations[index] });
      }
      throw new Error(`PUT inesperado ${path}`);
    },
  };
}

/** Liga o `api` falso (com `put`) ao servidor desta tarefa. */
export function bindUtilityApi(api: unknown, fake: UtilityFake): void {
  const routes = utilityRoutes(fake);
  const mocked = api as Record<"get" | "post" | "put" | "patch" | "delete", { mockImplementation: (fn: (path: string, arg?: unknown, options?: unknown) => Promise<unknown>) => void }>;
  for (const method of ["get", "post", "put"] as const) {
    const handler = routes[method];
    mocked[method].mockImplementation(async (path: string, arg?: unknown, options?: unknown) => handler(path, arg, options));
  }
  for (const method of ["patch", "delete"] as const) {
    mocked[method].mockImplementation(async (path: string) => {
      throw new Error(`${method.toUpperCase()} inesperado ${path}`);
    });
  }
}

/** Deixa terminarem as consultas em andamento (e os avisos do React Query) antes de o teste acabar: o gate "sem avisos" não admite `act`. */
export const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

export const callsTo = (fake: UtilityFake, method: string, pattern: RegExp) => fake.calls.filter((call) => call.method === method && pattern.test(call.path));

const OWN_PATHS = /^(\/api\/sales\/contracts|\/api\/catalog\/items|\/api\/lookups\/fiscal-codes|\/api\/parties\/|\/api\/fiscal\/v2\/(telecom|gas|dce)\/)/u;

/** Liga o servidor desta tarefa POR CIMA de um servidor já ligado (as Configurações fiscais): só os caminhos dela mudam de mão. */
export function bindUtilityOver(api: unknown, fake: UtilityFake): void {
  const routes = utilityRoutes(fake);
  const mocked = api as Record<"get" | "put", { getMockImplementation: () => ((path: string, arg?: unknown, options?: unknown) => Promise<unknown>) | undefined; mockImplementation: (fn: (path: string, arg?: unknown, options?: unknown) => Promise<unknown>) => void }>;
  for (const method of ["get", "put"] as const) {
    const previous = mocked[method].getMockImplementation();
    const handler = routes[method]!;
    mocked[method].mockImplementation(async (path, arg, options) => (OWN_PATHS.test(path) || !previous ? handler(path, arg, options) : previous(path, arg, options)));
  }
}