import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ShoppingCart } from "lucide-react";

import { useWideLayout } from "@/components/ds/useWideLayout";
import { ReceiptDialog } from "@/components/pos/ReceiptDialog";
import { PosProductPicker, type ScaleLabelHit } from "@/components/pos/PosProductPicker";
import { quantityFromPriceLabel, type ScaleLabelFormat } from "@/components/pos/scale-label";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useAccess } from "@/features/access/useAccess";
import { useCatalogProducts } from "@/features/catalog/lookups";
import { IssueFromOriginButton } from "@/features/fiscal/issue/IssueFromOriginButton";
import { toCents } from "@/lib/money";
import { effectiveProductPrice } from "@/lib/product-pricing";
import { posService } from "@/services/pos.service";
import type { Product } from "@/types/sofia";

import { finalizeSale, posErrorInfo, type CardTransaction, type PosSale, type SaleItemInput, type SalePaymentInput, type Shift } from "./api";
import { CartPanel, type CartLine } from "./CartPanel";
import { useOffline } from "./connection-state";
import { formatCents, parseMoneyToCents } from "./format";
import { usePosCompanyId, useSalePreview, type ReceiptSource } from "./hooks";
import { posKeys } from "./keys";
import { connection } from "./offline/device";
import { estimateOfflineTotal } from "./offline/estimativa-offline";
import { PaymentDialog } from "./PaymentDialog";
import { EMPTY_SALE_DETAILS, saleDetailsBody, type SaleDetails } from "./sale-details";
import { SaleDetailsFields } from "./SaleDetailsFields";

export interface SaleScreenProps {
  terminalId: string;
  shift: Shift;
  /** Itens trazidos da aba Avançado (venda suspensa ou orçamento); a tela remonta com uma chave nova a cada vez. */
  initialLines?: Array<Omit<CartLine, "key">>;
  initialDiscountText?: string;
  /** Cliente, vendedor e observações trazidos do orçamento ou da venda suspensa (G-03). */
  initialDetails?: Partial<SaleDetails>;
  /** De onde veio o carrinho (G-04): orçamento (com "Não converter") ou venda suspensa. */
  origin?: SaleOrigin | null;
  /** Aviso ao abrir (G-13: o que a ponte do carrinho antigo não levou). */
  initialNotice?: string | null;
  /** Formato da etiqueta de balança da empresa (Configurações › Caixa); sem ele, o padrão do leitor. */
  scaleFormat?: ScaleLabelFormat;
  /**
   * Depois de gravar (online: o id da venda; na fila: `null`). `quoteId` só vem quando a venda é DO orçamento: o carrinho
   * continuou igual ao que veio dele (G-04). Esvaziado, trocado ou "Não converter" → `null`.
   */
  onSold?: (saleId: string | null, quoteId: string | null) => void;
}

export interface SaleOrigin {
  /** Id do orçamento (`null` = venda suspensa, sem vínculo a marcar). */
  quoteId: string | null;
  label: string;
}

type Done =
  | { kind: "online"; sale: PosSale; changeCents: number }
  | { kind: "fila"; clientSaleId: string; totalCents: number; changeCents: number };

/** FIX-F6-FINAL: de onde sai o comprovante da última venda. */
const receiptSourceOf = (done: Done): ReceiptSource => (done.kind === "online" ? { kind: "venda", saleId: done.sale.id } : { kind: "aparelho", clientSaleId: done.clientSaleId });

const DISCOUNT_OFFLINE_REASON = "Desconto manual só com internet.";
const DISCOUNT_INVALID_HINT = "Use vírgula: 5,50";
const DISCOUNT_INVALID_REASON = "Corrija o desconto antes do pagamento: use vírgula, por exemplo 5,50.";
const CATALOG_NOT_SAVED = "Este aparelho não conseguiu guardar o catálogo: a venda sem internet não vai funcionar nele.";
const OFFLINE_METHODS: ReadonlySet<SalePaymentInput["method"]> = new Set<SalePaymentInput["method"]>(["dinheiro", "pix"]);

/**
 * G-01: a venda só vai para a fila do aparelho se for só dinheiro/Pix, sem cobrança no cartão e sem desconto (ADR-0008 §2.7).
 * Devolve o motivo de ela ter de esperar a internet, ou `null` se pode ir para a fila.
 */
