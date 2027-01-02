import type { BusinessBranch } from "../../backend/shared/src/business-branch";
import { FISCAL_DOCUMENT_MODELS, FISCAL_MODEL_INFO, hasEngine, modelsForBranch } from "../../backend/shared/src/fiscal-document-models";
import type { FiscalDocument, FiscalModelsInfo } from "../../src/features/fiscal/api";

/**
 * F4-J1: nota fiscal fictícia da API simulada dos e2e (a lista, o detalhe e as Configurações fiscais). Tudo aqui é
 * dado de teste: nenhum valor é calculado e nada vai a um emissor de verdade. O que o servidor guarda de imposto
 * (ICMS da nota abaixo) vem pronto; a tela só mostra.
 */
import { FISCAL_SEED_DOCUMENT_ID, FISCAL_SEED_ESTABLISHMENT_ID } from "./fiscal-seed";

const FISCAL_SEED_PARTY_ID = "dddddddd-0000-4000-8000-000000000002";
const ACCESS_KEY = "35261211222333000181550010000001231000001230";

const SEED_DOCUMENT: FiscalDocument = {
  id: FISCAL_SEED_DOCUMENT_ID,
  establishmentId: FISCAL_SEED_ESTABLISHMENT_ID,
  providerId: "open_notas_br",
  environment: "producao",
  type: "nfe",
  origin: { kind: "venda", id: "venda-seed-f4" },
  attempt: 1,
  reference: "REF000001",
  status: "autorizada",
  accessKey: ACCESS_KEY,
  number: "123",
  series: "1",
  protocol: "135260000000123",
  authorizedAt: "2026-12-09T15:00:00.000Z",
  factDate: "2026-12-09",
  totals: { documentCents: 15000, withheldCents: 0, expectedNetCents: 15000 },
  recipientPartyId: FISCAL_SEED_PARTY_ID,
  rejection: null,
  legallyValid: true,
  createdAt: "2026-12-09T14:59:00.000Z",
  updatedAt: "2026-12-09T15:00:00.000Z",
};

function models(branch: BusinessBranch): FiscalModelsInfo {
  const { primary, more } = modelsForBranch(branch, null);
  return {
    branch,
    subtype: null,
    primary,
    more,
    items: FISCAL_DOCUMENT_MODELS.map((model) => ({
      model,
      label: FISCAL_MODEL_INFO[model].label,
      engine: hasEngine(model) ? "open_notas_br" : "sem_motor",
      availability: hasEngine(model) ? "disponivel" : "ainda_nao_disponivel",
      placement: primary.includes(model as never) ? "principal" : more.includes(model as never) ? "mais" : hasEngine(model) ? "outros" : null,
      issuer: hasEngine(model) ? { id: "open_notas_br", label: "Emissor fiscal (open_notas_br)", simulated: true } : null,
      actions: hasEngine(model)
        ? { cancel: true, correctionLetter: model === "nfe", voidNumbers: model === "nfe", pdf: true, eventXml: true, deliveryProof: false, cancelDeliveryProof: false, close: false, includeDriver: false, includeDfe: false }
        : null,
    })),
    provider: { id: "open_notas_br", mode: "simulador", simulated: true },
    notice: null,
  } as unknown as FiscalModelsInfo;
}

/** Resposta (o conteúdo de `data`) para um caminho fiscal da API simulada; `undefined` = não é um caminho com dado próprio. */
export function fiscalFixtureFor(pathname: string, branch: BusinessBranch): unknown {
  const detail = {
    ...SEED_DOCUMENT,
    purpose: "normal", replacesReference: null, replacesDocumentId: null, providerStatus: "autorizado", verificationCode: null, processedAt: null,
    authorityStatusCode: "100", calculationId: null, referencedDocumentId: null, cancelledAt: null,
    recheck: { pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null }, timeline: [],
  };
  if (pathname === "/api/fiscal/v2/documents") {
    return {
      items: [SEED_DOCUMENT], total: 1,
      counters: {
        pendentes: 0, autorizadas: 1, canceladas: 0, rejeitadas: 0,
        amountsCents: { pendentes: 0, autorizadas: 15000, canceladas: 0, rejeitadas: 0, total: 15000 },
        reformTaxesCents: { ibsCents: 0, cbsCents: 0 },
      },
    };
  }
  if (pathname === `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}`) return { document: detail };
  if (pathname === `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}/files`) return { files: [] };
  if (pathname === `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}/deliveries`) return { deliveries: [] };
  if (pathname === `/api/fiscal/v2/documents/${FISCAL_SEED_DOCUMENT_ID}/settlement-links`) return { fiscalDocumentId: FISCAL_SEED_DOCUMENT_ID, links: [] };
  if (pathname === "/api/fiscal/v2/models") return models(branch);
  if (pathname === "/api/establishments") {
    // Linha completa, como o servidor devolve (a lista fiscal usa uma parte; as Configurações fiscais, todas).
    return {
      items: [{
        id: FISCAL_SEED_ESTABLISHMENT_ID, name: "Matriz", isHeadOffice: true, active: true, cnpj: "11222333000181",
        stateRegistration: "110042490114", stateRegistrationUf: "SP", municipalRegistration: "123456", cityIbge: "3550308", uf: "SP",
        address: { street: "Rua das Flores", number: "100", district: "Centro", postalCode: "01001000", complement: null },
        timeZone: "America/Sao_Paulo", missingFiscalData: [],
      }],
    };
  }
  if (pathname === "/api/fiscal/v2/received") return { items: [], total: 0, counters: { toManifest: 0, dueIn7Days: 0 } };
  if (pathname === "/api/fiscal/v2/received/alerts") return { count: 0, alerts: [] };
  if (pathname === "/api/fiscal/v2/auto-issue/pendings") return { items: [], restricted: false, count: 0 };
  if (pathname === "/api/fiscal/v2/alerts/sales-without-document") return { count: 0, items: [] };
  if (pathname === "/api/fiscal/v2/alerts/year-end-pending") {
    const none = { count: 0, cents: 0 };
    return {
      from: "2026-01-01", startsOn: "2027-01-01", deadline: "2026-12-31", showFrom: "2026-12-01", today: "2026-12-20", phase: "antes_da_virada", issuesNotes: true, notify: false, pending: none,
      summary: { sem_nota: none, rejeitada: none, nota_de_teste: none, em_processamento: none, sem_configuracao: none }, situation: "pendentes", total: 0, limit: 1, offset: 0, items: [],
    };
  }
  if (pathname === "/api/fiscal/v2/alerts/authority-divergences") return { count: 0, items: [] };
  if (pathname === "/api/fiscal/v2/fleet/vehicles") return { items: [], total: 0 };
  return undefined;
}
