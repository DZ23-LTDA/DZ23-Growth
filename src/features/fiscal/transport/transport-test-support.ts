/**
 * F4-M8a — apoio dos testes das telas de transporte: prestações, manifestos, frota e um "servidor" falso por caminho.
 * Todos os números, textos e hashes da prévia são do servidor falso: o que o teste confere é que a tela mostra exatamente o
 * que veio e devolve o `previewHash` certo. Nenhum cálculo de imposto aqui.
 */
import { act } from "@testing-library/react";

import { apiError, ok, type ApiRoutes } from "@/test/parties";

import { accessKeyCheckDigit } from "../../../../backend/shared/src/fiscal-keys";
import { ESTAB_MATRIZ, PESSOA_MARIA, PESSOA_PADARIA, fiscalRoutes, makeDoc, newFake, type FakeFiscal } from "../test-utils";

import type { FiscalDocument } from "../api";
import type { CancellationPreview } from "../detail/api";
import { makeCancellation } from "../detail/detail-test-support";
import type {
  Driver, Manifest, MdfeStatusView, OpenManifestAlert, TransportService, TransportTaxPreview, Vehicle,
} from "./api";

export { ESTAB_MATRIZ, PESSOA_MARIA, PESSOA_PADARIA, makeDoc, newFake };

export const SERVICE_ID = "cccccccc-0000-4000-8000-000000000001";
export const SERVICE_OS_ID = "cccccccc-0000-4000-8000-000000000002";
export const MANIFEST_ID = "eeeeeeee-0000-4000-8000-000000000001";
export const VEHICLE_ID = "ffffffff-0000-4000-8000-000000000001";
export const TRAILER_ID = "ffffffff-0000-4000-8000-000000000002";
export const DRIVER_ID = "99999999-0000-4000-8000-000000000001";
export const DRIVER_2_ID = "99999999-0000-4000-8000-000000000002";
export const CTE_DOC_ID = "aaaaaaaa-1111-4000-8000-000000000001";
export const MDFE_DOC_ID = "aaaaaaaa-1111-4000-8000-000000000002";
export const PREVIEW_HASH = "a".repeat(64);
export const MDFE_PREVIEW_HASH = "b".repeat(64);
export const CLOSE_HASH = "1".repeat(64);
export const DRIVER_HASH = "2".repeat(64);
export const DFE_HASH = "3".repeat(64);

const withCheckDigit = (first43: string): string => `${first43}${accessKeyCheckDigit(first43)}`;
/** Chaves de 44 posições com DV válido: NF-e (55), CT-e (57) e MDF-e (58). */
export const NFE_KEY_1 = withCheckDigit("3526121122233300018155001000000123100000123");
export const NFE_KEY_2 = withCheckDigit("3526121122233300018155001000000124100000124");
export const CTE_KEY = withCheckDigit("5226121122233300018157001000000007100000007");
export const MDFE_KEY = withCheckDigit("5226121122233300018158001000000009100000009");

export function makeService(overrides: Partial<TransportService> = {}): TransportService {
  return {
    id: SERVICE_ID,
    establishmentId: ESTAB_MATRIZ,
    kind: "carga",
    cfop: "6353",
    operationNature: "Prestação de serviço de transporte",
    modal: "rodoviario",
    serviceType: "normal",
    osService: null,
    serviceDescription: null,
    startUf: "GO",
    startCityIbge: "5208707",
    endUf: "SP",
    endCityIbge: "3550308",
    taker: "remetente",
    parties: [{ partyId: PESSOA_MARIA, role: "remetente" }, { partyId: PESSOA_PADARIA, role: "destinatario" }],
    serviceValueCents: 120000,
    receivableCents: 120000,
    components: [{ name: "FRETE PESO", valueCents: 120000 }],
    cargo: { valueCents: 800000, predominantProduct: "ARROZ EM SACOS", quantities: [{ unit: "01", type: "PESO BRUTO", quantityDec: "1500.0000" }] },
    transportedKeys: [NFE_KEY_1, NFE_KEY_2],
    deliveries: [],
    factDate: "2026-12-09",
    status: "pronta",
    ownerId: "usuario-1",
    rowVersion: 1,
    createdAt: "2026-12-09T14:00:00.000Z",
    updatedAt: "2026-12-09T14:00:00.000Z",
    ...overrides,
  };
}