function onlineOnlyReason(payments: SalePaymentInput[], changeCents: number, discountCents: number, queueTotalCents: number): string | null {
  if (payments.some((payment) => payment.tefTransactionId)) {
    return "Sem conexão: a cobrança no cartão já foi aprovada. Não cobre de novo; tente finalizar de novo quando a internet voltar.";
  }
  if (payments.some((payment) => !OFFLINE_METHODS.has(payment.method))) {
    return "Sem conexão: sem internet só vale dinheiro e Pix. A venda não foi gravada; tente finalizar de novo quando a internet voltar.";
  }
  // Junção FIX-O8: o desconto só segura a venda se o pagamento foi feito pelo total COM ele. Se a internet caiu antes do pagamento,
  // o total já é o estimado sem desconto (o campo fica bloqueado e vazio) e a venda vai para a fila como na D7.
  const paidCents = payments.reduce((sum, payment) => sum + payment.amountCents, 0) - changeCents;
  if (discountCents > 0 && paidCents !== queueTotalCents) {
    return "Sem conexão: Desconto manual só com internet. A venda não foi gravada; tente finalizar de novo quando a internet voltar.";
  }
  return null;
}

/** Assinatura do carrinho (produto e quantidade, sem ordem): o vínculo com o orçamento vale só enquanto o carrinho é o dele. */
function cartSignature(lines: ReadonlyArray<{ productId: string; qtyMilli: number }>): string {
  return lines.map((line) => `${line.productId}:${line.qtyMilli}`).sort().join("|");
}

function newClientSaleId(): string {
  return globalThis.crypto.randomUUID();
}

let lineSeq = 0;
const nextKey = () => `linha-${++lineSeq}`;

/** Preço do catálogo em centavos (o servidor confere: preço diferente → 409 POS_PRODUCT_PRICE_MISMATCH). */
function priceCentsOf(product: Product): number {
  return toCents(effectiveProductPrice(product));
}

/**
 * F5-D7 — venda rápida só por teclado: **F2** busca, **Enter** adiciona pelo leitor, **F4** pagamento, **F8** tira o último item,
 * **F9** abre o
 * comprovante da última venda, **Esc** volta. A cada mudança do carrinho a tela pede a prévia ao servidor (`POST /api/pos/v2/sales/preview`) e mostra o que ele
 * devolveu; o navegador não soma preço × quantidade. A venda leva `deviceId` + `clientSaleId` (chave derivada
 * `pos-v2:<deviceId>:<clientSaleId>`, a mesma online e offline): a nova tentativa do mesmo carrinho nunca duplica.
 *
 * Sem internet (detectado, sem interruptor): com a venda offline ligada na empresa, a venda vai para a fila do aparelho (só
 * dinheiro e Pix, sem desconto); desligada, o carrinho fica na tela com o motivo. Cobrança no cartão aprovada nunca vai para a
 * fila nem se perde: o pagamento continua aberto com ela (G-01). Em 390 px o carrinho vira gaveta inferior.
 */
