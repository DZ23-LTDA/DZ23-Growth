/**
 * F2-G9 — PDF do orçamento, gerado no navegador com `pdf-lib` (já dependência do projeto; mesmo
 * padrão de `src/services/financial-document-pdf.service.ts`, carregado sob demanda).
 *
 * Entrada neutra (`QuotePdfDocument` + `QuotePdfCompany`) para servir a dois lugares:
 *   - tela interna de vendas (G5): `quotePdfFromSalesDocument` a partir de GET /api/sales/documents/:id;
 *   - página pública do orçamento: `quotePdfFromPublicView` a partir de GET /api/public/quotes/:token.
 * Só entra o que o cliente pode ver: nunca custo, margem, observação interna ou fiscal, vendedor,
 * dono nem ids internos (o adaptador do documento interno escolhe campo a campo).
 */
import type { PDFFont, PDFPage, RGB } from "pdf-lib";

import { documentLabel, formatDate, formatMoney, formatQuantity, installmentLabel, paymentMethodLabel, placeLabel } from "./format";
import type { PublicQuoteView } from "./public-api";
import { totalDifferenceLabel } from "../../../backend/shared/src/price-tax";
import type { SalesDocument } from "../../../backend/shared/src/sales";

export interface QuotePdfItem {
  description: string;
  quantity: string;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
}

export interface QuotePdfDocument {
  number: number;
  issueDate: string;
  validUntil?: string;
  customerName: string;
  items: QuotePdfItem[];
  totals: { itemsCents: number; discountCents: number; freightCents: number; otherCostsCents: number; taxesOnTopCents?: number; totalCents: number };
  installments: Array<{ number: number; dueDate: string; amountCents: number; method: string }>;
  /** Observação para o cliente (a interna nunca entra). */
  notes?: string;
}

export interface QuotePdfCompany {
  name: string;
  document?: string;
  email?: string;
  phone?: string;
  city?: string;
  state?: string;
  /** Rodapé do orçamento (Configurações › Vendas). */
  footer?: string;
  /** Logo da marca, se houver; imagem inválida é ignorada (o PDF sai sem logo). */
  logo?: { bytes: Uint8Array; format: "png" | "jpg" };
}

/* ------------------------------------------------------------------------------------------------
 * Adaptadores
 * ---------------------------------------------------------------------------------------------- */

export function quotePdfFromSalesDocument(doc: SalesDocument, customerName: string): QuotePdfDocument {
  return {
    number: doc.number,
    issueDate: doc.issueDate,
    ...(doc.validUntil ? { validUntil: doc.validUntil } : {}),
    customerName,
    items: doc.items.map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      discountCents: item.discountCents ?? 0,
      totalCents: item.lineTotalCents,
    })),
    totals: {
      itemsCents: doc.totals.itemsCents,
      discountCents: doc.totals.discountCents,
      freightCents: doc.totals.freightCents,
      otherCostsCents: doc.totals.otherCostsCents,
      ...(doc.totals.taxesOnTopCents ? { taxesOnTopCents: doc.totals.taxesOnTopCents } : {}),
      totalCents: doc.totals.totalCents,
    },
    installments: doc.installments.map((installment) => ({
      number: installment.number,
      dueDate: installment.dueDate,
      amountCents: installment.amountCents,
      method: installment.method,
    })),
    ...(doc.notes?.trim() ? { notes: doc.notes } : {}),
  };
}