export function makeManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    id: MANIFEST_ID,
    establishmentId: ESTAB_MATRIZ,
    emitterType: "carga_propria",
    carrierType: null,
    laterLoading: false,
    startUf: "GO",
    endUf: "SP",
    route: ["MG"],
    loadingCities: ["5208707"],
    unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [NFE_KEY_1] }],
    vehicleId: VEHICLE_ID,
    trailerIds: [],
    driverIds: [DRIVER_ID],
    contractorPartyIds: [],
    cargo: { valueCents: 800000, quantityDec: "1500.0000", unit: "KG", predominantProduct: "ARROZ EM SACOS", cargoType: "05", ncm: null },
    insurance: [],
    factDate: "2026-12-09",
    status: "pronto",
    ownerId: "usuario-1",
    rowVersion: 1,
    createdAt: "2026-12-09T14:00:00.000Z",
    updatedAt: "2026-12-09T14:00:00.000Z",
    ...overrides,
  };
}

export function makeVehicle(overrides: Partial<Vehicle> = {}): Vehicle {
  return {
    id: VEHICLE_ID,
    establishmentId: ESTAB_MATRIZ,
    kind: "tracao",
    plate: "ABC1D23",
    renavam: null,
    tareKg: 9000,
    capacityKg: null,
    capacityM3: null,
    bodyType: "02",
    wheelType: "03",
    ownership: "proprio",
    ownerPartyId: null,
    ownerRntrc: null,
    ownerType: null,
    uf: "GO",
    active: true,
    rowVersion: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

export function makeDriver(overrides: Partial<Driver> = {}): Driver {
  return {
    id: DRIVER_ID,
    name: "José da Silva",
    cpfMasked: "***.456.789-**",
    active: true,
    rowVersion: 1,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

export function makeCte(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return makeDoc({
    id: CTE_DOC_ID, type: "cte", origin: { kind: "prestacao_transporte", id: SERVICE_ID }, accessKey: CTE_KEY, number: "7", series: "1",
    protocol: "152260000000007", totals: { documentCents: 120000, withheldCents: 0, expectedNetCents: 120000 }, ...overrides,
  });
}

export function makeMdfe(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return makeDoc({
    id: MDFE_DOC_ID, type: "mdfe", origin: { kind: "manifesto", id: MANIFEST_ID }, accessKey: MDFE_KEY, number: "9", series: "1",
    protocol: "152260000000009", totals: { documentCents: 0, withheldCents: 0, expectedNetCents: 0 }, ...overrides,
  });
}

/** Prévia de impostos do CT-e como o servidor devolve: ICMS 12 % GO→SP interestadual com a base do serviço, CBS e IBS. */
export function makeTaxPreview(overrides: Partial<TransportTaxPreview> = {}): TransportTaxPreview {
  const source = { kind: "catalogo", status: "oficial", act: "Lei Complementar nº 87/1996", article: "art. 12", url: null, documentSha256: null, validatedBy: null, label: "Lei Complementar nº 87/1996, art. 12" };
  return {
    previewHash: PREVIEW_HASH,
    establishmentId: ESTAB_MATRIZ,
    model: "cte",
    factDate: "2026-12-09",
    knownAt: "2026-12-10T12:00:00.000Z",
    icms: { group: "ICMS00", cst: "00", ufDue: "GO", scope: "interna", vBC_cents: 120000, pRedBC_ppm: null, pICMS_ppm: 170000, vICMS_cents: 20400, ruleVersionIds: ["icms-go@v1"], basis: [] },
    pisCofins: [],
    ibsCbs: {
      parts: [{
        partId: "prestacao", cst: "000", cclasstrib: "000001", baseCents: 120000,
        lines: [
          { taxKind: "cbs", cst: "000", cclasstrib: "000001", baseCents: 120000, ratePpm: 9000, nominalRatePpm: 9000, rateReductionPpm: 0, amountCents: 1080, ruleId: "cbs", ruleVersion: 1, informative: true, withheld: false, provisional: false, source: { act: "LC 214/2025", article: "art. 343" } },
          { taxKind: "ibs_uf", cst: "000", cclasstrib: "000001", baseCents: 120000, ratePpm: 1000, nominalRatePpm: 1000, rateReductionPpm: 0, amountCents: 120, ruleId: "ibs", ruleVersion: 1, informative: true, withheld: false, provisional: false, source: { act: "LC 214/2025", article: "art. 346" } },
        ],
        notes: [],
      }],
      totals: { baseCents: 120000, cbsCents: 1080, ibsUfCents: 120, ibsMunCents: 0, ibsCents: 120, informativeCents: 1200, chargedCents: 0 },
    },
    totals: { vTPrest_cents: 120000, vTotDFe_cents: 120000, withheldCents: 0, expectedNetCents: 120000, vTotTrib_cents: 21600 },
    rules: [{ id: "icms-go", version: 1, source }],
    warnings: ["Regra da empresa ainda não validada pelo contador."],
    ...overrides,
  };
}

export const INTERSTATE_GAP = {
  code: "TAX_RULE_PENDING_OFFICIAL_SOURCE", itemId: null, taxKind: "icms",
  message: "Alíquota interestadual aguardando ato oficial: a Resolução do Senado 22/1989 ainda não foi carregada (PEND-45). A emissão do CT-e interestadual fica bloqueada.",
};

export interface TransportFake {
  fiscal: FakeFiscal;
  services: TransportService[];
  manifests: Manifest[];
  vehicles: Vehicle[];
  drivers: Driver[];
  /** Situação do MDF-e por nota (`GET /api/fiscal/v2/documents/:id/mdfe`). */
  statuses: Map<string, MdfeStatusView>;
  openAlerts: OpenManifestAlert[];
  taxPreview: TransportTaxPreview;
  /** Avisos da prévia do MDF-e, como o servidor escreveu. */
  manifestWarnings: string[];
  cancellation: CancellationPreview;
  /** Corpo e opções recebidos por rota ("MÉTODO caminho"). */
  calls: Array<{ method: string; path: string; body?: unknown; options?: unknown }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
  /** O que o servidor devolve ao emitir (padrão: nota em processamento, nunca "autorizada" por conta própria). */
  afterIssue: (type: string, originId: string) => FiscalDocument;
}

export function newTransportFake(partial: Partial<TransportFake> = {}): TransportFake {
  const fiscal = partial.fiscal ?? newFake({ documents: [] });
  return {
    fiscal,
    services: partial.services ?? [makeService()],
    manifests: partial.manifests ?? [makeManifest()],
    vehicles: partial.vehicles ?? [makeVehicle(), makeVehicle({ id: TRAILER_ID, kind: "reboque", plate: "XYZ9A88", capacityKg: 20000, wheelType: null })],
    drivers: partial.drivers ?? [makeDriver(), makeDriver({ id: DRIVER_2_ID, name: "Pedro Alves", cpfMasked: "***.111.222-**" })],
    statuses: partial.statuses ?? new Map(),
    openAlerts: partial.openAlerts ?? [],
    taxPreview: partial.taxPreview ?? makeTaxPreview(),
    manifestWarnings: partial.manifestWarnings ?? [],
    cancellation: partial.cancellation ?? makeCancellation({ deadline: "2026-12-11T15:00:00.000Z" }),
    calls: [],
    forced: new Map(),
    afterIssue: partial.afterIssue ?? ((type, originId) => (type === "mdfe"
      ? makeMdfe({ status: "processando", accessKey: null, number: null, protocol: null, authorizedAt: null, origin: { kind: "manifesto", id: originId } })
      : makeCte({ type: type as FiscalDocument["type"], status: "processando", accessKey: null, number: null, protocol: null, authorizedAt: null, origin: { kind: "prestacao_transporte", id: originId } }))),
  };
}

/** Cópia da lista a cada resposta: o cache do React Query nunca compartilha o vetor que o servidor falso muda depois. */
const page = <T>(items: T[]) => ok({ items: [...items], total: items.length });
const lastId = (path: string) => decodeURIComponent(path.split("?")[0]!.split("/").filter(Boolean).at(-1) ?? "");
const idAfter = (path: string, segment: string) => new RegExp(`/${segment}/([^/]+)`, "u").exec(path)?.[1] ?? "";

/** Liga o `api` falso ao transporte; o que não é dele (modelos, notas, clientes, estabelecimentos) vai para o servidor fiscal. */
export function transportRoutes(fake: TransportFake): ApiRoutes {
  const base = fiscalRoutes(fake.fiscal);
  const forced = (method: string, path: string) => fake.forced.get(`${method} ${path}`);
  const record = (method: string, path: string, body?: unknown, options?: unknown) => fake.calls.push({ method, path, body, options });
  return {
    get: (path, arg) => {
      record("GET", path, undefined, arg);
      const override = forced("GET", path);
      if (override) return override();
      if (path === "/api/fiscal/v2/transport-services") return page(fake.services);
      if (/^\/api\/fiscal\/v2\/transport-services\/[^/]+$/u.test(path)) {
        const found = fake.services.find((item) => item.id === lastId(path));
        if (!found) throw apiError(404, "FISCAL_TRANSPORT_SERVICE_NOT_FOUND", "Prestação de transporte não encontrada nesta empresa.");
        return ok({ transportService: found });
      }
      if (path === "/api/fiscal/v2/manifests") return page(fake.manifests);
      if (path === "/api/fiscal/v2/manifests/open-alerts") return page(fake.openAlerts);
      if (/^\/api\/fiscal\/v2\/manifests\/[^/]+$/u.test(path)) {
        const found = fake.manifests.find((item) => item.id === lastId(path));
        if (!found) throw apiError(404, "MDFE_MANIFEST_NOT_FOUND", "Manifesto não encontrado nesta empresa.");
        return ok({ manifest: found });
      }
      if (path === "/api/fiscal/v2/fleet/vehicles") {
        const query = ((arg as { query?: Record<string, unknown> } | undefined)?.query ?? {});
        return page(fake.vehicles.filter((item) => (query.kind ? item.kind === query.kind : true)));
      }
      if (path === "/api/fiscal/v2/fleet/drivers") return page(fake.drivers);
      if (/\/documents\/[^/]+\/mdfe$/u.test(path)) {
        const status = fake.statuses.get(idAfter(path, "documents"));
        if (!status) throw apiError(404, "FISCAL_DOCUMENT_NOT_FOUND", "Nota fiscal não encontrada nesta empresa.");
        return ok(status);
      }
      if (/\/documents\/[^/]+\/cancellation$/u.test(path)) return ok({ preview: fake.cancellation });
      if (/^\/api\/fiscal\/v2\/documents\/[^/]+$/u.test(path)) {
        const found = fake.fiscal.documents.find((item) => item.id === lastId(path));
        if (!found) throw apiError(404, "FISCAL_DOCUMENT_NOT_FOUND", "Nota fiscal não encontrada nesta empresa.");
        return ok({ document: { ...found, timeline: [] } });
      }
      return base.get!(path, arg);
    },
    post: (path, body) => {
      record("POST", path, body);
      const override = forced("POST", path);
      if (override) return override();
      const input = (body ?? {}) as Record<string, unknown>;
      if (path === "/api/fiscal/v2/transport-services") {
        const created = makeService({ id: "cccccccc-0000-4000-8000-0000000000aa", ...(input as Partial<TransportService>), status: "pronta" });
        fake.services.push(created);
        return ok({ transportService: created });
      }
      if (/\/transport-services\/[^/]+\/tax-preview$/u.test(path)) return ok({ preview: fake.taxPreview });
      if (path === "/api/fiscal/v2/manifests") {
        const created = makeManifest({ id: "eeeeeeee-0000-4000-8000-0000000000aa", ...(input as Partial<Manifest>), status: "pronto" });
        fake.manifests.push(created);
        return ok({ manifest: created });
      }
      if (/\/manifests\/[^/]+\/preview$/u.test(path)) {
        const manifest = fake.manifests.find((item) => item.id === idAfter(path, "manifests"));
        return ok({
          type: "mdfe", origin: { kind: "manifesto", id: manifest?.id ?? "" }, establishmentId: manifest?.establishmentId ?? ESTAB_MATRIZ, previewHash: MDFE_PREVIEW_HASH, warnings: fake.manifestWarnings, ...(fake.manifestWarnings.length > 0 ? { blocked: true } : {}),
          summary: {
            manifestId: manifest?.id, rowVersion: 1, emitterType: manifest?.emitterType, laterLoading: false, startUf: "GO", endUf: "SP", route: ["MG"],
            loadingCities: [{ cityIbge: "5208707", name: "Goiânia" }], unloading: [{ cityIbge: "3550308", name: "São Paulo", ctes: 0, nfes: 1 }],
            vehicle: { plate: "ABC1D23", ownership: "proprio" }, trailers: [], drivers: [{ id: DRIVER_ID, name: "José da Silva", cpfMasked: "***.456.789-**" }],
            cargo: manifest?.cargo, taxes: "sem tributo (MDF-e)",
          },
        });
      }
      if (path === "/api/fiscal/v2/documents") {
        const origin = input.origin as { kind: string; id: string };
        const document = fake.afterIssue(String(input.type), origin.id);
        fake.fiscal.documents.push(document);
        return ok({ document });
      }
      if (/\/mdfe\/close\/preview$/u.test(path)) return ok({ previewHash: CLOSE_HASH, closure: { state: "aberto", protocol: null, closedAt: null }, source: "MOC MDF-e 3.00b, evento 110112", data: input });
      if (/\/mdfe\/close$/u.test(path)) {
        if (input.previewHash !== CLOSE_HASH) throw apiError(409, "MDFE_EVENT_PREVIEW_STALE", "O MDF-e mudou depois da prévia. Abra a prévia de novo, confira os dados e confirme.");
        const document = fake.fiscal.documents.find((item) => item.id === idAfter(path, "documents")) ?? makeMdfe();
        return ok({
          document, closure: { state: "encerrado", protocol: "152260000000111", closedAt: "2026-12-10T16:00:00.000Z" },
          event: { id: "ev-1" }, outcome: { status: "registrado", protocol: "152260000000111", sequence: 1, rejection: null }, replayed: false,
        });
      }
      if (/\/mdfe\/drivers\/preview$/u.test(path)) {
        const driver = fake.drivers.find((item) => item.id === input.driverId);
        return ok({ previewHash: DRIVER_HASH, driver: { id: driver?.id, name: driver?.name, cpfMasked: driver?.cpfMasked }, source: "MOC MDF-e 3.00b, evento 110114" });
      }
      if (/\/mdfe\/drivers$/u.test(path)) {
        if (input.previewHash !== DRIVER_HASH) throw apiError(409, "MDFE_EVENT_PREVIEW_STALE", "O MDF-e mudou depois da prévia. Abra a prévia de novo, confira os dados e confirme.");
        const document = fake.fiscal.documents.find((item) => item.id === idAfter(path, "documents")) ?? makeMdfe();
        return ok({ document, closure: { state: "aberto", protocol: null, closedAt: null }, event: { id: "ev-2" }, outcome: { status: "registrado", protocol: "152260000000222", sequence: 2, rejection: null }, replayed: false });
      }
      if (/\/mdfe\/documents\/preview$/u.test(path)) return ok({ previewHash: DFE_HASH, data: input, source: "MOC MDF-e 3.00b, evento 110115" });
      if (/\/mdfe\/documents$/u.test(path)) {
        const document = fake.fiscal.documents.find((item) => item.id === idAfter(path, "documents")) ?? makeMdfe();
        return ok({ document, closure: { state: "aberto", protocol: null, closedAt: null }, event: { id: "ev-3" }, outcome: { status: "registrado", protocol: "152260000000333", sequence: 3, rejection: null }, replayed: false });
      }
      if (/\/delivery-proof$/u.test(path)) {
        const document = fake.fiscal.documents.find((item) => item.id === idAfter(path, "documents")) ?? makeCte();
        return ok({ document, event: { id: "ev-4" }, outcome: { status: "registrado", protocol: "152260000000444", sequence: 1, rejection: null }, replayed: false });
      }
      if (path === "/api/fiscal/v2/fleet/vehicles") {
        const created = makeVehicle({ id: "ffffffff-0000-4000-8000-0000000000aa", ...(input as Partial<Vehicle>) });
        fake.vehicles.push(created);
        return ok({ vehicle: created });
      }
      if (path === "/api/fiscal/v2/fleet/drivers") {
        const created = makeDriver({ id: "99999999-0000-4000-8000-0000000000aa", name: String(input.name), cpfMasked: `***.${String(input.cpf).replace(/\D/gu, "").slice(3, 6)}.${String(input.cpf).replace(/\D/gu, "").slice(6, 9)}-**` });
        fake.drivers.push(created);
        return ok({ driver: created });
      }
      return base.post!(path, body);
    },
    patch: (path, body) => {
      record("PATCH", path, body);
      const override = forced("PATCH", path);
      if (override) return override();
      const input = (body ?? {}) as Record<string, unknown>;
      const id = lastId(path);
      if (/\/transport-services\//u.test(path)) {
        const index = fake.services.findIndex((item) => item.id === id);
        fake.services[index] = { ...fake.services[index]!, ...(input as Partial<TransportService>), rowVersion: fake.services[index]!.rowVersion + 1 };
        return ok({ transportService: fake.services[index] });
      }
      if (/\/manifests\//u.test(path)) {
        const index = fake.manifests.findIndex((item) => item.id === id);
        fake.manifests[index] = { ...fake.manifests[index]!, ...(input as Partial<Manifest>), rowVersion: fake.manifests[index]!.rowVersion + 1 };
        return ok({ manifest: fake.manifests[index] });
      }
      if (/\/fleet\/vehicles\//u.test(path)) {
        const index = fake.vehicles.findIndex((item) => item.id === id);
        fake.vehicles[index] = { ...fake.vehicles[index]!, ...(input as Partial<Vehicle>), rowVersion: fake.vehicles[index]!.rowVersion + 1 };
        return ok({ vehicle: fake.vehicles[index] });
      }
      if (/\/fleet\/drivers\//u.test(path)) {
        const index = fake.drivers.findIndex((item) => item.id === id);
        fake.drivers[index] = { ...fake.drivers[index]!, ...(input as Partial<Driver>), rowVersion: fake.drivers[index]!.rowVersion + 1 };
        return ok({ driver: fake.drivers[index] });
      }
      throw new Error(`PATCH inesperado ${path}`);
    },
  };
}

/** Deixa terminarem as consultas em andamento (e os avisos do React Query) antes de o teste acabar: o gate "sem avisos" não admite `act`. */
export const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

export const callsTo = (fake: TransportFake, method: string, pattern: RegExp) => fake.calls.filter((call) => call.method === method && pattern.test(call.path));
