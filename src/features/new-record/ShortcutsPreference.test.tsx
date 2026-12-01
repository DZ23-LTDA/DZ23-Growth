import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { usePreferencesStore } from "@/stores/preferencesStore";
import { expectNoAxeViolations } from "@/test/axe";

import { ShortcutsPreference } from "./ShortcutsPreference";

describe("Preferência 'Atalhos de uma tecla' (F1-G3, WCAG 2.1.4)", () => {
  beforeEach(() => usePreferencesStore.getState().reset());

  it("vem ligada e desliga a sequência N + letra", async () => {
    const user = userEvent.setup();
    const { container } = render(<ShortcutsPreference />);
    const chave = screen.getByRole("switch", { name: "Atalhos de uma tecla" });
    expect(chave).toHaveAttribute("aria-checked", "true");
    await user.click(chave);
    expect(usePreferencesStore.getState().singleKeyShortcuts).toBe(false);
    expect(chave).toHaveAttribute("aria-checked", "false");
    await expectNoAxeViolations(container);
  });
});
