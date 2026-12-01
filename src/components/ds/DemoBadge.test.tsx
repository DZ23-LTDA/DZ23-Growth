import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DemoBadge } from "@/components/ds/DemoBadge";
import { expectNoAxeViolations } from "@/test/axe";

describe("DemoBadge", () => {
  it("mostra o texto Demonstração", async () => {
    const { container } = render(<DemoBadge />);
    expect(screen.getByText("Demonstração")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
