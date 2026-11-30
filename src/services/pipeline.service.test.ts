import { describe, expect, it } from "vitest";

import { groupDealsIntoColumns } from "./pipeline.service";

describe("groupDealsIntoColumns", () => {
  it("keeps an empty tenant as five empty pipeline columns without inventing deals", () => {
    const columns = groupDealsIntoColumns([]);

    expect(columns).toHaveLength(5);
    expect(columns.flatMap((column) => column.deals)).toEqual([]);
  });

  it("groups canonical flat deals without changing their identity", () => {
    const deal = {
      id: "deal-1",
      company: "Cliente Real",
      contact: "Ana",
      phone: "",
      value: 100,
      source: "DZ23",
      probability: 50,
      owner: "Operador",
      priority: "Média" as const,
      lastInteraction: "2026-08-15T00:00:00.000Z",
      columnId: "qualified",
    };

    const columns = groupDealsIntoColumns([deal]);

    expect(columns.find((column) => column.id === "qualified")?.deals).toEqual([deal]);
    expect(columns.flatMap((column) => column.deals)).toHaveLength(1);
  });
});
