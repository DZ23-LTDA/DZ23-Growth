import { describe, expect, it } from "vitest";

import type { InboxThread } from "@/stores/inboxStore";
import { canonicalWhatsAppId, consolidateWhatsAppThreads } from "./whatsappIdentity";

function thread(id: string, waId: string, messageId: string, at: string): InboxThread {
  return {
    id,
    customer: "Cliente",
    channel: "WhatsApp",
    priority: "Média",
    status: "Aberta",
    assignee: null,
    tags: [`wa:${waId}`, "provider:evolution", "channel:main"],
    unread: true,
    unreadCount: 1,
    slaDueAt: at,
    createdAt: at,
    updatedAt: at,
    messages: [{ id: messageId, author: "customer", body: messageId, at }],
    notes: [],
  };
}

describe("WhatsApp identity", () => {
  it("normalizes direct numbers without collapsing groups or LIDs", () => {
    expect(canonicalWhatsAppId("+55 (61) 99800-3000")).toBe("5561998003000");
    expect(canonicalWhatsAppId("5561998003000@s.whatsapp.net")).toBe("5561998003000");
    expect(canonicalWhatsAppId("120363000000@g.us")).toBe("120363000000@g.us");
  });

  it("consolidates legacy direct-message threads and preserves every unique message", () => {
    const result = consolidateWhatsAppThreads([
      thread("legacy", "5561998003000@s.whatsapp.net", "old", "2026-08-11T10:00:00.000Z"),
      thread("current", "+55 (61) 99800-3000", "new", "2026-08-11T10:01:00.000Z"),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: "current", tags: expect.arrayContaining(["wa:5561998003000"]) });
    expect(result[0]?.messages.map((message) => message.id)).toEqual(["old", "new"]);
  });
});
