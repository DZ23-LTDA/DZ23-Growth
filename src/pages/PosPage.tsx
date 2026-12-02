import { useMemo, useRef, useState } from "react";
import { cartTotals, formatBRL } from "@/lib/money";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { Link } from "react-router";
import { toast } from "sonner";
import {
  Minus, Plus, Trash2, ShoppingCart, Receipt, ArrowDownLeft, ArrowUpRight,
  WifiOff, Ban, Eye, LayoutDashboard, History as HistoryIcon, ScanLine,
  Plug,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  usePosRegister, usePosSales, usePosMovements, usePosDashboard,
  usePosOfflineMode, usePosExpectedCash,
  useSetOfflineMode, useSyncOffline,
  useOpenRegister, useCloseRegister, useReopenRegister,
  useCashMovement, useFinalizeSale, useCancelSale,
} from "@/services/hooks/usePos";
import { useCatalogProducts } from "@/features/catalog/lookups";
import { usePartyClients } from "@/features/parties/lookups";
import { effectiveProductPrice } from "@/lib/product-pricing";
import type { CashMovement, PaymentMethod, SaleItem, Sale } from "@/services/pos.service";
import { ReceiptDialog } from "@/components/pos/ReceiptDialog";
import { METHOD_LABEL } from "@/components/pos/receiptText";
import { FiscalIssueDialog } from "@/components/pos/FiscalIssueDialog";
import { useFiscalDocuments, useFiscalReadiness } from "@/services/hooks/useFiscal";
import { PosAdvancedTab } from "@/components/pos/PosAdvancedTab";
import { usePosAdvancedActions } from "@/services/hooks/usePosAdvanced";
import { reservationsService } from "@/services/reservations.service";
import { usePageTitle } from "@/hooks/usePageTitle";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useTenant } from "@/hooks/useTenant";
import { runtime } from "@/config/runtime";
import { ModuleOffGate } from "@/features/modules/ModuleOffGate";
import type { Product } from "@/types/sofia";
import { diasDepoisLocal } from "@/lib/date-br";
import { useAccess } from "@/features/access/useAccess";
import { posRegisterAccess } from "./pos-register-access";

const METHODS = Object.keys(METHOD_LABEL) as PaymentMethod[];
const fmt = (n: number) => formatBRL(n);

export function PosSalesMobileList({ sales, customerName, onView, onCancel }: {
  sales: Sale[];
  customerName: (sale: Sale) => string;
  onView: (sale: Sale) => void;
  onCancel?: (sale: Sale) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="pos-sales-mobile-list">
      {sales.map((sale) => (
        <article key={sale.id} className={`rounded-lg border bg-card p-4 ${sale.status === "cancelada" ? "opacity-60" : ""}`}>
          <div className="flex items-start justify-between gap-3">
            <div><p className="font-medium">{customerName(sale)}</p><p className="text-xs text-muted-foreground">{new Date(sale.createdAt).toLocaleTimeString("pt-BR")} · {sale.items.reduce((total, item) => total + item.quantity, 0)} item(ns)</p></div>
            <p className="font-semibold">{fmt(sale.total)}</p>
          </div>
          <div className="mt-3 flex flex-wrap gap-1">
            {sale.payments.map((payment, index) => <Badge key={index} variant="outline">{METHOD_LABEL[payment.method]}</Badge>)}
            <Badge variant={sale.status === "cancelada" ? "destructive" : "secondary"}>{sale.status === "cancelada" ? "Cancelada" : "Concluída"}</Badge>
            {!sale.synced && <Badge variant="outline">Aguardando sincronização</Badge>}
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Button size="sm" variant="outline" onClick={() => onView(sale)}><Eye className="mr-1 h-4 w-4" />Ver comprovante</Button>
            {onCancel ? <Button size="sm" variant="outline" disabled={sale.status !== "concluida"} onClick={() => onCancel(sale)}><Ban className="mr-1 h-4 w-4 text-destructive" />Cancelar venda</Button> : null}
          </div>
        </article>
      ))}
    </div>
  );
}

export function PosCashMovementsMobileList({ movements }: { movements: CashMovement[] }) {
  return (
    <div className="space-y-3 md:hidden" data-testid="pos-cash-movements-mobile-list">
      {movements.map((movement) => (
        <article key={movement.id} className="rounded-lg border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div><Badge variant={movement.type === "sangria" ? "destructive" : "secondary"}>{movement.type === "sangria" ? "Retirada" : "Suprimento"}</Badge><p className="mt-2 text-xs text-muted-foreground">{new Date(movement.createdAt).toLocaleTimeString("pt-BR")}</p></div>
            <p className={`font-semibold ${movement.type === "sangria" ? "text-rose-700" : "text-emerald-700"}`}>{movement.type === "sangria" ? "-" : "+"} {fmt(movement.amount)}</p>
          </div>
          <p className="mt-3 text-sm text-muted-foreground">{movement.reason ?? "Sem observação"}</p>
        </article>
      ))}
    </div>
  );
}

/** F1-FIX16: com o módulo PDV desligado na empresa, o servidor nega o caixa; a tela não é oferecida. */
export function PosPage() {
  return (
    <ModuleOffGate moduleId="pos">
      <PosScreen />
    </ModuleOffGate>
  );
}

