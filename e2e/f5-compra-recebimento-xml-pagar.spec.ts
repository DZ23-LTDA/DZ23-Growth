import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F5_ENABLED,
  F5_SKIP_REASON,
  closeActors,
  control,
  dbSelect,
  expectCleanLogs,
  formatCents,
  grid,
  isoDay,
  newCompany,
  openActor,
  openRoute,
  saveEvidence,
  startTraces,
  type F5Company,
} from "./helpers/f5-aceite";
import { cnpjWithCheckDigits, createLocation, createProduct, createSupplier, gtin13, setApprovalRule } from "./helpers/f5-cadastros";
import { registerEstablishment } from "./helpers/f4-fiscal-setup";

/**
 * F5-J2 passo 1 — "Compra/recebimento → estoque → custo → contas a pagar" (GOAL §11), tudo local e de verdade.
 *
 * A dona cadastra pela tela o estabelecimento, o depósito D1, os produtos (P1 com GTIN; P2 comprado em "CX com 12"), o fornecedor e a
 * alçada (a partir de R$ 1.000,00 quem criou não aprova). O comprador cria o pedido (P1 10 un a R$ 100,00; P2 2 CX a R$ 60,00;
 * frete R$ 20,00; 2 parcelas 30/60 dias) e o envia — e não vê "Aprovar pedido". A dona aprova pela prévia. A NF-e do fornecedor
 * (SINTÉTICA, com o frete no total) chega às "Notas para dar entrada"; o comprador dá entrada por XML: P1 casa pelo GTIN, P2 pelo
 * item do pedido com fator 12 (vínculo salvo); a prévia mostra o custo médio novo e "conta a pagar será criada"; confirmar.
 *
 * Valores fechados (centavos; rateio do frete pelo valor líquido de cada item, `allocatePurchaseCosts` + `allocateProportionally`,
 * maior resto): frete 2000 × 100000/112000 = 1785,71 e 2000 × 12000/112000 = 214,29 → 1785 + 214 = 1999, o centavo que sobra vai a P1
 * (maior resto) → **P1 = 101 786** (10,000 un; custo médio R$ 101,7860) e **P2 = 12 214** (24,000 un; custo médio R$ 5,0892 =
 * 12 214 ÷ 24 com 4 casas, meio-par). Total da entrada = vNF = **114 000**; conta a pagar 114 000 em 2 parcelas de **57 000**.
 */
const P1 = { name: "Parafuso inox P1 SINTETICO", sku: "P1-PARAF-J2", price: "150,00", ncm: "73181500", gtin: gtin13("789000000101") };
const P2 = { name: "Copo descartavel P2 SINTETICO", sku: "P2-COPO-CX12-J2", price: "8,00", ncm: "39241000" };
const SUPPLIER = { name: "Fornecedor Compras J2 SINTETICO Ltda", cnpj: cnpjWithCheckDigits("112223330001") };
const P1_COST_CENTS = 101_786;
const P2_COST_CENTS = 12_214;
const TOTAL_CENTS = 114_000;

