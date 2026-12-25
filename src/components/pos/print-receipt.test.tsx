import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeReceipt } from "@/features/pos/test-utils";

import { printReceipt } from "./print-receipt";

/** FIX-F6-FINAL: o papel vai pela página impressa (bobina de 80 e 58 mm, folha A4), num quadro próprio que sai da tela depois. */
describe("printReceipt", () => {
  afterEach(() => { document.querySelectorAll("iframe").forEach((frame) => frame.remove()); });

  for (const [paper, size] of [["80mm", /size:\s*80mm \d+mm/u], ["58mm", /size:\s*58mm \d+mm/u], ["a4", /size:\s*A4/u]] as const) {
    it(`${paper}: monta a página com o tamanho certo, a via e o texto, e só então manda imprimir`, async () => {
      const print = vi.fn();
      await act(() => printReceipt({ receipt: makeReceipt({ client: { name: "<b>Maria</b>", document: null } }), copy: 2, paper }, (frame) => { frame.print = print; frame.focus = vi.fn(); }));
      const frame = document.querySelector("iframe")!;
      const page = frame.contentDocument!;
      expect(print).toHaveBeenCalledOnce();
      expect([...page.querySelectorAll("style")].map((style) => style.textContent).join("\n")).toMatch(size);
      expect(page.body.textContent).toContain("SEGUNDA VIA");
      expect(page.body.textContent).toContain("<b>Maria</b>");
      expect(page.querySelector("b")).toBeNull();
      act(() => { frame.contentWindow!.dispatchEvent(new Event("afterprint")); });
      expect(document.querySelector("iframe")).toBeNull();
    });
  }
});
