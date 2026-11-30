import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { createFinancialDocumentPdfBytes } from "./financial-document-pdf.service";

describe("financial document PDF", () => {
  it("creates a valid PDF from a persisted financial document", async () => {
    const bytes = await createFinancialDocumentPdfBytes({
      id: "doc-1", type: "confissao-divida", number: "CD-2026/001", creditor: "Empresa DZ23 🚀",
      debtor: "Cliente Teste", debtorDoc: "123.456.789-00", amount: 12500.5, issueDate: "2026-07-27",
      installments: 5, installmentValue: 2500.1, monthlyInterest: 1.5, guarantees: "Avalista",
      clauses: "Pagamento no quinto dia útil.", createdAt: "2026-07-27T00:00:00.000Z",
    });
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toContain("CD-2026/001");
  });
});
