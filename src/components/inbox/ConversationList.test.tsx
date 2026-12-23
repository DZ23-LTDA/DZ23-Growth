import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { ConversationList } from "./ConversationList";
import type { InboxThread } from "@/stores/inboxStore";
import { useServiceSettingsStore } from "@/stores/serviceSettingsStore";

function thread(id: string, updatedAt: string, priority: InboxThread["priority"] = "Média"): InboxThread {
  return {
    id,
    customer: id,
    channel: "WhatsApp",
    priority,
    status: "Em atendimento",
    assignee: null,
    tags: [],
    unread: false,
    slaDueAt: "2099-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt,
    messages: [{ id: `${id}-message`, author: "customer", body: id, at: updatedAt }],
    notes: [],
  };
}

function expectBefore(first: string, second: string) {
  const firstButton = screen.getByText(first, { selector: "p.font-semibold" }).closest("button");
  const secondButton = screen.getByText(second, { selector: "p.font-semibold" }).closest("button");
  expect(firstButton).not.toBeNull();
  expect(secondButton).not.toBeNull();
  expect(firstButton!.compareDocumentPosition(secondButton!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("ConversationList ordering", () => {
  beforeEach(() => {
    useServiceSettingsStore.setState({
      queueOrder: "recent",
      density: "cozy",
      showPreview: true,
      showSlaBadges: true,
    });
  });

  it("opens the inbox with the latest customer activity first", () => {
    render(
      <ConversationList
        threads={[
          thread("Conversa antiga", "2026-08-10T12:00:00.000Z"),
          thread("Conversa recente", "2026-08-11T12:00:00.000Z"),
        ]}
        activeId={null}
        onSelect={() => undefined}
      />,
    );

    expectBefore("Conversa recente", "Conversa antiga");
  });

  it("uses the latest activity as the deterministic tie-breaker for equal priorities", () => {
    useServiceSettingsStore.setState({ queueOrder: "priority" });
    render(
      <ConversationList
        threads={[
          thread("Prioridade antiga", "2026-08-10T12:00:00.000Z", "Alta"),
          thread("Prioridade recente", "2026-08-11T12:00:00.000Z", "Alta"),
        ]}
        activeId={null}
        onSelect={() => undefined}
      />,
    );

    expectBefore("Prioridade recente", "Prioridade antiga");
  });

  it("FIX-F7-W2D: na ordem por prioridade, a urgente vem antes da alta", () => {
    useServiceSettingsStore.setState({ queueOrder: "priority" });
    render(
      <ConversationList
        threads={[
          thread("Conversa baixa", "2026-08-13T12:00:00.000Z", "Baixa"),
          thread("Conversa alta", "2026-08-12T12:00:00.000Z", "Alta"),
          thread("Conversa urgente", "2026-08-10T12:00:00.000Z", "Urgente"),
        ]}
        activeId={null}
        onSelect={() => undefined}
      />,
    );
    expectBefore("Conversa urgente", "Conversa alta");
    expectBefore("Conversa alta", "Conversa baixa");
  });
});