function PosScreen() {
  usePageTitle("PDV");
  const { tenant } = useTenant();
  const companyName = tenant.company.name || tenant.company.branding.brandName || "Empresa";

  // F1-B7: o caixa atual decide o estado da tela. Enquanto ele não chega (ou se o servidor falha),
  // a tela NÃO mostra "Abrir caixa": abrir um segundo caixa por engano seria pior que esperar.
  const { can } = useAccess();
  const registerQuery = usePosRegister();
  const { data: register } = registerQuery;
  const { data: sales = [] } = usePosSales();
  const { data: movements = [] } = usePosMovements();
  // F2-I4: o caixa vende pelo catálogo novo (item ou variação, F2-F1) e escolhe o cliente no
  // cadastro de pessoas; os recursos antigos `products`/`contacts` respondem 410 depois da I3.
  const { data: products = [] } = useCatalogProducts({ enabled: can("products", "view") });
  const { data: contacts = [] } = usePartyClients("customer", { enabled: can("customers", "view") });
  const { data: offlineMode = false } = usePosOfflineMode();
  const { data: expectedCash = 0 } = usePosExpectedCash();
  const { data: dashboard } = usePosDashboard();

  const openM = useOpenRegister();
  const closeM = useCloseRegister();
  const reopenM = useReopenRegister();
  const movementM = useCashMovement();
  // F2-FIX5: cancelar venda pede pos.edit e sangria/suprimento pos.create (mesma regra do servidor).
  const canCancelSale = can("pos", "edit");
  const canMoveCash = can("pos", "create");
  const registerAccess = posRegisterAccess(can);
  const finalizeM = useFinalizeSale();
  const cancelM = useCancelSale();
  const offlineM = useSetOfflineMode();
  const syncM = useSyncOffline();

  // Carrinho / venda
  const [search, setSearch] = useState("");
  const [barcode, setBarcode] = useState("");
  const [cart, setCart] = useState<SaleItem[]>([]);
  const [discount, setDiscount] = useState(0);
  const [clientId, setClientId] = useState<string>("none");
  const [vendor, setVendor] = useState("");
  const [observations, setObservations] = useState("");
  // F2-F2: orçamento levado ao carrinho; ao finalizar a venda ele vira "convertido" com ela.
  const [quoteInCart, setQuoteInCart] = useState<{ id: string; number: string } | null>(null);
  const [tab, setTab] = useState("venda");
  const [payments, setPayments] = useState<{ method: PaymentMethod; amount: number; installments?: number }[]>([]);

  // Dialogs
  const [openForm, setOpenForm] = useState({ operator: "", initialAmount: 0 });
  const [payOpen, setPayOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [closeForm, setCloseForm] = useState({ informed: 0, notes: "", blind: false });
  const [moveOpen, setMoveOpen] = useState<null | "sangria" | "suprimento">(null);
  const [moveForm, setMoveForm] = useState({ amount: 0, reason: "" });
  const [cancelTarget, setCancelTarget] = useState<Sale | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [receipt, setReceipt] = useState<Sale | null>(null);
  const [fiscalSale, setFiscalSale] = useState<Sale | null>(null);
  const fiscalReadinessQuery = useFiscalReadiness();
  const fiscalDocumentsQuery = useFiscalDocuments();
  const fiscalDocs = fiscalDocumentsQuery.data ?? [];
  const advanced = usePosAdvancedActions();

  // F2-FIX5: soma em centavos inteiros (3 × R$ 1,10 = R$ 3,30 exatos).
  const totals = cartTotals({ items: cart, discount, payments });
  const { subtotal, total, paid, change } = totals;
  // F2-FIX5: uma chave por carrinho/pagamento e uma por movimento de caixa, reusadas nas novas tentativas.
  const saleKeys = useRef(createIdempotencyKeeper("sale")).current;
  const movementKeys = useRef(createIdempotencyKeeper("cash")).current;

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter(
      (p) => p.active && (!q || p.name.toLowerCase().includes(q) || productCodes(p).some((code) => code.toLowerCase().includes(q))),
    );
  }, [products, search]);

  const customerOf = (s: Sale) =>
    s.clientId ? contacts.find((c) => c.id === s.clientId)?.name ?? "Consumidor" : "Consumidor";

  const addToCart = (productId: string) => {
    const p = products.find((x) => x.id === productId);
    if (!p) return;
    setCart((c) => {
      const found = c.find((i) => i.productId === productId);
      if (found) return c.map((i) => (i.productId === productId ? { ...i, quantity: i.quantity + 1 } : i));
      return [...c, { productId, name: p.name, unitPrice: effectiveProductPrice(p), quantity: 1 }];
    });
  };

  const handleBarcode = (e: React.FormEvent) => {
    e.preventDefault();
    const code = barcode.trim();
    if (!code) return;
    const p = products.find((x) => productCodes(x).some((candidate) => candidate.toLowerCase() === code.toLowerCase()) || x.id === code);
    if (!p) { toast.error("Produto não encontrado"); return; }
    addToCart(p.id);
    setBarcode("");
  };

  const changeQty = (productId: string, delta: number) => {
    setCart((c) =>
      c.flatMap((i) => {
        if (i.productId !== productId) return [i];
        const q = i.quantity + delta;
        return q <= 0 ? [] : [{ ...i, quantity: q }];
      }),
    );
  };

  const setItemPrice = (productId: string, price: number) => {
    setCart((c) => c.map((i) => (i.productId === productId ? { ...i, unitPrice: Math.max(0, price) } : i)));
  };
  const setItemDiscount = (productId: string, d: number) => {
    setCart((c) => c.map((i) => (i.productId === productId ? { ...i, discount: Math.max(0, d) } : i)));
  };

  const openPayment = () => {
    if (cart.length === 0) { toast.error("Carrinho vazio"); return; }
    setPayments([{ method: "dinheiro", amount: total }]);
    setPayOpen(true);
  };

  const finalize = () => {
    if (!totals.sufficient) { toast.error("Pagamento insuficiente"); return; }
    if (finalizeM.isPending) return;
    if (!register || register.closedAt) { toast.error("Caixa não aberto"); return; }
    finalizeM.mutate(
      {
        clientId: clientId === "none" ? undefined : clientId,
        items: cart,
        discount,
        subtotal,
        total,
        payments,
        vendor: vendor || undefined,
        observations: observations || undefined,
        idempotencyKey: saleKeys.keyFor(JSON.stringify({ cart, discount, payments, clientId, vendor, observations })),
      },
      {
        onSuccess: (sale) => {
          saleKeys.reset();
          if (!sale) { toast.error("Não foi possível registrar a venda"); return; }
          toast.success("Venda finalizada");
          advanced.log({ operator: register.operator, action: "venda_finalizada", reference: sale.id, amount: sale.total });
          if (sale.discount > 0) advanced.log({ operator: register.operator, action: "desconto_manual", reference: sale.id, amount: sale.discount });
          if (!runtime.USE_REST_API) void advanced.registerSaleCommission(sale);
          setReceipt(sale);
          if (quoteInCart) {
            const converting = quoteInCart;
            setQuoteInCart(null);
            if (!runtime.USE_REST_API) reservationsService.release(`quote:${converting.id}`);
            advanced.updateQuote(converting.id, { status: "convertido", convertedSaleId: sale.id })
              .then(() => {
                advanced.log({ operator: register.operator, action: "orcamento_convertido", reference: converting.number, amount: sale.total });
                toast.success(`Orçamento ${converting.number} convertido na venda`);
              })
              .catch(() => toast.error(`A venda foi feita, mas o orçamento ${converting.number} não foi marcado como convertido. Atualize a aba Avançado.`));
          }
          setCart([]); setDiscount(0); setPayments([]);
          setClientId("none"); setVendor(""); setObservations("");
          setPayOpen(false);
        },
      },
    );
  };

  const submitClose = () => {
    if (closeM.isPending) return;
    closeM.mutate(
      { informedAmount: closeForm.informed, notes: closeForm.notes || undefined },
      {
        onSuccess: (reg) => {
          setCloseOpen(false);
          setCloseForm({ informed: 0, notes: "", blind: false });
          if (!reg) { toast.error("Falha ao fechar caixa"); return; }
          advanced.log({
            operator: reg.operator,
            action: reg.status === "divergente" ? "fechamento_divergente" : "fechamento_caixa",
            reference: reg.id,
            amount: reg.difference,
          });
          if (reg.status === "divergente")
            toast.warning(`Caixa fechado com divergência de ${fmt(reg.difference ?? 0)}`);
          else toast.success("Caixa fechado");
        },
      },
    );
  };

  const submitMovement = () => {
    if (!moveOpen) return;
    if (moveForm.amount <= 0) { toast.error("Valor inválido"); return; }
    if (movementM.isPending) return;
    movementM.mutate(
      {
        type: moveOpen,
        amount: moveForm.amount,
        reason: moveForm.reason || undefined,
        operator: register?.operator ?? "—",
        idempotencyKey: movementKeys.keyFor(`${moveOpen}:${moveForm.amount}:${moveForm.reason}`),
      },
      {
        onSuccess: () => {
          movementKeys.reset();
          advanced.log({
            operator: register?.operator ?? "—",
            action: moveOpen!,
            amount: moveForm.amount,
            details: moveForm.reason,
          });
          toast.success(moveOpen === "sangria" ? "Sangria registrada" : "Suprimento registrado");
          setMoveOpen(null); setMoveForm({ amount: 0, reason: "" });
        },
      },
    );
  };

  const submitCancel = () => {
    if (!cancelTarget) return;
    if (!cancelReason.trim()) { toast.error("Informe o motivo"); return; }
    cancelM.mutate(
      { id: cancelTarget.id, reason: cancelReason, operator: register?.operator ?? "—" },
      {
        onSuccess: (s) => {
          if (!s) { toast.error("Não foi possível cancelar"); return; }
          advanced.log({
            operator: register?.operator ?? "—",
            action: "cancelamento",
            reference: s.id,
            amount: s.total,
            details: cancelReason,
          });
          toast.success("Venda cancelada. Confira os reflexos operacionais em estoque e financeiro.");
          setCancelTarget(null); setCancelReason("");
        },
      },
    );
  };

  // ========== Caixa fechado ==========
  if (!register || register.closedAt) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="PDV / Caixa"
          description="Abra o caixa para iniciar vendas."
          actions={register?.closedAt && registerAccess.canReopen ? (
            <Button variant="outline" onClick={() => reopenM.mutate()}>
              Reabrir caixa anterior
            </Button>
          ) : undefined}
        />
        <ScreenBody
          query={registerQuery}
          loadingTitle="Carregando o caixa…"
          isEmpty={(data) => !data || Boolean((data as { closedAt?: string }).closedAt)}
          keepContentWhenEmpty
          empty={{
            title: "Caixa fechado",
            description: "Informe o operador e o valor inicial abaixo para começar a vender.",
            action: { label: "Abrir caixa", onClick: () => document.getElementById("pospage-campo-1")?.focus() },
          }}
        >
        {register?.closedAt && (
          <Card className="max-w-xl">
            <CardHeader><CardTitle className="text-base">Último fechamento</CardTitle></CardHeader>
            <CardContent className="space-y-1 text-sm">
              <div className="flex justify-between"><span>Operador</span><span>{register.operator}</span></div>
              <div className="flex justify-between"><span>Esperado</span><span>{fmt(register.expectedAmount ?? 0)}</span></div>
              <div className="flex justify-between"><span>Informado</span><span>{fmt(register.informedAmount ?? 0)}</span></div>
              <div className="flex justify-between font-medium">
                <span>Diferença</span>
                <span className={Math.abs(register.difference ?? 0) < 0.01 ? "text-emerald-700" : "text-rose-700"}>
                  {fmt(register.difference ?? 0)}
                </span>
              </div>
              <Badge variant={register.status === "divergente" ? "destructive" : "secondary"}>
                {register.status}
              </Badge>
            </CardContent>
          </Card>
        )}
        <Card className="max-w-md">
          <CardHeader><CardTitle className="text-base">Abrir caixa</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div>
              <Label htmlFor="pospage-campo-1">Operador</Label>
              <Input id="pospage-campo-1" value={openForm.operator} onChange={(e) => setOpenForm({ ...openForm, operator: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="pospage-campo-2">Valor inicial</Label>
              <Input id="pospage-campo-2" type="number" min={0} step="0.01" value={openForm.initialAmount}
                onChange={(e) => setOpenForm({ ...openForm, initialAmount: Number(e.target.value) })} />
            </div>
            <Button className="w-full"
              disabled={!registerAccess.canOpen}
              title={!registerAccess.canOpen ? "Seu perfil não abre caixa." : undefined}
              onClick={() => {
                if (!openForm.operator.trim()) { toast.error("Informe o operador"); return; }
                openM.mutate({ operator: openForm.operator, initial: openForm.initialAmount });
                advanced.log({ operator: openForm.operator, action: "abertura_caixa", amount: openForm.initialAmount });
                toast.success("Caixa aberto");
              }}
            >
              Abrir caixa
            </Button>
          </CardContent>
        </Card>
        </ScreenBody>
      </div>
    );
  }

  // ========== Caixa aberto ==========
  const salesOfCurrent = sales.filter((s) => s.registerId === register.id);
  const pendingSync = sales.filter((s) => !s.synced).length;

  const changeOfflineMode = (enabled: boolean) => {
    offlineM.mutate(enabled, {
      onSuccess: () => toast.success(enabled
        ? "Modo offline ativado. As vendas ficarão protegidas neste dispositivo."
        : "Conexão restabelecida e vendas sincronizadas."),
      onError: (error) => toast.error(error instanceof Error ? error.message : "Não foi possível alterar o modo offline."),
    });
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="PDV / Caixa"
        description={<>
          {offlineMode && <Badge variant="destructive" className="mr-2 gap-1"><WifiOff className="h-3 w-3" /> Offline</Badge>}
          {!offlineMode && pendingSync > 0 && <Badge variant="outline" className="mr-2">{pendingSync} pendentes</Badge>}
          Caixa aberto por {register.operator} · {new Date(register.openedAt).toLocaleString("pt-BR")} · Esperado em caixa: <strong>{fmt(expectedCash)}</strong>
        </>}
        actions={<>
          <label className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs text-muted-foreground">
            {offlineMode && <WifiOff className="h-3.5 w-3.5" />}
            <span>Operação offline</span>
            <Switch aria-label="Operação offline" checked={offlineMode} disabled={offlineM.isPending || syncM.isPending} onCheckedChange={changeOfflineMode} />
          </label>
          {pendingSync > 0 && <Button size="sm" variant="outline" disabled={offlineMode || syncM.isPending} onClick={() => syncM.mutate(undefined, { onSuccess: ({ synced }) => toast.success(`${synced} venda(s) sincronizada(s).`), onError: (error) => toast.error(error instanceof Error ? error.message : "Falha ao sincronizar vendas.") })}>Sincronizar {pendingSync}</Button>}
          <Button size="sm" variant="outline" disabled={offlineMode || !canMoveCash} title={!canMoveCash ? "Seu perfil não registra movimentações de caixa." : offlineMode ? "Reconecte para registrar movimentações de caixa." : undefined} onClick={() => { setMoveOpen("suprimento"); setMoveForm({ amount: 0, reason: "" }); }}>
            <ArrowDownLeft className="mr-1 h-3.5 w-3.5" /> Suprimento
          </Button>
          <Button size="sm" variant="outline" disabled={offlineMode || !canMoveCash} title={!canMoveCash ? "Seu perfil não registra movimentações de caixa." : offlineMode ? "Reconecte para registrar movimentações de caixa." : undefined} onClick={() => { setMoveOpen("sangria"); setMoveForm({ amount: 0, reason: "" }); }}>
            <ArrowUpRight className="mr-1 h-3.5 w-3.5" /> Sangria
          </Button>
          <Button variant="outline" disabled={offlineMode || !registerAccess.canClose} title={!registerAccess.canClose ? "Seu perfil não fecha o caixa." : offlineMode ? "Sincronize as vendas antes de fechar o caixa." : undefined} onClick={() => { setCloseForm({ informed: 0, notes: "", blind: true }); setCloseOpen(true); }}>
            Fechar caixa
          </Button>
        </>}
      />

      {/* Caixa aberto: dados em cache sem confirmação recente aparecem como desatualizados. */}
      <ScreenBody
        query={registerQuery}
        isEmpty={() => false}
        empty={{ title: "Caixa fechado" }}
      >
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="venda"><ShoppingCart className="mr-1 h-3.5 w-3.5" /> Venda</TabsTrigger>
          <TabsTrigger value="historico"><HistoryIcon className="mr-1 h-3.5 w-3.5" /> Histórico</TabsTrigger>
          <TabsTrigger value="caixa"><Receipt className="mr-1 h-3.5 w-3.5" /> Caixa</TabsTrigger>
          <TabsTrigger value="dashboard"><LayoutDashboard className="mr-1 h-3.5 w-3.5" /> Dashboard</TabsTrigger>
          <TabsTrigger value="fiscal"><Receipt className="mr-1 h-3.5 w-3.5" /> Fiscal</TabsTrigger>
          <TabsTrigger value="avancado"><Plug className="mr-1 h-3.5 w-3.5" /> Avançado</TabsTrigger>
        </TabsList>

        {/* ============ VENDA ============ */}
        <TabsContent value="venda" className="mt-4">
          <div className="grid gap-4 lg:grid-cols-3">
            <Card className="lg:col-span-2">
              <CardHeader><CardTitle className="text-base">Produtos</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                <form onSubmit={handleBarcode} className="flex gap-2">
                  <div className="relative flex-1">
                    <ScanLine className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                    <Input className="pl-8" placeholder="Código de barras / SKU (Enter)"
                      value={barcode} onChange={(e) => setBarcode(e.target.value)} />
                  </div>
                  <Button type="submit" variant="outline">Adicionar</Button>
                </form>
                <Input placeholder="Buscar por nome ou SKU..." value={search}
                  onChange={(e) => setSearch(e.target.value)} />
                <div className="grid max-h-[420px] gap-2 overflow-y-auto sm:grid-cols-2">
                  {filteredProducts.map((p) => (
                    <button key={p.id} onClick={() => addToCart(p.id)}
                      className="flex items-center justify-between rounded-md border p-3 text-left hover:bg-muted">
                      <div>
                        <p className="text-sm font-medium">{p.name}</p>
                        <p className="text-xs text-muted-foreground">{p.sku}</p>
                      </div>
                      <span className="text-right text-sm font-semibold">
                        {effectiveProductPrice(p) < p.price && <span className="mr-1 text-xs font-normal text-muted-foreground line-through">{fmt(p.price)}</span>}
                        {fmt(effectiveProductPrice(p))}
                      </span>
                    </button>
                  ))}
                  {filteredProducts.length === 0 && (
                    <p className="col-span-full py-6 text-center text-sm text-muted-foreground">Nenhum produto.</p>
                  )}
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <ShoppingCart className="h-4 w-4" /> Carrinho
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {quoteInCart && (
                  <div role="status" className="flex items-center justify-between gap-2 rounded border border-primary/40 bg-primary/5 p-2 text-sm">
                    <span>Convertendo o orçamento {quoteInCart.number}: finalize a venda para concluir.</span>
                    <Button size="sm" variant="ghost" onClick={() => setQuoteInCart(null)}>Não converter</Button>
                  </div>
                )}
                {cart.length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">Vazio</p>
                ) : (
                  <div className="space-y-2">
                    {cart.map((i) => (
                      <div key={i.productId} className="rounded border p-2 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <p className="flex-1 font-medium">{i.name}</p>
                          <div className="flex items-center gap-1">
                            <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Diminuir" onClick={() => changeQty(i.productId, -1)}>
                              <Minus className="h-3 w-3" />
                            </Button>
                            <span className="w-6 text-center">{i.quantity}</span>
                            <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Adicionar" onClick={() => changeQty(i.productId, +1)}>
                              <Plus className="h-3 w-3" />
                            </Button>
                            <Button size="icon" variant="ghost" className="h-6 w-6 text-rose-600"
                              aria-label="Remover item do carrinho" onClick={() => setCart((c) => c.filter((x) => x.productId !== i.productId))}>
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        </div>
                        <div className="mt-1 grid grid-cols-2 gap-2">
                          <div>
                            <Label className="text-[10px] text-muted-foreground" htmlFor="pospage-campo-3">Preço unit.</Label>
                            <Input id="pospage-campo-3" type="number" min={0} step="0.01" className="h-7 text-xs"
                              value={i.unitPrice}
                              onChange={(e) => setItemPrice(i.productId, Number(e.target.value))} />
                          </div>
                          <div>
                            <Label className="text-[10px] text-muted-foreground" htmlFor="pospage-campo-4">Desc. item</Label>
                            <Input id="pospage-campo-4" type="number" min={0} step="0.01" className="h-7 text-xs"
                              value={i.discount ?? 0}
                              onChange={(e) => setItemDiscount(i.productId, Number(e.target.value))} />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div>
                  <Label>Cliente</Label>
                  <Select value={clientId} onValueChange={setClientId}>
                    <SelectTrigger aria-label="Cliente da venda"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">— Balcão / consumidor —</SelectItem>
                      {contacts.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <Label htmlFor="pospage-campo-5">Vendedor</Label>
                    <Input id="pospage-campo-5" value={vendor} onChange={(e) => setVendor(e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="pospage-campo-6">Desconto geral</Label>
                    <Input id="pospage-campo-6" type="number" min={0} value={discount}
                      onChange={(e) => setDiscount(Math.max(0, Number(e.target.value) || 0))} />
                  </div>
                </div>
                <div>
                  <Label htmlFor="pospage-campo-7">Observações</Label>
                  <Textarea id="pospage-campo-7" rows={2} value={observations} onChange={(e) => setObservations(e.target.value)} />
                </div>

                <div className="space-y-1 border-t pt-3 text-sm">
                  <div className="flex justify-between"><span>Subtotal</span><span>{fmt(subtotal)}</span></div>
                  <div className="flex justify-between text-muted-foreground"><span>Desconto</span><span>– {fmt(discount)}</span></div>
                  <div className="flex justify-between text-base font-semibold"><span>Total</span><span>{fmt(total)}</span></div>
                </div>

                <Button className="w-full" disabled={cart.length === 0} onClick={openPayment}>
                  Pagamento
                </Button>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={cart.length === 0}
                    onClick={async () => {
                    const s = await advanced.suspend({
                      operator: register.operator, clientId: clientId === "none" ? undefined : clientId,
                      vendor: vendor || undefined, items: cart, discount, observations: observations || undefined,
                    });
                    if (!runtime.USE_REST_API) reservationsService.reserve(`susp:${s.id}`, "suspended", cart.map((i) => ({ productId: i.productId, quantity: i.quantity })), `Venda suspensa por ${register.operator}`);
                    setCart([]); setDiscount(0); setObservations(""); setQuoteInCart(null);
                    toast.success("Venda suspensa com segurança");
                  }}>Suspender venda</Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={cart.length === 0}
                    onClick={async () => {
                    const client = contacts.find((c) => c.id === clientId);
                    const q = await advanced.addQuote({
                      validUntil: diasDepoisLocal(7),
                      clientId: clientId === "none" ? undefined : clientId,
                      clientName: client?.name,
                      vendor: vendor || undefined,
                      items: cart, discount, total,
                    });
                    if (!runtime.USE_REST_API) reservationsService.reserve(`quote:${q.id}`, "quote", cart.map((i) => ({ productId: i.productId, quantity: i.quantity })), `Orçamento ${q.number}`);
                    toast.success(`Orçamento ${q.number} criado`);
                  }}>Salvar como orçamento</Button>

                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ============ HISTÓRICO ============ */}
        <TabsContent value="historico" className="mt-4">
          <Card>
            <CardHeader><CardTitle className="text-base">Vendas do caixa atual</CardTitle></CardHeader>
            <CardContent>
              {salesOfCurrent.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">Nenhuma venda ainda.</p>
              ) : (
                <><div className="hidden md:block" data-testid="pos-sales-desktop-table"><Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Horário</TableHead>
                      <TableHead>Cliente</TableHead>
                      <TableHead>Itens</TableHead>
                      <TableHead>Pagamento</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {salesOfCurrent.map((s) => (
                      <TableRow key={s.id} className={s.status === "cancelada" ? "opacity-60" : ""}>
                        <TableCell className="text-xs text-muted-foreground">
                          {new Date(s.createdAt).toLocaleTimeString("pt-BR")}
                        </TableCell>
                        <TableCell className="text-xs">{customerOf(s)}</TableCell>
                        <TableCell className="text-xs">{s.items.reduce((a, i) => a + i.quantity, 0)}</TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {s.payments.map((p, idx) => (
                              <Badge key={idx} variant="outline" className="text-[10px]">{METHOD_LABEL[p.method]}</Badge>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell>
                          {s.status === "cancelada" ? (
                            <Badge variant="destructive">cancelada</Badge>
                          ) : (
                            <Badge variant="secondary">concluída</Badge>
                          )}
                          {!s.synced && <Badge variant="outline" className="ml-1">offline</Badge>}
                        </TableCell>
                        <TableCell className="text-right font-medium">{fmt(s.total)}</TableCell>
                        <TableCell className="text-right">
                          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Visualizar" onClick={() => setReceipt(s)}>
                            <Eye className="h-3.5 w-3.5" />
                          </Button>
                          {s.status === "concluida" && canCancelSale && (
                            <Button size="icon" variant="ghost" className="h-7 w-7 text-rose-600" aria-label="Cancelar venda" onClick={() => setCancelTarget(s)}>
                              <Ban className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table></div><PosSalesMobileList sales={salesOfCurrent} customerName={customerOf} onView={setReceipt} onCancel={canCancelSale ? setCancelTarget : undefined} /></>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ============ CAIXA (movimentos) ============ */}
        <TabsContent value="caixa" className="mt-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardHeader><CardTitle className="text-base">Conferência</CardTitle></CardHeader>
              <CardContent className="space-y-1 text-sm">
                <div className="flex justify-between"><span>Inicial</span><span>{fmt(register.initialAmount)}</span></div>
                <div className="flex justify-between"><span>Esperado em caixa</span><span className="font-semibold">{fmt(expectedCash)}</span></div>
                <div className="flex justify-between text-muted-foreground"><span>Operador</span><span>{register.operator}</span></div>
                <div className="flex justify-between text-muted-foreground"><span>Aberto em</span><span>{new Date(register.openedAt).toLocaleString("pt-BR")}</span></div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle className="text-base">Movimentos</CardTitle></CardHeader>
              <CardContent>
                {movements.filter((m) => m.registerId === register.id).length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">Sem sangria/suprimento.</p>
                ) : (
                  <><div className="hidden md:block" data-testid="pos-cash-movements-desktop-table"><Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Horário</TableHead>
                        <TableHead>Tipo</TableHead>
                        <TableHead>Motivo</TableHead>
                        <TableHead className="text-right">Valor</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {movements.filter((m) => m.registerId === register.id).map((m) => (
                        <TableRow key={m.id}>
                          <TableCell className="text-xs text-muted-foreground">{new Date(m.createdAt).toLocaleTimeString("pt-BR")}</TableCell>
                          <TableCell>
                            <Badge variant={m.type === "sangria" ? "destructive" : "secondary"}>{m.type}</Badge>
                          </TableCell>
                          <TableCell className="text-xs">{m.reason ?? "—"}</TableCell>
                          <TableCell className={`text-right font-medium ${m.type === "sangria" ? "text-rose-700" : "text-emerald-700"}`}>
                            {m.type === "sangria" ? "-" : "+"} {fmt(m.amount)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table></div><PosCashMovementsMobileList movements={movements.filter((movement) => movement.registerId === register.id)} /></>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ============ DASHBOARD ============ */}
        <TabsContent value="dashboard" className="mt-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Vendas hoje" value={String(dashboard?.salesToday ?? 0)} />
            <StatCard label="Total vendido" value={fmt(dashboard?.totalSold ?? 0)} />
            <StatCard label="Ticket médio" value={fmt(dashboard?.averageTicket ?? 0)} />
            <StatCard label="Produtos vendidos" value={String(dashboard?.itemsSold ?? 0)} />
            <StatCard label="Cancelamentos" value={String(dashboard?.cancellations ?? 0)} />
            <StatCard label="Pendentes sync" value={String(dashboard?.pendingSync ?? 0)} />
            <StatCard label="Esperado em caixa" value={fmt(expectedCash)} />
            <StatCard label="Status" value={offlineMode ? "Offline" : "Online"} />
          </div>
          <Card className="mt-4">
            <CardHeader><CardTitle className="text-base">Pagamentos por forma (hoje)</CardTitle></CardHeader>
            <CardContent>
              {!dashboard || Object.keys(dashboard.byMethod).length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">Sem dados.</p>
              ) : (
                <div className="space-y-1 text-sm">
                  {Object.entries(dashboard.byMethod).map(([m, v]) => (
                    <div key={m} className="flex justify-between">
                      <span>{METHOD_LABEL[m as PaymentMethod] ?? m}</span>
                      <span className="font-medium">{fmt(v)}</span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="fiscal" className="mt-4 space-y-3">
          <Card>
            <CardHeader><CardTitle className="text-base">Configuração fiscal ativa</CardTitle></CardHeader>
            <CardContent className="grid gap-2 text-sm md:grid-cols-4">
              {fiscalReadinessQuery.data?.ready ? (
                <>
                  <div><span className="text-muted-foreground">Provedor:</span> <b>Focus NFe</b></div>
                  <div><span className="text-muted-foreground">Ambiente:</span> <b>{fiscalReadinessQuery.data.environment === "production" ? "Produção" : "Homologação"}</b></div>
                  <div><span className="text-muted-foreground">Conexão:</span> <b>Validada pela API</b></div>
                </>
              ) : (
                <p className="text-muted-foreground md:col-span-4">
                  {fiscalReadinessQuery.isLoading
                    ? "Consultando a Focus NFe…"
                    : "Focus NFe não conectada. Nenhuma emissão será simulada no PDV."}
                </p>
              )}
              <div className="md:col-span-4">
                <Button asChild size="sm" variant="outline"><Link to="/fiscal">Abrir módulo Fiscal</Link></Button>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Últimos documentos fiscais</CardTitle></CardHeader>
            <CardContent>
              {fiscalDocs.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhum documento fiscal emitido.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Número</TableHead><TableHead>Tipo</TableHead>
                      <TableHead>Cliente</TableHead><TableHead>Total</TableHead><TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {fiscalDocs.slice(0, 10).map((d) => (
                      <TableRow key={d.id}>
                        <TableCell className="font-mono text-xs">{d.reference}</TableCell>
                        <TableCell className="uppercase">{d.type}</TableCell>
                        <TableCell>Focus NFe</TableCell>
                        <TableCell>HTTP {d.providerHttpStatus}</TableCell>
                        <TableCell><Badge variant="secondary">{d.status}</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              <p className="mt-3 text-xs text-muted-foreground">
                A lista exibe apenas documentos retornados pela API fiscal.
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="avancado" className="mt-4">
          <PosAdvancedTab
            onResumeSale={(items, disc, vend) => {
              setCart(items);
              setDiscount(disc);
              if (vend) setVendor(vend);
            }}
            onConvertQuote={(quote) => {
              setCart(quote.items.map((item) => ({ ...item })));
              setDiscount(quote.discount);
              setVendor(quote.vendor ?? "");
              setClientId(quote.clientId ?? "none");
              setObservations(quote.notes ?? "");
              setQuoteInCart({ id: quote.id, number: quote.number });
              setTab("venda");
            }}
          />
        </TabsContent>
      </Tabs>
      </ScreenBody>

      {/* ===== Dialogs ===== */}

      {/* Pagamento */}
      <Dialog open={payOpen} onOpenChange={setPayOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>Pagamento</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="rounded bg-muted p-3 text-sm">
              <div className="flex justify-between"><span>Total</span><span className="font-semibold">{fmt(total)}</span></div>
              <div className="flex justify-between text-muted-foreground"><span>Pago</span><span>{fmt(paid)}</span></div>
              <div className="flex justify-between">
                <span>Restante</span>
                <span className={paid >= total ? "text-emerald-700" : "text-rose-700"}>{fmt(Math.max(0, total - paid))}</span>
              </div>
              {change > 0 && (
                <div className="flex justify-between font-semibold text-emerald-700"><span>Troco</span><span>{fmt(change)}</span></div>
              )}
            </div>
            {payments.map((p, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2">
                <Select value={p.method}
                  onValueChange={(v) => setPayments((arr) => arr.map((x, i) => i === idx ? { ...x, method: v as PaymentMethod } : x))}>
                  <SelectTrigger className="col-span-5"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {METHODS.map((m) => <SelectItem key={m} value={m}>{METHOD_LABEL[m]}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Input type="number" className="col-span-4" value={p.amount}
                  onChange={(e) => setPayments((arr) => arr.map((x, i) => i === idx ? { ...x, amount: Number(e.target.value) } : x))} />
                {p.method === "credito" ? (
                  <Input type="number" min={1} max={12} className="col-span-2" placeholder="x"
                    value={p.installments ?? 1}
                    onChange={(e) => setPayments((arr) => arr.map((x, i) => i === idx ? { ...x, installments: Number(e.target.value) } : x))} />
                ) : <div className="col-span-2" />}
                <Button variant="ghost" size="icon" className="col-span-1"
                  aria-label="Remover forma de pagamento" onClick={() => setPayments((arr) => arr.filter((_, i) => i !== idx))}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <Button variant="outline" size="sm"
              onClick={() => setPayments((arr) => [...arr, { method: "dinheiro", amount: Math.max(0, total - paid) }])}>
              <Plus className="mr-1 h-3.5 w-3.5" /> Adicionar forma
            </Button>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPayOpen(false)}>Cancelar</Button>
            <Button onClick={finalize} disabled={finalizeM.isPending}>Finalizar venda</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Fechar caixa */}
      <Dialog open={closeOpen} onOpenChange={setCloseOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Fechar caixa</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="flex items-center justify-between rounded border p-2">
              <div>
                <Label className="text-xs">Fechamento cego</Label>
                <p className="text-[11px] text-muted-foreground">Esconde o valor esperado para evitar viés do operador.</p>
              </div>
              <Switch checked={closeForm.blind} onCheckedChange={(v) => setCloseForm({ ...closeForm, blind: v })} />
            </div>
            {!closeForm.blind && (
              <div className="rounded bg-muted p-3 space-y-1">
                <div className="flex justify-between"><span>Esperado em caixa</span><span className="font-semibold">{fmt(expectedCash)}</span></div>
                <div className="flex justify-between text-muted-foreground"><span>Inicial</span><span>{fmt(register.initialAmount)}</span></div>
              </div>
            )}
            <div>
              <Label htmlFor="pospage-campo-8">Valor informado em caixa</Label>
              <Input id="pospage-campo-8" type="number" min={0} step="0.01" value={closeForm.informed}
                onChange={(e) => setCloseForm({ ...closeForm, informed: Number(e.target.value) })} />
            </div>
            {!closeForm.blind && (
              <div className="rounded border p-2 text-xs">
                Diferença prevista:{" "}
                <strong className={Math.abs(closeForm.informed - expectedCash) < 0.01 ? "text-emerald-700" : "text-rose-700"}>
                  {fmt(closeForm.informed - expectedCash)}
                </strong>
              </div>
            )}
            {closeForm.blind && (
              <p className="text-[11px] text-muted-foreground">
                A divergência só será revelada após o fechamento. Divergências ficam registradas na trilha de auditoria.
              </p>
            )}
            <div>
              <Label htmlFor="pospage-campo-9">Observações</Label>
              <Textarea id="pospage-campo-9" value={closeForm.notes} onChange={(e) => setCloseForm({ ...closeForm, notes: e.target.value })} />
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setCloseOpen(false)}>Cancelar</Button>
            <Button onClick={submitClose} disabled={closeM.isPending}>Fechar caixa</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Movimentos */}
      <Dialog open={!!moveOpen} onOpenChange={(o) => !o && setMoveOpen(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{moveOpen === "sangria" ? "Sangria" : "Suprimento"}</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div>
              <Label htmlFor="pospage-campo-10">Valor</Label>
              <Input id="pospage-campo-10" type="number" min={0} step="0.01" value={moveForm.amount}
                onChange={(e) => setMoveForm({ ...moveForm, amount: Number(e.target.value) })} />
            </div>
            <div>
              <Label htmlFor="pospage-campo-11">Motivo</Label>
              <Input id="pospage-campo-11" value={moveForm.reason} onChange={(e) => setMoveForm({ ...moveForm, reason: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setMoveOpen(null)}>Cancelar</Button>
            <Button onClick={submitMovement} disabled={movementM.isPending}>Registrar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancelar venda */}
      <Dialog open={!!cancelTarget} onOpenChange={(o) => !o && setCancelTarget(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Cancelar venda</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            {cancelTarget && (
              <div className="rounded bg-muted p-3">
                <div className="flex justify-between"><span>Venda</span><span className="font-mono text-xs">{cancelTarget.id}</span></div>
                <div className="flex justify-between"><span>Total</span><span className="font-semibold">{fmt(cancelTarget.total)}</span></div>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              O cancelamento registra auditoria no PDV. Confira os reflexos operacionais em estoque e financeiro.
            </p>
            <div>
              <Label htmlFor="pospage-campo-12">Motivo *</Label>
              <Textarea id="pospage-campo-12" rows={2} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCancelTarget(null)}>Voltar</Button>
            <Button variant="destructive" onClick={submitCancel} disabled={cancelM.isPending}>Cancelar venda</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Comprovante */}
      <ReceiptDialog
        open={!!receipt}
        onOpenChange={(o) => !o && setReceipt(null)}
        sale={receipt}
        customer={receipt ? customerOf(receipt) : "Consumidor"}
        company={companyName}
        onIssueFiscal={(sale) => {
          setReceipt(null);
          setFiscalSale(sale);
        }}
      />

      {/* Emissão fiscal */}
      <FiscalIssueDialog
        open={!!fiscalSale}
        onOpenChange={(o) => !o && setFiscalSale(null)}
        sale={fiscalSale}
        customerName={fiscalSale ? customerOf(fiscalSale) : "Consumidor"}
      />
    </div>
  );
}

function productCodes(product: Product): string[] {
  return [product.sku, product.skillFields?.barcode, product.skillFields?.ean]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="pt-4">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="mt-1 text-xl font-semibold tracking-tight">{value}</p>
      </CardContent>
    </Card>
  );
}
