import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { RECEIPT_CSS } from "./receipt-css";
import { ReceiptPaper, type ReceiptPaperProps } from "./ReceiptPaper";

const PX_PER_MM = 96 / 25.4;
/** Se o navegador não avisar o fim da impressão, o quadro sai sozinho. */
const CLEANUP_MS = 120_000;

/** Bobina: a página tem a largura do papel e a altura do conteúdo (`80mm auto` não é um tamanho válido em CSS). */
function pageCss(paper: ReceiptPaperProps["paper"], heightPx: number): string {
  if (paper === "a4") return "@page{size:A4;margin:15mm}";
  return `@page{size:${paper} ${Math.max(40, Math.ceil(heightPx / PX_PER_MM) + 8)}mm;margin:0}body{padding:3mm 0}`;
}

/** Imprime só o comprovante, num quadro à parte: nada da tela do caixa vai para o papel. `prepare` é o gancho dos testes. */
export async function printReceipt(input: ReceiptPaperProps, prepare?: (frame: Window) => void): Promise<void> {
  const frame = document.createElement("iframe");
  frame.title = "Impressão do comprovante";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  // Largura de folha: o conteúdo precisa ser medido e desenhado; fora da vista, não escondido com `display:none` (sairia em branco).
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:10px;border:0";
  document.body.append(frame);
  const target = frame.contentWindow;
  const page = frame.contentDocument;
  if (!target || !page) {
    frame.remove();
    throw new Error("Este navegador não abriu a impressão. Baixe o TXT ou copie o comprovante.");
  }
  page.documentElement.lang = "pt-BR";
  page.title = "Comprovante da venda";
  const style = page.createElement("style");
  style.textContent = `html,body{margin:0;background:#fff}${RECEIPT_CSS}`;
  page.head.append(style);
  const host = page.createElement("div");
  page.body.append(host);
  const root = createRoot(host);
  flushSync(() => root.render(<ReceiptPaper {...input} />));
  const size = page.createElement("style");
  size.textContent = pageCss(input.paper, host.getBoundingClientRect().height);
  page.head.append(size);
  const cleanup = () => {
    window.clearTimeout(timer);
    root.unmount();
    frame.remove();
  };
  const timer = window.setTimeout(cleanup, CLEANUP_MS);
  target.addEventListener("afterprint", cleanup, { once: true });
  prepare?.(target);
  target.focus();
  target.print();
}