export function quotePdfFromPublicView(view: PublicQuoteView): { document: QuotePdfDocument; company: QuotePdfCompany } {
  const { quote, seller } = view;
  return {
    document: {
      number: quote.number,
      issueDate: quote.issueDate,
      ...(quote.validUntil ? { validUntil: quote.validUntil } : {}),
      customerName: view.customer.name,
      items: quote.items,
      totals: quote.totals,
      installments: quote.installments,
      ...(quote.notes ? { notes: quote.notes } : {}),
    },
    company: {
      name: seller.name,
      ...(seller.document ? { document: seller.document } : {}),
      ...(seller.email ? { email: seller.email } : {}),
      ...(seller.phone ? { phone: seller.phone } : {}),
      ...(seller.city ? { city: seller.city } : {}),
      ...(seller.state ? { state: seller.state } : {}),
      ...(quote.terms ? { footer: quote.terms } : {}),
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Geração
 * ---------------------------------------------------------------------------------------------- */

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const BOTTOM = MARGIN + 28;

/** Colunas da tabela de itens (largura; a descrição fica com o resto). */
const COLUMN_QTY = 46;
const COLUMN_UNIT = 82;
const COLUMN_DISCOUNT = 74;
const COLUMN_TOTAL = 86;
const COLUMN_DESCRIPTION = CONTENT_WIDTH - COLUMN_QTY - COLUMN_UNIT - COLUMN_DISCOUNT - COLUMN_TOTAL;

/** Caracteres que o WinAnsi (fontes padrão do PDF) tem além do Latin-1. */
const WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";

function safeText(value: string): string {
  let result = "";
  for (const char of value.replace(/[\t\r\n]+/gu, " ")) {
    const code = char.codePointAt(0) ?? 0;
    const ok = (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.includes(char);
    result += ok ? char : "?";
  }
  return result;
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/u)) {
    const words = safeText(paragraph).split(" ").filter(Boolean);
    let current = "";
    for (const rawWord of words) {
      let word = rawWord;
      // Palavra maior que a linha: quebra no meio.
      while (font.widthOfTextAtSize(word, size) > maxWidth) {
        let cut = word.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > maxWidth) cut -= 1;
        if (current) { lines.push(current); current = ""; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) current = candidate;
      else { lines.push(current); current = word; }
    }
    lines.push(current);
  }
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export async function buildQuotePdf(doc: QuotePdfDocument, company: QuotePdfCompany): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const INK = rgb(0.09, 0.11, 0.14);
  const MUTED = rgb(0.38, 0.42, 0.48);
  const RULE = rgb(0.85, 0.87, 0.9);
  const SHADE = rgb(0.95, 0.96, 0.97);
  const ACCENT = rgb(0.157, 0.388, 0.671);

  const pdf = await PDFDocument.create();
  const title = safeText(`Orçamento nº ${doc.number} - ${company.name}`);
  pdf.setTitle(title);
  pdf.setSubject(safeText(`Orçamento para ${doc.customerName}`));
  pdf.setAuthor(safeText(company.name));
  pdf.setCreator("DZ23");
  pdf.setProducer("DZ23");
  pdf.setLanguage("pt-BR");
  pdf.setCreationDate(new Date());

  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;

  const newPage = () => {
    page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    y = PAGE_HEIGHT - MARGIN;
  };
  const text = (value: string, x: number, options: { font?: PDFFont; size?: number; color?: RGB; align?: "left" | "right"; width?: number } = {}) => {
    const font = options.font ?? regular;
    const size = options.size ?? 10;
    const safe = safeText(value);
    const drawX = options.align === "right" ? x + (options.width ?? 0) - font.widthOfTextAtSize(safe, size) : x;
    page.drawText(safe, { x: drawX, y, size, font, color: options.color ?? INK });
  };
  const rule = (thickness = 0.75, color: RGB = RULE) => {
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness, color });
  };
  const ensure = (height: number) => {
    if (y - height < BOTTOM) {
      newPage();
      return true;
    }
    return false;
  };
  const paragraph = (value: string, options: { font?: PDFFont; size?: number; color?: RGB } = {}) => {
    const font = options.font ?? regular;
    const size = options.size ?? 10;
    for (const line of wrap(value, font, size, CONTENT_WIDTH)) {
      ensure(size * 1.45);
      text(line, MARGIN, { font, size, color: options.color ?? INK });
      y -= size * 1.45;
    }
  };

  newPage();

  /* Cabeçalho: logo, empresa, contatos | número do orçamento */
  let textX = MARGIN;
  let headerHeight = 0;
  if (company.logo) {
    try {
      const image = company.logo.format === "png" ? await pdf.embedPng(company.logo.bytes) : await pdf.embedJpg(company.logo.bytes);
      const scale = Math.min(56 / image.height, 140 / image.width, 1);
      const width = image.width * scale;
      const height = image.height * scale;
      page.drawImage(image, { x: MARGIN, y: y - height, width, height });
      textX = MARGIN + width + 12;
      headerHeight = height;
    } catch {
      // Logo ilegível: o orçamento sai sem ele.
    }
  }
  const numberLabel = `Orçamento nº ${doc.number}`;
  const numberWidth = bold.widthOfTextAtSize(safeText(numberLabel), 16);
  const companyWidth = PAGE_WIDTH - MARGIN - numberWidth - 24 - textX;
  const top = y;
  y -= 14;
  for (const line of wrap(company.name, bold, 15, companyWidth)) {
    text(line, textX, { font: bold, size: 15 });
    y -= 18;
  }
  const details = [
    documentLabel(company.document),
    [company.email, company.phone].filter(Boolean).join("  ·  ") || undefined,
    placeLabel(company.city, company.state),
  ].filter((value): value is string => Boolean(value));
  for (const detail of details) {
    for (const line of wrap(detail, regular, 9, companyWidth)) {
      text(line, textX, { size: 9, color: MUTED });
      y -= 12;
    }
  }
  const afterCompany = y;
  y = top - 16;
  text(numberLabel, MARGIN, { font: bold, size: 16, color: ACCENT, align: "right", width: CONTENT_WIDTH });
  y = Math.min(afterCompany, top - headerHeight, top - 30) - 6;
  rule(2, ACCENT);
  y -= 20;

  /* Cliente, emissão e validade */
  for (const line of wrap(`Cliente: ${doc.customerName}`, bold, 11, CONTENT_WIDTH)) {
    text(line, MARGIN, { font: bold, size: 11 });
    y -= 15;
  }
  text(`Emissão: ${formatDate(doc.issueDate, null)}`, MARGIN, { size: 10, color: MUTED });
  if (doc.validUntil) text(`Válido até: ${formatDate(doc.validUntil, null)}`, MARGIN + 170, { size: 10, font: bold });
  y -= 26;

  /* Itens */
  const columns = {
    description: MARGIN,
    qty: MARGIN + COLUMN_DESCRIPTION,
    unit: MARGIN + COLUMN_DESCRIPTION + COLUMN_QTY,
    discount: MARGIN + COLUMN_DESCRIPTION + COLUMN_QTY + COLUMN_UNIT,
    total: MARGIN + COLUMN_DESCRIPTION + COLUMN_QTY + COLUMN_UNIT + COLUMN_DISCOUNT,
  };
  const tableHeader = () => {
    page.drawRectangle({ x: MARGIN, y: y - 6, width: CONTENT_WIDTH, height: 20, color: SHADE });
    y += 1;
    text("Descrição", columns.description + 6, { font: bold, size: 9 });
    text("Qtd.", columns.qty, { font: bold, size: 9, align: "right", width: COLUMN_QTY - 6 });
    text("Preço unit.", columns.unit, { font: bold, size: 9, align: "right", width: COLUMN_UNIT - 6 });
    text("Desconto", columns.discount, { font: bold, size: 9, align: "right", width: COLUMN_DISCOUNT - 6 });
    text("Total", columns.total, { font: bold, size: 9, align: "right", width: COLUMN_TOTAL - 6 });
    y -= 23;
  };
  ensure(60);
  tableHeader();
  for (const item of doc.items) {
    const lines = wrap(item.description, regular, 9.5, COLUMN_DESCRIPTION - 12);
    const height = lines.length * 12 + 8;
    if (ensure(height)) tableHeader();
    const rowTop = y;
    lines.forEach((line, index) => {
      y = rowTop - index * 12;
      text(line, columns.description + 6, { size: 9.5 });
    });
    y = rowTop;
    text(formatQuantity(item.quantity), columns.qty, { size: 9.5, align: "right", width: COLUMN_QTY - 6 });
    text(formatMoney(item.unitPriceCents), columns.unit, { size: 9.5, align: "right", width: COLUMN_UNIT - 6 });
    text(item.discountCents > 0 ? `-${formatMoney(item.discountCents)}` : "-", columns.discount, { size: 9.5, align: "right", width: COLUMN_DISCOUNT - 6, color: MUTED });
    text(formatMoney(item.totalCents), columns.total, { size: 9.5, align: "right", width: COLUMN_TOTAL - 6, font: bold });
    y = rowTop - (lines.length - 1) * 12 - 8;
    rule();
    y -= 13;
  }

  /* Totais */
  const totals: Array<[string, string]> = [["Itens", formatMoney(doc.totals.itemsCents)]];
  if (doc.totals.discountCents > 0) totals.push(["Desconto", `-${formatMoney(doc.totals.discountCents)}`]);
  if (doc.totals.freightCents > 0) totals.push(["Frete", formatMoney(doc.totals.freightCents)]);
  if (doc.totals.otherCostsCents > 0) totals.push(["Outros custos", formatMoney(doc.totals.otherCostsCents)]);
  if (doc.totals.taxesOnTopCents) totals.push([totalDifferenceLabel(doc.totals.taxesOnTopCents), formatMoney(doc.totals.taxesOnTopCents)]);
  ensure(totals.length * 15 + 40);
  y -= 4;
  const labelX = PAGE_WIDTH - MARGIN - 230;
  for (const [label, value] of totals) {
    text(label, labelX, { size: 10, color: MUTED });
    text(value, labelX, { size: 10, align: "right", width: 230 });
    y -= 15;
  }
  y += 4;
  page.drawLine({ start: { x: labelX, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.75, color: RULE });
  y -= 18;
  text("Total", labelX, { font: bold, size: 13 });
  text(formatMoney(doc.totals.totalCents), labelX, { font: bold, size: 13, align: "right", width: 230, color: ACCENT });
  y -= 30;

  /* Condições de pagamento */
  if (doc.installments.length > 0) {
    ensure(40);
    text("Condições de pagamento", MARGIN, { font: bold, size: 11 });
    y -= 18;
    for (const installment of doc.installments) {
      ensure(16);
      text(installmentLabel(installment.number, doc.installments.length), MARGIN, { size: 10 });
      text(formatDate(installment.dueDate, null), MARGIN + 110, { size: 10 });
      text(paymentMethodLabel(installment.method), MARGIN + 200, { size: 10, color: MUTED });
      text(formatMoney(installment.amountCents), MARGIN, { size: 10, align: "right", width: CONTENT_WIDTH, font: bold });
      y -= 15;
    }
    y -= 14;
  }

  /* Observações para o cliente */
  if (doc.notes?.trim()) {
    ensure(40);
    text("Observações", MARGIN, { font: bold, size: 11 });
    y -= 17;
    paragraph(doc.notes, { size: 10 });
    y -= 12;
  }

  /* Rodapé das configurações */
  if (company.footer?.trim()) {
    ensure(30);
    rule();
    y -= 16;
    paragraph(company.footer, { size: 9, color: MUTED });
  }

  /* Numeração das páginas */
  const footerLabel = `Orçamento nº ${doc.number} - ${company.name}`;
  pages.forEach((current, index) => {
    page = current;
    y = MARGIN - 6;
    const label = wrap(footerLabel, regular, 8, CONTENT_WIDTH - 90)[0] ?? "";
    text(label, MARGIN, { size: 8, color: MUTED });
    text(`Página ${index + 1} de ${pages.length}`, MARGIN, { size: 8, color: MUTED, align: "right", width: CONTENT_WIDTH });
  });

  return pdf.save({ useObjectStreams: true });
}

/* ------------------------------------------------------------------------------------------------
 * Arquivo
 * ---------------------------------------------------------------------------------------------- */

function slug(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 60)
    .replace(/-+$/u, "");
}

export function quotePdfFileName(doc: Pick<QuotePdfDocument, "number">, company: Pick<QuotePdfCompany, "name">): string {
  const name = slug(company.name);
  return `orcamento-${doc.number}${name ? `-${name}` : ""}.pdf`;
}

/** Baixa os bytes como arquivo PDF (link temporário, liberado em seguida). */
export function downloadPdfBytes(bytes: Uint8Array, fileName: string): void {
  const blob = new Blob([bytes as BlobPart], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = window.document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
