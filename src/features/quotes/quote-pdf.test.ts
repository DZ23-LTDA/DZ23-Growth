import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { extractPdfText } from "./extract-pdf-text";
import {
  buildQuotePdf,
  quotePdfFileName,
  quotePdfFromPublicView,
  quotePdfFromSalesDocument,
  type QuotePdfCompany,
  type QuotePdfDocument,
} from "./quote-pdf";
import type { PublicQuoteView } from "./public-api";
import type { SalesDocument } from "../../../backend/shared/src/sales";

/** PNG 1×1 transparente (logo de teste). */
const TINY_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
  (char) => char.charCodeAt(0),
);

const company: QuotePdfCompany = {
  name: "Padaria Pão Quente",
  document: "11.222.333/0001-81",
  email: "contato@paoquente.test",
  phone: "(11) 4000-1234",
  city: "São Paulo",
  state: "SP",
  footer: "Preços válidos para pagamento nas condições acima.",
};

const quote: QuotePdfDocument = {
  number: 123,
  issueDate: "2026-12-02",
  validUntil: "2026-12-31",
  customerName: "Maria Silva Comércio",
  items: [
    { description: "Bolo de chocolate", quantity: "2", unitPriceCents: 45_000, discountCents: 0, totalCents: 90_000 },
    { description: "Salgados (cento)", quantity: "1.5", unitPriceCents: 22_904, discountCents: 1_000, totalCents: 33_356 },
  ],
  totals: { itemsCents: 123_356, discountCents: 0, freightCents: 100, otherCostsCents: 0, totalCents: 123_456 },
  installments: [
    { number: 1, dueDate: "2026-12-10", amountCents: 61_728, method: "pix" },
    { number: 2, dueDate: "2027-01-10", amountCents: 61_728, method: "boleto" },
  ],
  notes: "Entrega na portaria.",
};

describe("PDF do orçamento (F2-G9)", () => {
  it("gera um PDF válido com número, cliente, itens, total em reais, validade, condições e rodapé", async () => {
    const bytes = await buildQuotePdf(quote, company);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getTitle()).toBe("Orçamento nº 123 - Padaria Pão Quente");
    const text = await extractPdfText(bytes);
    expect(text).toContain("Padaria Pão Quente");
    expect(text).toContain("CNPJ 11.222.333/0001-81");
    expect(text).toContain("Orçamento nº 123");
    expect(text).toContain("Maria Silva Comércio");
    expect(text).toContain("Emissão: 02/12/2026");
    expect(text).toContain("Válido até: 31/12/2026");
    expect(text).toContain("Bolo de chocolate");
    expect(text).toContain("1,5");
    expect(text).toContain("R$ 229,04");
    expect(text).toContain("R$ 1.234,56");
    expect(text).toContain("Frete");
    expect(text).toContain("1ª parcela");
    expect(text).toContain("10/12/2026");
    expect(text).toContain("Pix");
    expect(text).toContain("Boleto");
    expect(text).toContain("R$ 617,28");
    expect(text).toContain("Entrega na portaria.");
    expect(text).toContain("Preços válidos para pagamento nas condições acima.");
    expect(text).toContain("Página 1 de 1");
  });

  it("R27: o PDF separa os impostos por fora do preço", async () => {
    const text = await extractPdfText(await buildQuotePdf({ ...quote, totals: { ...quote.totals, taxesOnTopCents: 10_629, totalCents: 134_085 } }, company));
    expect(text).toContain("Impostos por fora");
    expect(text).toContain("R$ 106,29");
    expect(text).toContain("R$ 1.340,85");
  });

  it("R-R27-B6-04: o PDF chama a diferença negativa de ajuste de centavo", async () => {
    const text = await extractPdfText(await buildQuotePdf({ ...quote, totals: { ...quote.totals, taxesOnTopCents: -1, totalCents: 123_455 } }, company));
    expect(text).toContain("Ajuste de centavo da nota");
    expect(text).not.toContain("Impostos por fora");
  });

  it("não escreve desconto, outros custos nem condições quando não há", async () => {
    const bytes = await buildQuotePdf(
      { ...quote, totals: { ...quote.totals, freightCents: 0 }, installments: [], notes: undefined },
      { name: "Loja X" },
    );
    const text = await extractPdfText(bytes);
    expect(text).not.toContain("Frete");
    expect(text).not.toContain("Outros custos");
    expect(text).not.toContain("Impostos por fora");
    expect(text).not.toContain("parcela");
    expect(text).not.toContain("Observações");
  });

  it("quebra página com muitos itens, repete o cabeçalho da tabela e numera as páginas", async () => {
    const items = Array.from({ length: 70 }, (_, index) => ({
      description: `Item número ${index + 1} com descrição comprida para ocupar espaço na linha da tabela`,
      quantity: "1",
      unitPriceCents: 100,
      discountCents: 0,
      totalCents: 100,
    }));
    const bytes = await buildQuotePdf({ ...quote, items, totals: { ...quote.totals, itemsCents: 7000, totalCents: 7100 } }, company);
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBeGreaterThan(1);
    const text = await extractPdfText(bytes);
    const pages = parsed.getPageCount();
    expect(text).toContain(`Página ${pages} de ${pages}`);
    expect(text.match(/Descrição/gu)?.length).toBe(pages);
    expect(text).toContain("Item número 70");
    expect(text).toContain("R$ 71,00");
  });

  it("troca por ? o caractere que a fonte do PDF não tem, sem quebrar", async () => {
    const bytes = await buildQuotePdf({ ...quote, customerName: "Café 🚀 Ltda" }, company);
    expect(await extractPdfText(bytes)).toContain("Café ? Ltda");
  });

  it("põe o logo da empresa quando há, e segue sem logo quando a imagem é inválida", async () => {
    const withLogo = await PDFDocument.load(await buildQuotePdf(quote, { ...company, logo: { bytes: TINY_PNG, format: "png" } }));
    const objects = withLogo.context.enumerateIndirectObjects().map(([, object]) => object.toString());
    expect(objects.some((value) => value.includes("/Subtype /Image"))).toBe(true);

    const broken = await buildQuotePdf(quote, { ...company, logo: { bytes: new Uint8Array([1, 2, 3]), format: "png" } });
    expect(await extractPdfText(broken)).toContain("Orçamento nº 123");
  });

  it("nome do arquivo sem acento nem espaço", () => {
    expect(quotePdfFileName({ number: 123 }, { name: "Padaria Pão Quente" })).toBe("orcamento-123-padaria-pao-quente.pdf");
    expect(quotePdfFileName({ number: 7 }, { name: "🚀" })).toBe("orcamento-7.pdf");
  });
});

