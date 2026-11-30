/**
 * CRM/Pipeline service.
 *
 * The REST backend persists opportunities as flat records. The Kanban UI still
 * works with columns, so this service is the single adapter that groups records
 * by stage and writes stage metadata back on every move/create.
 */
import { DataProvider } from "@/services/providers";
import type { PipelineDeal, PipelineColumn, DealEvent, DealEventType } from "@/types/domain";

const DEFAULT_COLUMNS: Array<Omit<PipelineColumn, "deals">> = [
  { id: "new", title: "Novo lead", accent: "border-sky-400" },
  { id: "qualified", title: "Qualificado", accent: "border-violet-400" },
  { id: "proposal", title: "Proposta", accent: "border-amber-400" },
  { id: "won", title: "Fechado ganho", accent: "border-emerald-400" },
  { id: "lost", title: "Perdido", accent: "border-rose-400" },
];

type DealRecord = PipelineDeal & {
  columnId?: string;
  columnTitle?: string;
  stage?: string;
  status?: string;
};

const crm = DataProvider.crm as typeof DataProvider.crm;

const uid = () => Math.random().toString(36).slice(2, 10);

function makeEvent(type: DealEventType, message: string): DealEvent {
  return { id: uid(), type, message, at: new Date().toISOString() };
}

function appendEvent<T extends Partial<PipelineDeal>>(deal: T, ev: DealEvent): T {
  return { ...deal, events: [ev, ...((deal.events as DealEvent[] | undefined) ?? [])].slice(0, 50) };
}

function columnFor(idOrTitle: string | undefined): Omit<PipelineColumn, "deals"> {
  const raw = (idOrTitle ?? "").toLowerCase();
  return (
    DEFAULT_COLUMNS.find((c) => c.id === idOrTitle || c.title.toLowerCase() === raw) ??
    DEFAULT_COLUMNS.find((c) => raw.includes("ganho") || raw.includes("won") ? c.id === "won" : false) ??
    DEFAULT_COLUMNS.find((c) => raw.includes("perdid") || raw.includes("lost") ? c.id === "lost" : false) ??
    DEFAULT_COLUMNS[0]
  );
}

function normalizeDeal(record: DealRecord): DealRecord {
  const column = columnFor(record.columnId ?? record.columnTitle ?? record.stage ?? record.status);
  return {
    ...record,
    columnId: record.columnId ?? column.id,
    columnTitle: record.columnTitle ?? record.stage ?? column.title,
    stage: record.stage ?? record.columnTitle ?? column.title,
  };
}

async function listFlat(): Promise<DealRecord[]> {
  const rows = (await crm.list()) as DealRecord[];
  return rows.map(normalizeDeal);
}

export function groupDealsIntoColumns(rows: DealRecord[]): PipelineColumn[] {
  const columns = DEFAULT_COLUMNS.map((c) => ({ ...c, deals: [] as PipelineDeal[] }));
  const byId = new Map(columns.map((c) => [c.id, c]));
  for (const row of rows) {
    const column = columnFor(row.columnId ?? row.columnTitle ?? row.stage ?? row.status);
    const target = byId.get(column.id) ?? columns[0];
    target.deals.push(row as PipelineDeal);
  }
  return columns;
}

export const pipelineService = {
  async list(): Promise<PipelineColumn[]> {
    return groupDealsIntoColumns(await listFlat());
  },
  async listDeals(): Promise<PipelineDeal[]> {
    return (await listFlat()) as PipelineDeal[];
  },
  async getById(id: string): Promise<PipelineDeal | undefined> {
    return (await listFlat()).find((d) => d.id === id) as PipelineDeal | undefined;
  },
  async create(columnId: string, data: Omit<PipelineDeal, "id">) {
    const column = columnFor(columnId);
    return crm.create(
      appendEvent(
        {
          ...data,
          columnId: column.id,
          columnTitle: column.title,
          stage: column.title,
        } as Partial<DealRecord>,
        makeEvent("created", "Oportunidade criada"),
      ),
    ) as Promise<PipelineDeal>;
  },
  async update(id: string, patch: Partial<PipelineDeal>) {
    return crm.update(id, appendEvent(patch, makeEvent("updated", Object.keys(patch).filter((k) => k !== "events").join(", ") || "Atualizado"))) as Promise<PipelineDeal | undefined>;
  },
  async delete(id: string) {
    await crm.delete(id);
  },
  async moveDeal(id: string, toColumnId: string) {
    const deal = (await pipelineService.getById(id)) as DealRecord | undefined;
    if (!deal) return null;
    const from = columnFor(deal.columnId ?? deal.columnTitle ?? deal.stage ?? deal.status);
    const to = columnFor(toColumnId);
    if (from.id === to.id) return null;
    const type: DealEventType = /ganho|won/i.test(to.title) ? "won" : /perdido|lost/i.test(to.title) ? "lost" : "moved";
    const updated = await crm.update(
      id,
      appendEvent(
        {
          columnId: to.id,
          columnTitle: to.title,
          stage: to.title,
          status: to.title,
          lastInteraction: new Date().toISOString(),
        } as Partial<DealRecord>,
        makeEvent(type, `${from.title} -> ${to.title}`),
      ),
    );
    return { deal: (updated ?? { ...deal, columnId: to.id, columnTitle: to.title, stage: to.title }) as PipelineDeal, toTitle: to.title };
  },
  async markWon(id: string) {
    await pipelineService.moveDeal(id, "won");
  },
  async markLost(id: string) {
    await pipelineService.moveDeal(id, "lost");
  },
  async linkContact(dealId: string, contactId: string) {
    await pipelineService.update(dealId, { clientId: contactId });
  },
  async linkProduct(dealId: string, productId: string) {
    const deal = await pipelineService.getById(dealId);
    const ids = new Set(deal?.productIds ?? []);
    ids.add(productId);
    await pipelineService.update(dealId, { productIds: Array.from(ids) });
  },
  async linkTask(_dealId: string, _taskId: string) {
    // Task linking is owned by the task service; callers should update tasks via task hooks.
  },
};