/** Chave de acesso de 44 dígitos com o dígito verificador (módulo 11, pesos 2 a 9). */
function accessKeyFor(cnpj: string, number: number): string {
  // cUF 35 + AAMM + CNPJ + modelo 55 + série 001 + nNF (9) + tpEmis 1 + cNF (8) = 43 dígitos, mais o verificador.
  const aamm = `${isoDay(0).slice(2, 4)}${isoDay(0).slice(5, 7)}`;
  const body = `35${aamm}${cnpj}55001${String(number).padStart(9, "0")}1${String(number).padStart(8, "0")}`;
  let weight = 2;
  let sum = 0;
  for (let index = body.length - 1; index >= 0; index -= 1) {
    sum += Number(body[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const rest = sum % 11;
  return `${body}${rest < 2 ? 0 : 11 - rest}`;
}

/** NF-e de entrada SINTÉTICA: P1 pelo GTIN (UN), P2 pelo código do fornecedor (= SKU) em CX, frete R$ 20,00 só no total. */
function supplierInvoiceXml(accessKey: string, number: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe${accessKey}" versao="4.00">
<ide><cUF>35</cUF><mod>55</mod><serie>1</serie><nNF>${number}</nNF><dhEmi>${isoDay(0)}T10:00:00-03:00</dhEmi><tpAmb>1</tpAmb></ide>
<emit><CNPJ>${SUPPLIER.cnpj}</CNPJ><xNome>${SUPPLIER.name}</xNome></emit>
<det nItem="1"><prod><cProd>FORN-PARAF-01</cProd><cEAN>${P1.gtin}</cEAN><xProd>Parafuso inox SINTETICO</xProd><NCM>${P1.ncm}</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>10.0000</qCom><vUnCom>100.0000000000</vUnCom><vProd>1000.00</vProd></prod>
<imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><vICMS>0.00</vICMS></ICMS00></ICMS></imposto></det>
<det nItem="2"><prod><cProd>${P2.sku}</cProd><cEAN>SEM GTIN</cEAN><xProd>Copo descartavel caixa com 12 SINTETICO</xProd><NCM>${P2.ncm}</NCM><CFOP>5102</CFOP><uCom>CX</uCom><qCom>2.0000</qCom><vUnCom>60.0000000000</vUnCom><vProd>120.00</vProd></prod>
<imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><vICMS>0.00</vICMS></ICMS00></ICMS></imposto></det>
<total><ICMSTot><vProd>1120.00</vProd><vFrete>20.00</vFrete><vSeg>0.00</vSeg><vDesc>0.00</vDesc><vOutro>0.00</vOutro><vIPI>0.00</vIPI><vST>0.00</vST><vNF>1140.00</vNF></ICMSTot></total>
<infAdic><infCpl>XML SINTETICO de teste (F5-J2): compra de 2 produtos com frete no total.</infCpl></infAdic>
</infNFe></NFe></nfeProc>`;
}

async function balanceOf(page: Page, company: F5Company, sku: string) {
  const rows = await dbSelect<{ qty: string; value: string }>(page, company,
    `SELECT stock.stock::text AS qty, stock.stock_value_cents::text AS value
       FROM public.inventory_item_stock AS stock JOIN public.catalog_items AS item ON item.id = stock.product_id
      WHERE lower(item.sku) = lower($1)`, [sku]);
  return rows[0] ?? null;
}

test.describe("F5-J2 compra → recebimento por XML → estoque → custo → contas a pagar", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("pedido acima da alçada aprovado pela dona, entrada por XML com custo rateado e uma conta a pagar com as parcelas", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "compra", testInfo, ["comprador"]);
    const dono = await openActor(browser, testInfo, company, "dono");
    const comprador = await openActor(browser, testInfo, company, "comprador");
    await startTraces([dono, comprador], testInfo);
    const owner = dono.page;
    const buyer = comprador.page;

    await test.step("dona: estabelecimento, depósito D1, produtos, fornecedor e alçada (a partir de R$ 1.000,00)", async () => {
      await registerEstablishment(owner, { name: "Matriz SINTETICO", cnpj: company.cnpj });
      await createLocation(owner, { name: "Depósito D1 SINTETICO", code: "D1", defaultForSales: true });
      await createProduct(owner, P1);
      await createProduct(owner, P2);
      await createSupplier(owner, SUPPLIER);
      await setApprovalRule(owner, "1.000,00");
    });

    let orderNumber = "";
    await test.step("comprador cria o pedido (2 itens, CX com 12, frete, 2 parcelas) e envia; não vê \"Aprovar pedido\"", async () => {
      await openRoute(buyer, "/dashboard/compras");
      await buyer.getByRole("button", { name: "Novo pedido" }).first().click();
      const panel = buyer.getByRole("dialog", { name: "Novo pedido" });
      await panel.getByLabel("Fornecedor").selectOption({ label: SUPPLIER.name });
      await panel.getByLabel("Depósito que vai receber").selectOption({ label: "Depósito D1 SINTETICO" });
      await panel.getByLabel("Produto").first().selectOption({ label: P1.name });
      await panel.getByLabel("Quantidade").first().fill("10");
      await panel.getByLabel("Unidade de compra").first().fill("UN");
      await panel.getByLabel("Fator (CX com quantas unidades?)").first().fill("1");
      await panel.getByLabel("Preço unitário").first().fill("100,00");
      await panel.getByRole("button", { name: "Adicionar item" }).click();
      await panel.getByLabel("Produto").nth(1).selectOption({ label: P2.name });
      await panel.getByLabel("Quantidade").nth(1).fill("2");
      await panel.getByLabel("Unidade de compra").nth(1).fill("CX");
      await panel.getByLabel("Fator (CX com quantas unidades?)").nth(1).fill("12");
      await panel.getByLabel("Preço unitário").nth(1).fill("60,00");
      await panel.getByLabel("Frete", { exact: true }).fill("20,00");
      for (const [index, days] of ["30", "60"].entries()) {
        await panel.getByRole("button", { name: "Adicionar parcela" }).click();
        await panel.getByLabel(`Prazo da parcela ${index + 1} (dias)`).fill(days);
        await panel.getByLabel(`Percentual da parcela ${index + 1}`).fill("50");
      }
      await panel.getByRole("button", { name: "Salvar rascunho" }).click();
      await expect(buyer.getByText("Pedido criado em rascunho.")).toBeVisible();
      const detail = buyer.getByRole("dialog", { name: /^Pedido PC-\d+$/u });
      await expect(detail).toBeVisible();
      orderNumber = /PC-\d+/u.exec(await detail.getByRole("heading", { name: /^Pedido PC-\d+$/u }).first().innerText())![0]!;
      await expect(detail.locator("dl").filter({ hasText: "Total do pedido" })).toContainText(formatCents(TOTAL_CENTS));
      await expect(detail).toContainText("CX = 12 UN");
      await detail.getByRole("button", { name: "Enviar para aprovação" }).click();
      await expect(buyer.getByText("Pedido enviado para aprovação.")).toBeVisible();
      await expect(detail.getByRole("button", { name: "Aprovar pedido" })).toHaveCount(0);
    });

    await test.step("dona aprova pela prévia (o pedido está acima da alçada; quem criou não aprova)", async () => {
      await openRoute(owner, "/dashboard/compras");
      await owner.getByRole("button", { name: `Abrir o pedido ${orderNumber}` }).click();
      const detail = owner.getByRole("dialog", { name: `Pedido ${orderNumber}` });
      await detail.getByRole("button", { name: "Aprovar pedido" }).click();
      const approve = owner.getByRole("dialog", { name: `Aprovar o pedido ${orderNumber}` });
      await expect(approve).toContainText(formatCents(TOTAL_CENTS));
      await approve.getByRole("button", { name: "Aprovar pedido" }).click();
      await expect(owner.getByText("Pedido aprovado.")).toBeVisible();
    });

    const invoiceNumber = 4021;
    const accessKey = accessKeyFor(SUPPLIER.cnpj, invoiceNumber);
    await test.step("a NF-e do fornecedor (SINTÉTICA, autorizada, com ciência) chega às notas da empresa", async () => {
      await control(owner, "/nota-recebida", {
        company: company.key, accessKey, xml: supplierInvoiceXml(accessKey, invoiceNumber), issuerCnpj: SUPPLIER.cnpj, issuerName: SUPPLIER.name,
        totalCents: TOTAL_CENTS, issuedAt: `${isoDay(0)}T13:00:00.000Z`,
      });
    });

    // Uma segunda aba do comprador, com a lista carregada ANTES da entrada: depois da entrada ela ainda oferece a nota.
    const staleTab = await comprador.context.newPage();
    await test.step("comprador: a nota aparece em \"Notas para dar entrada\"", async () => {
      for (const tab of [buyer, staleTab]) {
        await openRoute(tab, "/dashboard/compras?aba=notas");
        await expect(tab.getByRole("button", { name: `Dar entrada na nota de ${SUPPLIER.name}` })).toBeVisible();
      }
    });

    await test.step("entrada por XML: P1 pelo GTIN, P2 pelo pedido com fator 12 (vínculo salvo), prévia com custo médio e conta a pagar", async () => {
      await buyer.getByRole("button", { name: `Dar entrada na nota de ${SUPPLIER.name}` }).click();
      const wizard = buyer.getByRole("dialog", { name: "Dar entrada pela nota do fornecedor" });
      await wizard.getByLabel("Depósito que vai receber").selectOption({ label: "Depósito D1 SINTETICO" });
      await wizard.getByLabel("Pedido de compra (opcional)").selectOption({ label: `${orderNumber} — ${formatCents(TOTAL_CENTS)}` });
      await wizard.getByRole("button", { name: "Continuar" }).click();
      const items = wizard.getByRole("list", { name: "Itens da nota" }).getByRole("listitem");
      await expect(items).toHaveCount(2);
      await expect(items.nth(0)).toContainText("Código de barras (GTIN)");
      await expect(wizard.getByLabel("Produto do item 1")).toHaveValue(/[0-9a-f-]{36}/u);
      await expect(wizard.getByLabel("Fator de conversão do item 2")).toHaveValue("12");
      await expect(items.nth(1)).toContainText("CX = 12 UN — entram 24 UN");
      await items.nth(1).getByLabel("Salvar este vínculo para as próximas notas deste fornecedor").check();
      await wizard.getByRole("button", { name: "Ver o efeito no estoque" }).click();
      const preview = wizard.getByRole("region", { name: "Prévia da entrada" });
      await expect(preview).toContainText("Será criada a conta a pagar desta compra");
      const effect = grid(preview, "Efeito no estoque");
      await expect(effect.rows.filter({ hasText: P1.name })).toContainText("R$ 101,7860");
      await expect(effect.rows.filter({ hasText: P2.name })).toContainText("R$ 5,0892");
      await expect(preview).toContainText(formatCents(TOTAL_CENTS));
      await wizard.getByRole("button", { name: "Confirmar entrada no estoque" }).click();
      const confirm = buyer.getByRole("dialog", { name: "Confirmar a entrada da nota" });
      await confirm.getByRole("button", { name: "Confirmar", exact: true }).click();
      await expect(buyer.getByText("Entrada confirmada no estoque.")).toBeVisible();
      const result = wizard.getByRole("region", { name: "Resultado da entrada" });
      await expect(result).toContainText(`${P1.name}: entraram 10 · custo médio real R$ 101,7860`);
      await expect(result).toContainText(`${P2.name}: entraram 24 · custo médio real R$ 5,0892`);
      await expect(result).toContainText("A conta a pagar está ligada a este recebimento.");
    });

    await test.step("saldo P1 10,000 e P2 24,000 com os custos rateados (centavos fechados)", async () => {
      expect(await balanceOf(owner, company, P1.sku)).toEqual({ qty: "10.000", value: String(P1_COST_CENTS) });
      expect(await balanceOf(owner, company, P2.sku)).toEqual({ qty: "24.000", value: String(P2_COST_CENTS) });
      await openRoute(owner, "/dashboard/estoque?aba=saldos");
      const balances = grid(owner, "Saldos");
      await expect(balances.rows.filter({ hasText: P1.name })).toContainText(formatCents(P1_COST_CENTS));
      await expect(balances.rows.filter({ hasText: P2.name })).toContainText(formatCents(P2_COST_CENTS));
    });

    await test.step("pedido \"Recebido\"; uma conta a pagar com as 2 parcelas da condição; a nota da F4 \"já virou conta\"", async () => {
      await openRoute(owner, "/dashboard/compras");
      await owner.getByRole("button", { name: `Abrir o pedido ${orderNumber}` }).click();
      await expect(owner.getByRole("dialog", { name: `Pedido ${orderNumber}` })).toContainText("Recebido");
      const payables = await dbSelect<{ document_id: string; total: string; parcels: string }>(owner, company,
        `SELECT document.id::text AS document_id, document.total_cents::text AS total,
                string_agg(installment.amount_cents::text, ',' ORDER BY installment.number) AS parcels
           FROM public.purchase_receipts AS receipt
           JOIN public.fin_documents AS document ON document.id = receipt.payable_document_id
           JOIN public.fin_installments AS installment ON installment.document_id = document.id
          GROUP BY document.id, document.total_cents`);
      expect(payables).toEqual([{ document_id: expect.any(String), total: String(TOTAL_CENTS), parcels: "57000,57000" }]);
      const all = await dbSelect<{ count: string }>(owner, company, "SELECT count(*)::text AS count FROM public.fin_documents");
      expect(all[0]!.count, "uma conta só na empresa (a da entrada)").toBe("1");
      await openRoute(owner, "/dashboard/fiscal?aba=recebidas");
      await expect(owner.getByRole("link", { name: `Ver conta a pagar — ${SUPPLIER.name}` })).toBeVisible();
    });

    await test.step("dar entrada de novo (aba aberta antes) → \"esta nota já deu entrada\"", async () => {
      await staleTab.getByRole("button", { name: `Dar entrada na nota de ${SUPPLIER.name}` }).click();
      const wizard = staleTab.getByRole("dialog", { name: "Dar entrada pela nota do fornecedor" });
      await expect(wizard).toContainText("Esta nota já deu entrada.");
      await expect(wizard.getByRole("button", { name: "Continuar" })).toHaveCount(0);
      await staleTab.close();
      const receipts = await dbSelect<{ count: string }>(owner, company, "SELECT count(*)::text AS count FROM public.purchase_receipts WHERE status = 'confirmado' OR confirmed_at IS NOT NULL");
      expect(receipts[0]!.count).toBe("1");
    });

    const logs = await expectCleanLogs(owner, company);
    const closed = await closeActors([dono, comprador], testInfo, company, "compra");
    await saveEvidence(testInfo, "compra-recebimento-xml-pagar", closed.files, {
      pedido: orderNumber, P1: { qtyMilli: 10_000, custoCentavos: P1_COST_CENTS, custoMedio: "R$ 101,7860" },
      P2: { qtyMilli: 24_000, custoCentavos: P2_COST_CENTS, custoMedio: "R$ 5,0892" }, contaAPagar: { totalCentavos: TOTAL_CENTS, parcelas: [57_000, 57_000] },
      logs: { linhas: logs.secrets.linhas }, ...closed.summary,
    });
  });
});