describe("dados do PDF a partir do orçamento interno e da página pública", () => {
  const salesDocument: SalesDocument = {
    id: "doc-1",
    kind: "orcamento",
    number: 55,
    status: "enviado",
    partyId: "p-1",
    issueDate: "2026-12-02",
    validUntil: "2026-12-20",
    items: [{
      id: "l-1", itemId: "i-1", description: "Consultoria", quantity: "3", unitPriceCents: 10_000,
      discountCents: 500, costCents: 4_321, lineTotalCents: 29_500, allocatedDiscountCents: 0,
    }],
    discount: { type: "valor", value: 0 },
    freightCents: 0,
    otherCostsCents: 0,
    totals: { itemsCents: 29_500, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 29_500 },
    installments: [{ number: 1, dueDate: "2026-12-20", amountCents: 29_500, method: "pix" }],
    notes: "Para o cliente",
    internalNotes: "MARGEM BAIXA - NAO MOSTRAR",
    fiscalNotes: "NOTA FISCAL INTERNA",
    origin: "manual",
    ownerId: "u-1",
    isDemo: false,
    createdAt: "2026-12-02T10:00:00.000Z",
    updatedAt: "2026-12-02T10:00:00.000Z",
    version: "v1",
  };

  it("do orçamento interno leva só o que o cliente pode ver (sem custo nem observação interna ou fiscal)", async () => {
    const data = quotePdfFromSalesDocument(salesDocument, "Cliente Um");
    expect(data).toEqual({
      number: 55,
      issueDate: "2026-12-02",
      validUntil: "2026-12-20",
      customerName: "Cliente Um",
      items: [{ description: "Consultoria", quantity: "3", unitPriceCents: 10_000, discountCents: 500, totalCents: 29_500 }],
      totals: salesDocument.totals,
      installments: salesDocument.installments,
      notes: "Para o cliente",
    });
    const text = await extractPdfText(await buildQuotePdf(data, { name: "Empresa" }));
    expect(text).not.toContain("MARGEM BAIXA");
    expect(text).not.toContain("NOTA FISCAL INTERNA");
    expect(text).not.toContain("43,21");
  });

  it("da página pública usa empresa, cliente, itens e rodapé da resposta", () => {
    const view: PublicQuoteView = {
      seller: { name: "Loja Y", document: "12.345.678/0001-95", city: "Recife", state: "PE" },
      customer: { name: "João" },
      quote: {
        number: 9,
        status: "enviado",
        issueDate: "2026-12-01",
        validUntil: "2026-12-15",
        expiresAt: "2026-12-16T02:59:59.999Z",
        items: [{ description: "Peça", quantity: "1", unitPriceCents: 100, discountCents: 0, totalCents: 100 }],
        totals: { itemsCents: 100, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 100 },
        installments: [],
        terms: "Rodapé Y",
      },
      decision: null,
    };
    const { document, company: seller } = quotePdfFromPublicView(view);
    expect(document).toMatchObject({ number: 9, customerName: "João", validUntil: "2026-12-15" });
    expect(seller).toEqual({ name: "Loja Y", document: "12.345.678/0001-95", city: "Recife", state: "PE", footer: "Rodapé Y" });
  });
});
