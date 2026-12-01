import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { KanbanBoard } from "./KanbanBoard";
import type { PipelineColumn } from "@/types/domain";

const mutate = vi.fn();

const columns: PipelineColumn[] = [
  {
    id: "new",
    title: "Novos",
    accent: "border-blue-500",
    deals: [
      {
        id: "deal-1",
        company: "Aurora Ltda",
        contact: "Ana Souza",
        phone: "+55 11 99999-0000",
        value: 12500,
        source: "Site",
        probability: 40,
        owner: "Equipe DZ23",
        priority: "Alta",
        lastInteraction: "2026-07-15",
        hasWhatsapp: true,
        notes: "Contato qualificado.",
        checklist: [],
        events: [],
      },
    ],
  },
];

vi.mock("@/services/hooks/usePipeline", () => ({
  useDeals: () => ({ data: columns, isLoading: false }),
  useMoveDeal: () => ({ mutate }),
  useUpdateDeal: () => ({ mutate }),
  useDeleteDeal: () => ({ mutate }),
  useMarkDealWon: () => ({ mutate }),
  useMarkDealLost: () => ({ mutate }),
}));

vi.mock("@/services/hooks", () => ({
  useTasks: () => ({ data: [] }),
  useCalendar: () => ({ data: [] }),
}));

vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({ data: [] }),
}));

vi.mock("@/services/hooks/useProducts", () => ({
  useProducts: () => ({ data: [] }),
}));

vi.mock("@/components/forms/OpportunityFormDialog", () => ({
  OpportunityFormDialog: () => null,
}));

vi.mock("@/components/forms/TaskFormDialog", () => ({
  TaskFormDialog: () => null,
}));

describe("KanbanBoard route actions", () => {
  it("uses the available page width without a horizontal board scrollbar", () => {
    render(<KanbanBoard />);

    const column = screen.getByRole("heading", { name: "Novos" }).closest("section");
    const board = column?.parentElement;

    expect(column).toHaveClass("min-w-0");
    expect(column).not.toHaveClass("w-72", "shrink-0");
    expect(board).toHaveClass("grid", "xl:grid-cols-5");
    expect(board).not.toHaveClass("overflow-x-auto");
  });

  it("blocks WhatsApp conversation opening until a real channel contract exists", async () => {
    const user = userEvent.setup();

    render(<KanbanBoard />);

    await user.click(screen.getByRole("button", { name: /Ana Souza/ }));
    await user.click(screen.getByRole("tab", { name: "Tarefas" }));

    const action = screen.getByRole("button", { name: "Abrir conversa WhatsApp" });

    expect(action).toBeDisabled();
    expect(action).toHaveAttribute(
      "title",
      "Abertura de conversa exige contrato real do canal WhatsApp/Inbox.",
    );
    expect(screen.queryByRole("link", { name: "Abrir conversa WhatsApp" })).not.toBeInTheDocument();
  });

  it("abre o painel da oportunidade pedida pela tela (?registro= da paleta, F1-G2)", () => {
    render(<KanbanBoard focusDeal={columns[0].deals[0]} />);
    expect(screen.getByRole("dialog", { name: "Ana Souza" })).toBeInTheDocument();
  });
});
