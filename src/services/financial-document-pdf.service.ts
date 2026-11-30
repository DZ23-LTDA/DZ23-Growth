import { formatBRL } from "@/lib/credit-calculations";
import { DOC_TYPE_LABEL, type FinancialDocument } from "@/stores/financialDocumentsStore";

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 54;

export async function createFinancialDocumentPdfBytes(document: FinancialDocument): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${DOC_TYPE_LABEL[document.type]} ${document.number}`);
  pdf.setSubject("Documento financeiro operacional gerado pelo DZ23");
  pdf.setCreator("DZ23");
  pdf.setProducer("DZ23 Financial Documents");
  pdf.setCreationDate(new Date());

  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;

  const newPage = () => {
    page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    y = PAGE_HEIGHT - MARGIN;
  };
  const paragraph = (text: string, options: { bold?: boolean; size?: number; center?: boolean; gap?: number } = {}) => {
    const safeText = pdfSafeText(text);
    const font = options.bold ? bold : regular;
    const size = options.size ?? 11;
    const lines = wrapText(safeText, font, size, PAGE_WIDTH - MARGIN * 2);
    for (const line of lines) {
      if (y < MARGIN + 40) newPage();
      const width = font.widthOfTextAtSize(line, size);
      page.drawText(line, { x: options.center ? (PAGE_WIDTH - width) / 2 : MARGIN, y, size, font, color: rgb(0.08, 0.1, 0.12) });
      y -= size * 1.45;
    }
    y -= options.gap ?? 8;
  };

  paragraph(DOC_TYPE_LABEL[document.type].toUpperCase(), { bold: true, size: 16, center: true, gap: 18 });
  paragraph(`Número: ${document.number}   |   Emissão: ${document.issueDate}${document.dueDate ? `   |   Vencimento: ${document.dueDate}` : ""}`);
  paragraph(`Credor: ${document.creditor}`);
  paragraph(`Devedor: ${document.debtor}${document.debtorDoc ? ` — CPF/CNPJ ${document.debtorDoc}` : ""}${document.debtorAddress ? ` — ${document.debtorAddress}` : ""}`);
  paragraph(`Valor: ${formatBRL(document.amount)}`, { bold: true, size: 13, gap: 16 });

  for (const text of bodyParagraphs(document)) paragraph(text, { gap: 12 });
  if (document.notes) paragraph(`Observações: ${document.notes}`, { gap: 16 });

  y -= 24;
  paragraph("________________________________        ________________________________", { center: true, gap: 2 });
  paragraph(`${document.creditor}        ${document.debtor}`, { center: true, size: 9, gap: 20 });
  if (document.witness1 || document.witness2) {
    paragraph("________________________________        ________________________________", { center: true, gap: 2 });
    paragraph(`${document.witness1 || "Testemunha 1"}${document.witness1Doc ? ` — ${document.witness1Doc}` : ""}        ${document.witness2 || "Testemunha 2"}${document.witness2Doc ? ` — ${document.witness2Doc}` : ""}`, { center: true, size: 8, gap: 20 });
  }
  paragraph(`${document.city || "Local"}${document.uf ? `/${document.uf}` : ""}, ${document.issueDate}`, { center: true, size: 9, gap: 18 });
  paragraph("Documento operacional gerado pelo DZ23. Revise dados e cláusulas antes da assinatura. A validade jurídica depende do conteúdo, das partes e do método de assinatura aplicável.", { size: 8, center: true });

  return pdf.save({ useObjectStreams: true });
}

export async function createFinancialDocumentPdf(document: FinancialDocument): Promise<Blob> {
  const bytes = await createFinancialDocumentPdfBytes(document);
  return new Blob([bytes as BlobPart], { type: "application/pdf" });
}

export async function financialDocumentPdfFile(document: FinancialDocument): Promise<File> {
  return new File([await createFinancialDocumentPdf(document)], `${safeFilename(document.number)}.pdf`, { type: "application/pdf" });
}

export async function downloadFinancialDocumentPdf(document: FinancialDocument): Promise<void> {
  const blob = await createFinancialDocumentPdf(document);
  const url = URL.createObjectURL(blob);
  const anchor = window.document.createElement("a");
  anchor.href = url;
  anchor.download = `${safeFilename(document.number)}.pdf`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function bodyParagraphs(document: FinancialDocument): string[] {
  if (document.type === "recibo") return [`Recebi de ${document.payer || document.debtor} a quantia acima, referente a ${document.reference || "obrigação descrita entre as partes"}, paga por ${document.paymentMethod || "meio acordado"} em ${document.paymentDate || document.issueDate}, dando quitação do valor indicado neste documento.`];
  if (document.type === "nota-promissoria") return [`Pagarei por esta única via de nota promissória a ${document.payee || document.creditor} a quantia indicada, na praça de ${document.paymentPlace || document.city || "pagamento acordado"}, com juros de mora de ${document.lateInterest ?? 0}% ao mês e multa de ${document.latePenalty ?? 0}% em caso de atraso.`];
  if (document.type === "confissao-divida" || document.type === "contrato-parcelamento") return [`O devedor reconhece a obrigação no valor indicado, a ser paga em ${document.installments ?? 1} parcela(s) de ${formatBRL(document.installmentValue ?? document.amount)}, com juros de ${document.monthlyInterest ?? 0}% ao mês.`, `Garantias: ${document.guarantees || "não informadas"}.`, ...(document.clauses ? [`Cláusulas adicionais: ${document.clauses}`] : [])];
  return [`O credor declara recebido o valor de ${formatBRL(document.settledAmount ?? document.amount)} em ${document.settlementDate || document.issueDate}, por ${document.paymentMethod || "meio acordado"}, dando quitação do valor e da obrigação identificados neste documento${document.originalDocumentId ? `, vinculada ao documento ${document.originalDocumentId}` : ""}.`];
}

function wrapText(text: string, font: { widthOfTextAtSize(value: string, size: number): number }, size: number, maxWidth: number): string[] {
  const words = text.replace(/\s+/gu, " ").trim().split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth || !current) current = candidate;
    else { lines.push(current); current = word; }
  }
  if (current) lines.push(current);
  return lines;
}

function safeFilename(value: string) {
  return value.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "documento-financeiro";
}

function pdfSafeText(value: string) {
  return value.replace(/[\u2013\u2014]/gu, "-").replace(/[^\u0020-\u00FF\n]/gu, "?");
}