export function SaleScreen({ terminalId, shift, initialLines, initialDiscountText, initialDetails, origin = null, initialNotice = null, scaleFormat, onSold }: SaleScreenProps) {
  const { can } = useAccess();
  const canSell = can("pos", "create");
  const canViewProducts = can("products", "view");
  const offline = useOffline();
  const wide = useWideLayout();
  const client = useQueryClient();
  const companyId = usePosCompanyId();
  const catalog = useCatalogProducts({ enabled: canSell && canViewProducts });

  const [lines, setLines] = useState<CartLine[]>(() => (initialLines ?? []).map((line) => ({ ...line, key: nextKey() })));
  const [discountText, setDiscountText] = useState(initialDiscountText ?? "");
  const [clientSaleId, setClientSaleId] = useState(newClientSaleId);
  const [payOpen, setPayOpen] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [cartNotice, setCartNotice] = useState<string | null>(initialNotice);
  const [details, setDetails] = useState<SaleDetails>(() => ({ ...EMPTY_SALE_DETAILS, ...initialDetails }));
  const [link, setLink] = useState<(SaleOrigin & { signature: string }) | null>(() => (origin ? { ...origin, signature: cartSignature(initialLines ?? []) } : null));
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [showFiscal, setShowFiscal] = useState(false);
  const [receipt, setReceipt] = useState<ReceiptSource | null>(null);
  /** Cobranças no cartão deste carrinho (`cartRef` = `clientSaleId`): sobrevivem ao pagamento fechar e à rede cair (G-01). */
  const [charges, setCharges] = useState<CardTransaction[]>([]);
  const rememberCharge = (transaction: CardTransaction) =>
    setCharges((current) => [...current.filter((entry) => entry.id !== transaction.id), transaction]);
  const readerRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Vazio = sem desconto; texto que não é valor ("abc", "5.5", "10%") é ERRO e bloqueia o pagamento (G-09), nunca vira zero calado.
  const parsedDiscount = discountText.trim() === "" ? 0 : parseMoneyToCents(discountText);
  const discountInvalid = !offline && parsedDiscount === null;
  const discountCents = offline ? 0 : (parsedDiscount ?? 0);
  /** O desconto que a pessoa digitou, mesmo com a internet caída: a fila nunca recebe uma venda paga com desconto sem ele. */
  const typedDiscountCents = parsedDiscount ?? 0;
  const items: SaleItemInput[] = useMemo(
    () => lines.map((line) => ({ productId: line.productId, qtyMilli: line.qtyMilli, unitPriceCents: line.unitPriceCents, discountCents: 0 })),
    [lines],
  );
  const previewInput = useMemo(() => ({ terminalId, shiftId: shift.id, items, discountCents, ...(details.clientId ? { clientId: details.clientId } : {}) }), [terminalId, shift.id, items, discountCents, details.clientId]);
  const previewQuery = useSalePreview(previewInput, canSell && !offline);
  // A prévia que vale é a DESTE carrinho (a chave da consulta é o carrinho); sem ela e sem internet, o total é estimado.
  const preview = items.length > 0 ? (previewQuery.data ?? null) : null;
  const estimateCents = preview === null && offline ? estimateOfflineTotal(items) : null;
  const totalCents = preview?.totalCents ?? estimateCents;
  const previewFailure = previewQuery.isError && !offline ? posErrorInfo(previewQuery.error) : null;
  const previewError = previewFailure?.message ?? null;
  // R27: o cliente que o servidor recusou (órgão público) continua recusado neste aparelho se a internet cair em seguida.
  const [refusedBuyer, setRefusedBuyer] = useState<{ clientId: string; message: string } | null>(null);
  const refusedNow = previewFailure?.serverCode === "POS_PUBLIC_BUYER" ? previewFailure.message : null;
  const previewAccepted = previewQuery.isSuccess && !offline;
  useEffect(() => {
    if (details.clientId && refusedNow) setRefusedBuyer({ clientId: details.clientId, message: refusedNow });
    else if (previewAccepted) setRefusedBuyer(null);
  }, [details.clientId, refusedNow, previewAccepted]);
  const buyerBlock = refusedBuyer !== null && refusedBuyer.clientId === details.clientId ? refusedBuyer.message : null;

  // Guarda o catálogo vendável para a venda sem internet (vence em 12 h; D6). Só com internet: é o catálogo do servidor.
  const products = catalog.data;
  useEffect(() => {
    if (offline || !products || products.length === 0) return undefined;
    let alive = true;
    void posService.offline.saveCatalog(products.filter((product) => product.active).map((product) => ({
      id: product.id, name: product.name, sku: product.sku || null, gtin: product.skillFields?.ean ?? product.skillFields?.barcode ?? null,
      priceCents: priceCentsOf(product), unit: product.skillFields?.unit ?? null, tracksLots: false,
    }))).then(
      () => { if (alive) setDeviceNotice(null); },
      // G-11: cota do aparelho, modo privado… a venda sem internet não vai achar o catálogo: avisa agora, não na hora da venda.
      () => { if (alive) setDeviceNotice(CATALOG_NOT_SAVED); },
    );
    return () => { alive = false; };
  }, [products, offline]);

  // G-04: o vínculo com o orçamento só vale enquanto o carrinho é o que veio dele.
  const signature = cartSignature(lines);
  useEffect(() => {
    if (link && link.signature !== signature) setLink(null);
  }, [link, signature]);

  const dropOrigin = () => {
    setLink(null);
    setLines([]);
    setDiscountText("");
    setDetails(EMPTY_SALE_DETAILS);
    setCartNotice(null);
    readerRef.current?.focus();
  };

  const addProduct = (product: Product) => {
    setDone(null);
    setCartNotice(null);
    setLines((current) => {
      const found = current.find((line) => line.productId === product.id && !line.fixedQty);
      if (found) return current.map((line) => (line === found ? { ...line, qtyMilli: line.qtyMilli + 1000 } : line));
      return [...current, { key: nextKey(), productId: product.id, name: product.name, qtyMilli: 1000, unitPriceCents: priceCentsOf(product), labelCents: null, fixedQty: false }];
    });
  };

  const addScaleLabel = ({ product, label }: ScaleLabelHit) => {
    const unitPriceCents = priceCentsOf(product);
    const qtyMilli = label.kind === "peso" ? label.weightGrams : quantityFromPriceLabel(label.valueCents ?? 0, unitPriceCents);
    if (!qtyMilli) {
      setCartNotice(`Não foi possível ler a etiqueta de ${product.name}: confira o preço do quilo no cadastro.`);
      return;
    }
    setDone(null);
    setCartNotice(null);
    setLines((current) => [...current, { key: nextKey(), productId: product.id, name: product.name, qtyMilli, unitPriceCents, labelCents: label.valueCents, fixedQty: true }]);
  };

  const changeQty = (key: string, deltaMilli: number) => setLines((current) => current.flatMap((line) => {
    if (line.key !== key) return [line];
    const qtyMilli = line.qtyMilli + deltaMilli;
    return qtyMilli <= 0 ? [] : [{ ...line, qtyMilli }];
  }));
  const removeLine = (key: string) => setLines((current) => current.filter((line) => line.key !== key));

  const payDisabledReason = lines.length === 0
    ? "Ponha um produto no carrinho."
    : buyerBlock !== null && offline
      ? buyerBlock
    : discountInvalid
      ? DISCOUNT_INVALID_REASON
      : totalCents === null
        ? (previewQuery.isFetching ? "Aguarde o total do servidor." : "Sem o total do servidor: confira o aviso acima.")
        : previewQuery.data?.lines.some((line) => !line.available) && !offline
          ? "Há item sem saldo no estoque: tire o item ou ajuste a quantidade."
          : null;

  const openPayment = () => {
    if (payDisabledReason !== null || !canSell) return;
    setPayError(null);
    setPayOpen(true);
  };

  // Atalhos do caixa (o diálogo de pagamento cuida do próprio Enter e do Esc).
  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyHandler.current = (event: KeyboardEvent) => {
    if (payOpen || receipt) return;
    if (event.key === "F9") {
      if (!done) return;
      event.preventDefault();
      setReceipt(receiptSourceOf(done));
    } else if (event.key === "F2") {
      event.preventDefault();
      searchRef.current?.focus();
    } else if (event.key === "F4") {
      event.preventDefault();
      openPayment();
    } else if (event.key === "F8") {
      event.preventDefault();
      setLines((current) => current.slice(0, -1));
    } else if (event.key === "Escape") {
      readerRef.current?.focus();
    }
  };
  useEffect(() => {
    if (!canSell) return undefined;
    const listener = (event: KeyboardEvent) => keyHandler.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [canSell]);

  const finishCart = (result: Done) => {
    setDone(result);
    setShowFiscal(false);
    setLines([]);
    setDiscountText("");
    setDetails(EMPTY_SALE_DETAILS);
    setClientSaleId(newClientSaleId());
    setCharges([]);
    setPayOpen(false);
    setCartOpen(false);
    // O caixa volta ao leitor para a próxima venda (o pagamento não devolve o foco ao campo de onde foi aberto).
    readerRef.current?.focus();
    const quoteId = link?.quoteId ?? null;
    setLink(null);
    void client.invalidateQueries({ queryKey: posKeys.all(companyId) });
    onSold?.(result.kind === "online" ? result.sale.id : null, quoteId);
  };

  /**
   * Só chega aqui o que `onlineOnlyReason` liberou: dinheiro/Pix, sem cobrança no cartão e SEM desconto digitado. Por isso o
   * desconto da fila é zero de verdade (não um desconto apagado depois de a pessoa ter pago o total com desconto).
   */
  const enqueueOffline = async (payments: SalePaymentInput[], changeCents: number) => {
    await posService.offline.enqueue({
      clientSaleId,
      items: lines.map((line) => ({ productId: line.productId, name: line.name, qtyMilli: line.qtyMilli, unitPriceCents: line.unitPriceCents, discountCents: 0 })),
      discountCents: 0,
      payments: payments.map((payment) => ({ method: payment.method, amountCents: payment.amountCents })),
      changeCents,
      ...saleDetailsBody(details),
    });
    finishCart({ kind: "fila", clientSaleId, totalCents: totalCents ?? 0, changeCents });
  };

  const confirm = async (payments: SalePaymentInput[], changeCents: number) => {
    if (submitting) return;
    setSubmitting(true);
    setPayError(null);
    try {
      if (connection.isOffline()) {
        const blocked = onlineOnlyReason(payments, changeCents, typedDiscountCents, estimateOfflineTotal(items));
        if (blocked) {
          setPayError(blocked);
          return;
        }
        await enqueueOffline(payments, changeCents);
        return;
      }
      const deviceId = await posService.offline.deviceId();
      try {
        const { sale } = await finalizeSale({ deviceId, clientSaleId, terminalId, shiftId: shift.id, items, discountCents, payments, changeCents, ...saleDetailsBody(details) });
        finishCart({ kind: "online", sale, changeCents });
      } catch (failure) {
        const info = posErrorInfo(failure);
        // Rede caiu no envio: a MESMA venda (mesmo clientSaleId) vai para a fila só se for dinheiro/Pix sem desconto e sem cartão;
        // o servidor responde "replayed" se a primeira tentativa já tinha chegado. Com cobrança aprovada ou desconto (G-01), o
        // pagamento fica aberto com a cobrança e a próxima tentativa reenvia a mesma venda com a mesma cobrança.
        if (info.network) {
          const blocked = onlineOnlyReason(payments, changeCents, typedDiscountCents, estimateOfflineTotal(items));
          if (blocked) {
            setPayError(blocked);
            return;
          }
          await enqueueOffline(payments, changeCents);
          return;
        }
        setPayError(info.message);
      }
    } catch (failure) {
      const info = posErrorInfo(failure);
      setPayError(info.message);
      // A venda não pode ir para a fila (offline desligada, limite…): o pagamento fecha e o carrinho fica na tela com o motivo; a
      // mesma chave (clientSaleId) é usada na próxima tentativa. (Com cartão aprovado nada chega aqui: G-01 segura antes.)
      if (info.serverCode?.startsWith("POS_OFFLINE_")) setPayOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  if (!canSell) {
    return <p className="rounded-md border p-4 text-sm text-muted-foreground">Seu perfil não registra vendas no caixa.</p>;
  }

  // FIX-F6-FINAL: a recusa fica junto do carrinho; no celular a gaveta aberta cobria o aviso solto no fim da página.
  const refusal = payError && !payOpen ? <p role="alert" className="text-sm text-destructive">{payError}</p> : null;
  const cart = (
    <CartPanel
      lines={lines}
      preview={preview}
      previewLoading={previewQuery.isFetching}
      previewError={previewError}
      estimateCents={estimateCents}
      discountText={offline ? "" : discountText}
      discountBlockedReason={offline ? DISCOUNT_OFFLINE_REASON : null}
      discountError={discountInvalid ? DISCOUNT_INVALID_HINT : null}
      onDiscountChange={setDiscountText}
      onIncrease={(key) => changeQty(key, 1000)}
      onDecrease={(key) => changeQty(key, -1000)}
      onRemove={removeLine}
      onPay={openPayment}
      payDisabledReason={payDisabledReason}
    />
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_24rem]">
      <section aria-label="Produtos do caixa" className="space-y-3">
        <p className="text-xs text-muted-foreground">Atalhos: F2 busca · Enter adiciona pelo leitor · F4 pagamento · F8 tira o último item · F9 comprovante da última venda · Esc volta ao leitor.</p>
        {canViewProducts ? (
          <PosProductPicker enabled onAdd={addProduct} onScaleLabel={addScaleLabel} scaleFormat={scaleFormat} readerRef={readerRef} searchRef={searchRef} />
        ) : (
          <p className="text-sm text-muted-foreground">Seu perfil não vê o catálogo de produtos: peça acesso para vender pelo leitor.</p>
        )}
        {link ? (
          <section aria-label="Origem da venda" className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-2 text-sm">
            <p className="flex-1">{`${link.label}: o carrinho veio daqui.${link.quoteId ? " Vendido como está, o orçamento fica convertido nesta venda." : ""}`}</p>
            {link.quoteId ? <Button type="button" size="sm" variant="outline" onClick={dropOrigin}>Não converter</Button> : null}
          </section>
        ) : null}
        {cartNotice ? <p role="alert" className="text-sm text-destructive">{cartNotice}</p> : null}
        {deviceNotice ? <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">{deviceNotice}</p> : null}
        <SaleDetailsFields value={details} onChange={setDetails} />
        {done ? <SaleDone done={done} showFiscal={showFiscal} onShowFiscal={() => setShowFiscal(true)} onReceipt={() => setReceipt(receiptSourceOf(done))} /> : null}
      </section>

      {wide ? (
        <section aria-label="Carrinho" className="space-y-3 rounded-lg border p-3">
          <h2 className="flex items-center gap-2 text-base font-semibold"><ShoppingCart className="h-4 w-4" aria-hidden="true" /> Carrinho</h2>
          {refusal}
          {cart}
        </section>
      ) : (
        <>
          <Button type="button" className="fixed inset-x-3 bottom-3 z-40 h-14 text-base shadow-lg" onClick={() => setCartOpen(true)}>
            <ShoppingCart className="mr-2 h-5 w-5" aria-hidden="true" />
            {`Ver carrinho (${lines.length} ${lines.length === 1 ? "item" : "itens"})${totalCents !== null && lines.length > 0 ? ` · ${formatCents(totalCents)}` : ""}`}
          </Button>
          <Sheet open={cartOpen} onOpenChange={setCartOpen}>
            <SheetContent side="bottom" className="max-h-[85dvh] overflow-y-auto">
              <SheetHeader>
                <SheetTitle>Carrinho</SheetTitle>
                <SheetDescription>O total é o que o servidor calculou para estes itens.</SheetDescription>
              </SheetHeader>
              {refusal}
              {cart}
            </SheetContent>
          </Sheet>
        </>
      )}

      {payOpen ? (
        <PaymentDialog
          open
          onOpenChange={(value) => { if (!value) { setPayOpen(false); readerRef.current?.focus(); } }}
          totalCents={totalCents}
          estimated={preview === null}
          offline={offline}
          terminalId={terminalId}
          shiftId={shift.id}
          cartRef={clientSaleId}
          submitting={submitting}
          error={payError}
          charges={charges}
          onChargeChange={rememberCharge}
          onConfirm={(payments, changeCents) => void confirm(payments, changeCents)}
        />
      ) : null}
      {receipt ? <ReceiptDialog source={receipt} onClose={() => { setReceipt(null); readerRef.current?.focus(); }} /> : null}
      {!wide && !cartOpen ? refusal : null}
    </div>
  );
}

function SaleDone({ done, showFiscal, onShowFiscal, onReceipt }: { done: Done; showFiscal: boolean; onShowFiscal: () => void; onReceipt: () => void }) {
  const receiptButton = <Button type="button" size="sm" variant="outline" onClick={onReceipt}>Ver comprovante (F9)</Button>;
  if (done.kind === "fila") {
    return (
      <div role="status" aria-label="Venda concluída" className="space-y-1 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
        <p className="font-medium">Venda guardada na fila deste aparelho.</p>
        <p>Ela vai para o servidor quando a internet voltar; acompanhe em Pendências.</p>
        {done.changeCents > 0 ? <p className="font-semibold">{`Troco: ${formatCents(done.changeCents)}`}</p> : null}
        {receiptButton}
      </div>
    );
  }
  return (
    <div role="status" aria-label="Venda concluída" className="space-y-2 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-950 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-100">
      <p className="font-medium">{`Venda concluída: ${formatCents(done.sale.totalCents)}`}</p>
      {done.changeCents > 0 ? <p className="font-semibold">{`Troco: ${formatCents(done.changeCents)}`}</p> : null}
      {receiptButton}
      {done.sale.fiscal.canIssue ? (
        showFiscal ? (
          <IssueFromOriginButton origin={{ kind: "pdv", posSaleId: done.sale.id }} type="nfce" label="Emitir NFC-e" allowedTypes={["nfce", "nfe"]} />
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={onShowFiscal}>Nota fiscal desta venda</Button>
        )
      ) : (
        <p className="text-xs text-muted-foreground">{done.sale.fiscal.reason ?? "A NFC-e desta venda ainda não está disponível."}</p>
      )}
    </div>
  );
}
