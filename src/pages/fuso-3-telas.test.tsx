import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskFormDialog } from "@/components/forms/TaskFormDialog";
import { ReceiptDialog } from "@/components/pos/ReceiptDialog";
import { CompanyZoneContext } from "@/contexts/company-zone";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { DceForm } from "@/features/fiscal/dce/DceForm";
import { useEstablishmentZone } from "@/features/fiscal/establishment-zone";
import { ESTAB_FILIAL, ESTAB_MATRIZ, newFake } from "@/features/fiscal/test-utils";
import { CloseManifestDialog } from "@/features/fiscal/transport/CloseManifestDialog";
import { ManifestForm } from "@/features/fiscal/transport/ManifestForm";
import { TransportServiceForm } from "@/features/fiscal/transport/TransportServiceForm";
import { makeManifest, makeMdfe, newTransportFake, transportRoutes } from "@/features/fiscal/transport/transport-test-support";
import { makeReceipt } from "@/features/pos/test-utils";
import { purchaseErrorInfo } from "@/features/purchases/api";
import { EnteredNotesBeforeWarning } from "@/features/purchases/BlindCountParts";
import { EnteredNotePanel } from "@/features/purchases/EnteredNotePanel";
import { OpenNotePayablePanel } from "@/features/purchases/OpenNotePayablePanel";
import { dateTimeBr, localToIso } from "@/features/service-orders/format";
import { api } from "@/lib/api";
import { isWithinBusinessHours } from "@/lib/inboxSla";
import { formatInstant } from "@/lib/instante";
import type { BusinessHours } from "@/stores/serviceSettingsStore";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { Task } from "@/types/sofia";

/*
 * FUSO-3 (P-F6-02, 03 e 04): a hora mostrada é a da empresa; a do documento fiscal, a do estabelecimento; a do encerramento do MDF-e, a
 * de Brasília (leiaute). Computador em outro fuso não muda nada. Dados SINTETICO.
 */
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});
const tarefa = vi.hoisted(() => ({ update: vi.fn(), create: vi.fn() }));
vi.mock("@/services/hooks", async (original) => ({
  ...(await original<typeof import("@/services/hooks")>()),
  useCreateTask: () => ({ mutate: tarefa.create, isPending: false }), useUpdateTask: () => ({ mutate: tarefa.update, isPending: false }),
}));

const mockedApi = apiMock(api);
const FUSOS = [
  { zone: "America/Noronha", antes: "2026-12-10T01:30:00Z", depois: "2026-12-10T02:30:00Z" },
  { zone: "America/Sao_Paulo", antes: "2026-12-10T02:30:00Z", depois: "2026-12-10T03:30:00Z" },
  { zone: "America/Manaus", antes: "2026-12-10T03:30:00Z", depois: "2026-12-10T04:30:00Z" },
  { zone: "America/Rio_Branco", antes: "2026-12-10T04:30:00Z", depois: "2026-12-10T05:30:00Z" },
] as const;
const originalTz = process.env.TZ;
const COMPANY = "empresa-a";
const TENANT = {
  company: { id: COMPANY, name: "Empresa SINTETICO", slug: "a", plan: "starter", branding: { brandName: "SINTETICO", accent: "#000000" }, createdAt: null },
  workspace: { id: "ws", companyId: COMPANY, name: "ws", slug: "ws" }, membership: { id: "m", userId: "u1", companyId: COMPANY, workspaceId: "ws", role: "owner" },
} as TenantContextValue["tenant"];

function show(ui: ReactElement, zone: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(financeSettingsKeys.timezone(COMPANY), { businessTimezone: zone });
  return render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={{ tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined }}>
        <CompanyZoneContext.Provider value={zone}><MemoryRouter>{ui}</MemoryRouter></CompanyZoneContext.Provider>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  process.env.TZ = "Pacific/Auckland";
  setViewport(1280);
});
afterEach(() => {
  vi.useRealTimers();
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// FIX-F6-FINAL: o fuso vem com o comprovante do servidor; a tela não usa o do aparelho nem o de Brasília.
const comprovante = (soldAt: string, timeZone: string) => mockedApi.get.mockResolvedValue({ success: true, data: { receipt: makeReceipt({ soldAt, timeZone }) } });

describe("comprovante do caixa", () => {
  for (const { zone, antes, depois } of FUSOS) {
    it(`${zone}: a hora impressa é a da empresa nos dois lados da virada`, async () => {
      const props = { source: { kind: "venda" as const, saleId: "venda-SINTETICO" }, onClose: vi.fn() };
      comprovante(antes, zone);
      const first = show(<ReceiptDialog {...props} />, zone);
      expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("09/12/2026 23:30");
      first.unmount();
      comprovante(depois, zone);
      show(<ReceiptDialog {...props} />, zone);
      expect(await screen.findByRole("article", { name: "Comprovante da venda" })).toHaveTextContent("10/12/2026 00:30");
    });
  }
});

describe("ordem de serviço", () => {
  for (const { zone, antes } of FUSOS) {
    it(`${zone}: o evento das 23h30 aparece às 23h30, e a hora digitada é a da empresa`, () => {
      expect(dateTimeBr(antes, zone)).toBe("09/12/2026 23:30");
      expect(localToIso("2026-12-09T23:30", zone)).toBe(new Date(antes).toISOString());
    });
  }
});

describe("prazo da tarefa", () => {
  for (const { zone, antes } of FUSOS) {
    it(`${zone}: abrir e salvar sem mexer mantém o mesmo instante`, () => {
      const dueAt = new Date(antes).toISOString();
      show(<TaskFormDialog open onOpenChange={vi.fn()} task={{ id: "t-1", title: "Ligar SINTETICO", owner: "Ana", priority: "Média", status: "Pendente", dueAt } as Task} />, zone);
      const field = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
      expect.soft(field).toHaveValue("2026-12-09T23:30");
      fireEvent.submit(field.closest("form")!);
      expect(tarefa.update.mock.calls[0]![0]).toMatchObject({ id: "t-1", patch: { dueAt } });
    });
  }
});

describe("horário de atendimento da caixa de entrada", () => {
  const dia = (enabled: boolean) => ({ enabled, from: "09:00", to: "18:00" });
  const hours = { 0: dia(false), 1: dia(true), 2: dia(true), 3: dia(true), 4: dia(true), 5: dia(true), 6: dia(false) } as BusinessHours;
  it("vale no fuso da fila: 21:30Z de sexta é 18:30 em São Paulo (fechado) e 17:30 em Manaus (aberto)", () => {
    const at = new Date("2026-12-11T21:30:00Z");
    expect(["America/Noronha", "America/Sao_Paulo", "America/Manaus", "America/Rio_Branco"].map((zone) => isWithinBusinessHours(hours, zone, at))).toEqual([false, false, true, true]);
  });
  it("o dia da semana também é o da fila: 03:30Z de sábado ainda é sexta em Manaus", () => {
    const noite = { ...hours, 5: { enabled: true, from: "20:00", to: "23:59" } } as BusinessHours;
    const at = new Date("2026-12-12T03:30:00Z");
    expect([isWithinBusinessHours(noite, "America/Manaus", at), isWithinBusinessHours(noite, "America/Sao_Paulo", at)]).toEqual([true, false]);
  });
});

/* ---------------------------------------------------------------------------------------------- fiscal */

async function assentar() {
  for (let round = 0; round < 6; round += 1) await act(async () => { await vi.advanceTimersByTimeAsync(20); });
}

function estabelecimentos() {
  const fiscal = newFake({
    establishments: [
      { id: ESTAB_MATRIZ, name: "Matriz SP", isHeadOffice: true, active: true, missingFiscalData: [], timeZone: "America/Sao_Paulo" },
      { id: ESTAB_FILIAL, name: "Filial AC", isHeadOffice: false, active: true, missingFiscalData: [], timeZone: "America/Rio_Branco" },
    ],
  });
  routeApi(mockedApi, transportRoutes(newTransportFake({ fiscal })));
}

describe("transporte e DC-e: a data do fato segue o estabelecimento escolhido", () => {
  beforeEach(() => {
    // 04:30Z: 10/12 em São Paulo e ainda 09/12 em Rio Branco.
    vi.useFakeTimers({ now: new Date("2026-12-10T04:30:00Z"), toFake: ["Date", "setTimeout", "clearTimeout"] });
    estabelecimentos();
  });
  const formularios: Array<[string, ReactElement]> = [
    ["prestação de transporte", <TransportServiceForm key="t" open onOpenChange={vi.fn()} defaultKind="carga" />],
    ["manifesto", <ManifestForm key="m" open onOpenChange={vi.fn()} />],
    ["declaração de conteúdo", <DceForm key="d" open declaration={null} onOpenChange={vi.fn()} onSaved={vi.fn()} />],
  ];
  for (const [nome, ui] of formularios) {
    it(`${nome}: filial do Acre sugere 09/12, matriz de São Paulo sugere 10/12; data escolhida não muda`, async () => {
      show(ui, "America/Sao_Paulo");
      await assentar();
      const estabelecimento = screen.getByLabelText("Estabelecimento");
      fireEvent.change(estabelecimento, { target: { value: ESTAB_FILIAL } });
      await assentar();
      expect(screen.getByLabelText("Data do fato")).toHaveValue("2026-12-09");
      fireEvent.change(estabelecimento, { target: { value: ESTAB_MATRIZ } });
      await assentar();
      expect(screen.getByLabelText("Data do fato")).toHaveValue("2026-12-10");
      fireEvent.change(screen.getByLabelText("Data do fato"), { target: { value: "2026-12-01" } });
      fireEvent.change(estabelecimento, { target: { value: ESTAB_FILIAL } });
      await assentar();
      expect(screen.getByLabelText("Data do fato")).toHaveValue("2026-12-01");
    });
  }

  it("encerramento do MDF-e: o leiaute usa a data de Brasília, também para empresa em Noronha", async () => {
    vi.setSystemTime(new Date("2026-12-10T02:30:00Z"));
    show(<CloseManifestDialog open onOpenChange={vi.fn()} document={makeMdfe()} manifest={makeManifest()} />, "America/Noronha");
    await assentar();
    expect(screen.getByLabelText("Data do encerramento")).toHaveValue("2026-12-09");
  });

  it("documento fiscal: a hora é a do estabelecimento da nota, que vem com ela do servidor; nota sem fuso cai no da empresa", async () => {
    const Hora = ({ note }: { note: { timeZone?: string | null } }) => <p>{formatInstant("2026-12-10T04:30:00Z", useEstablishmentZone(note))}</p>;
    show(<><Hora note={{ timeZone: "America/Rio_Branco" }} /><Hora note={{}} /></>, "America/Manaus");
    await assentar();
    expect(screen.getByText("09/12/2026 23:30")).toBeInTheDocument();
    expect(screen.getByText("10/12/2026 00:30")).toBeInTheDocument();
    // FIX-F6-FINAL (ponto 4): quem não vê as configurações fiscais lê a mesma hora, sem pedir a lista de estabelecimentos.
    expect(mockedApi.get.mock.calls.filter(([url]) => String(url).includes("establishments"))).toEqual([]);
  });

  it("avisos das Compras: o dia é o do estabelecimento da nota, que vem escrito na emissão; sem isso vale o da empresa", () => {
    const note = { id: "n1", accessKey: "3".repeat(44), enteredBy: "entrada_xml" as const, receiptId: "r1", purchaseOrderId: null };
    show(<EnteredNotesBeforeWarning notes={[{ ...note, issuedAt: "2026-12-09T23:30:00.000-05:00" }, { ...note, id: "n2", issuedAt: "2026-12-10T04:30:00.000Z" }]} />, "America/Sao_Paulo");
    expect(screen.getAllByRole("listitem").map((item) => /emitida em (\S+)/u.exec(item.textContent ?? "")?.[1])).toEqual(["09/12/2026", "10/12/2026"]);
    const info = { ...purchaseErrorInfo(new Error("x")), openNotes: [{ id: "n1", accessKey: note.accessKey, issuedAt: "2026-12-09T23:30:00.000-05:00", payableDocumentId: "p1" }], enteredNotes: [{ id: "n1", accessKey: note.accessKey, issuedAt: "2026-12-09T23:30:00.000-05:00", receiptId: null, purchaseOrderId: null }] };
    show(<><OpenNotePayablePanel receiptId="r1" previewHash="h" acceptedDivergenceIds={[]} info={info} onLinked={vi.fn()} onDismissed={vi.fn()} /><EnteredNotePanel receiptId="r1" info={info} onCancelled={vi.fn()} onDismissed={vi.fn()} /></>, "America/Sao_Paulo");
    for (const name of ["Notas deste fornecedor com conta a pagar", "Notas deste fornecedor que já entraram por XML"]) expect(screen.getByRole("list", { name })).toHaveTextContent("emitida em 09/12/2026");
  });
});