import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Tabs, TabsContent, TabsList, TabsTrigger,
} from "@/components/ui/tabs";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { runtime } from "@/config/runtime";
import {
  useAuditLog, useSuspended, useQuotes, useReturns,
  useCommissionRules, useCommissions, useOperators,
  usePosAdvancedActions,
} from "@/services/hooks/usePosAdvanced";
import { usePosSales } from "@/services/hooks/usePos";
import { useProducts } from "@/services/hooks/useProducts";
import type { Sale, SaleItem, PaymentMethod } from "@/services/pos.service";
import type { ReturnReason, AuditEntry } from "@/types/posAdvanced";
import { reservationsService } from "@/services/reservations.service";
import { useReservationsStore } from "@/stores/reservationsStore";

const fmt = (n: number) => `R$ ${n.toFixed(2)}`;
const dt = (s: string) => new Date(s).toLocaleString();

export function PosAdvancedTab({
  onResumeSale,
}: {
  onResumeSale?: (items: SaleItem[], discount: number, vendor?: string) => void;
}) {
  const audit = useAuditLog();
  const suspended = useSuspended();
  const quotes = useQuotes();
  const returns = useReturns();
  const rules = useCommissionRules();
  const commissions = useCommissions();
  const operators = useOperators();
  const a = usePosAdvancedActions();
  const { data: sales = [] } = usePosSales();
  const { data: products = [] } = useProducts();

  return (
    <Tabs defaultValue="suspended" className="w-full">
      <TabsList className="flex-wrap">
        <TabsTrigger value="suspended">Vendas suspensas</TabsTrigger>
        <TabsTrigger value="quotes">Orçamentos</TabsTrigger>
        <TabsTrigger value="returns">Devoluções / Trocas</TabsTrigger>
        <TabsTrigger value="commissions">Comissões</TabsTrigger>
        <TabsTrigger value="operators">Operadores</TabsTrigger>
        <TabsTrigger value="audit">Auditoria</TabsTrigger>
        <TabsTrigger value="history">Histórico completo</TabsTrigger>
        <TabsTrigger value="reports">Relatórios</TabsTrigger>
      </TabsList>

      <TabsContent value="suspended" className="mt-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Vendas suspensas</CardTitle></CardHeader>
          <CardContent>
            {suspended.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhuma venda suspensa.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Criada</TableHead>
                    <TableHead>Operador</TableHead>
                    <TableHead>Itens</TableHead>
                    <TableHead>Total</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {suspended.map((s) => {
                    const total = s.items.reduce((x, i) => x + i.unitPrice * i.quantity - (i.discount ?? 0), 0) - s.discount;
                    return (
                      <TableRow key={s.id}>
                        <TableCell>{dt(s.createdAt)}</TableCell>
                        <TableCell>{s.operator}</TableCell>
                        <TableCell>{s.items.length}</TableCell>
                        <TableCell>{fmt(total)}</TableCell>
                        <TableCell className="text-right space-x-2">
                          <Button size="sm" variant="outline" onClick={async () => {
                            const item = await a.resume(s.id);
                            if (item) {
                              if (!runtime.USE_REST_API) reservationsService.release(`susp:${item.id}`);
                              onResumeSale?.(item.items, item.discount, item.vendor);
                              toast.success("Venda retomada");
                            }
                          }}>Retomar</Button>
                          <Button size="sm" variant="ghost" onClick={async () => {
                            if (!runtime.USE_REST_API) reservationsService.release(`susp:${s.id}`);
                            await a.removeSuspended(s.id);
                            toast.success("Venda suspensa removida — reserva local liberada");
                          }}>Excluir</Button>

                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="quotes" className="mt-4">
        <QuotesPanel sales={sales} />
      </TabsContent>

      <TabsContent value="returns" className="mt-4">
        <ReturnsPanel sales={sales} />
      </TabsContent>

      <TabsContent value="commissions" className="mt-4 space-y-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Regras de comissão</CardTitle></CardHeader>
          <CardContent>
            <RuleForm />
            <Table className="mt-4">
              <TableHeader>
                <TableRow>
                  <TableHead>Vendedor</TableHead>
                  <TableHead>Escopo</TableHead>
                  <TableHead>Item</TableHead>
                  <TableHead>%</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rules.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>{r.vendor}</TableCell>
                    <TableCell>{r.scope}</TableCell>
                    <TableCell>{r.productId ? products.find((product) => product.id === r.productId)?.name ?? "Item removido" : "Todos"}</TableCell>
                    <TableCell>{r.percent}%</TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="ghost" onClick={() => a.removeCommissionRule(r.id)}>Remover</Button>
                    </TableCell>
                  </TableRow>
                ))}
                {rules.length === 0 && (
                  <TableRow><TableCell colSpan={5} className="text-center text-sm text-muted-foreground">Sem regras</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">Comissões geradas</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Data</TableHead>
                  <TableHead>Vendedor</TableHead>
                  <TableHead>Venda</TableHead>
                  <TableHead>Base</TableHead>
                  <TableHead>%</TableHead>
                  <TableHead>Valor</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {commissions.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>{dt(c.createdAt)}</TableCell>
                    <TableCell>{c.vendor}</TableCell>
                    <TableCell className="font-mono text-xs">{c.saleId.slice(0, 6)}</TableCell>
                    <TableCell>{fmt(c.base)}</TableCell>
                    <TableCell>{c.percent}%</TableCell>
                    <TableCell>{fmt(c.amount)}</TableCell>
                    <TableCell>
                      <Badge variant={c.paid ? "default" : "secondary"}>{c.paid ? "Pago" : "A pagar"}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {!c.paid && (
                        <Button size="sm" variant="outline" onClick={() => {
                          a.payCommission(c.id);
                        }}>Pagar</Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {commissions.length === 0 && (
                  <TableRow><TableCell colSpan={8} className="text-center text-sm text-muted-foreground">Sem comissões</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="operators" className="mt-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Operadores</CardTitle></CardHeader>
          <CardContent>
            <OperatorForm />
            <Table className="mt-4">
              <TableHeader>
                <TableRow>
                  <TableHead>Nome</TableHead>
                  <TableHead>Perfil</TableHead>
                  <TableHead>PIN</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {operators.map((o) => (
                  <TableRow key={o.id}>
                    <TableCell>{o.name}</TableCell>
                    <TableCell>{o.role}</TableCell>
                    <TableCell className="font-mono">••••</TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="ghost" onClick={() => a.removeOperator(o.id)}>Remover</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="audit" className="mt-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Trilha de auditoria</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Quando</TableHead>
                  <TableHead>Operador</TableHead>
                  <TableHead>Ação</TableHead>
                  <TableHead>Ref.</TableHead>
                  <TableHead>Valor</TableHead>
                  <TableHead>Detalhes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {audit.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>{dt(e.createdAt)}</TableCell>
                    <TableCell>{e.operator}</TableCell>
                    <TableCell><Badge variant="outline">{e.action}</Badge></TableCell>
                    <TableCell className="font-mono text-xs">{e.reference ?? "—"}</TableCell>
                    <TableCell>{e.amount != null ? fmt(e.amount) : "—"}</TableCell>
                    <TableCell className="max-w-[240px] truncate">{e.details ?? ""}</TableCell>
                  </TableRow>
                ))}
                {audit.length === 0 && (
                  <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">Sem eventos</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="history" className="mt-4">
        <HistoryPanel sales={sales} audit={audit} />
      </TabsContent>

      <TabsContent value="reports" className="mt-4">
        <ReportsPanel sales={sales} />
      </TabsContent>
    </Tabs>
  );
}

function RuleForm() {
  const a = usePosAdvancedActions();
  const { data: products = [] } = useProducts();
  const [form, setForm] = useState<{ vendor: string; percent: number; scope: "geral" | "produto" | "servico"; productId?: string }>({ vendor: "", percent: 5, scope: "geral" });
  const eligible = products.filter((product) => form.scope === "servico" ? product.catalogType === "service" : product.catalogType !== "service");
  return (
    <div className="grid grid-cols-1 md:grid-cols-5 gap-2 items-end">
      <div><Label>Vendedor</Label><Input value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} /></div>
      <div><Label>%</Label><Input type="number" value={form.percent} onChange={(e) => setForm({ ...form, percent: Number(e.target.value) })} /></div>
      <div><Label>Escopo</Label>
        <Select value={form.scope} onValueChange={(v) => setForm({ ...form, scope: v as typeof form.scope, productId: undefined })}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="geral">Geral</SelectItem>
            <SelectItem value="produto">Produto</SelectItem>
            <SelectItem value="servico">Serviço</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {form.scope !== "geral" ? <div><Label>{form.scope === "servico" ? "Serviço" : "Produto"}</Label><Select value={form.productId ?? "all"} onValueChange={(value) => setForm({ ...form, productId: value === "all" ? undefined : value })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Todos</SelectItem>{eligible.map((product) => <SelectItem key={product.id} value={product.id}>{product.name}</SelectItem>)}</SelectContent></Select></div> : <div />}
      <Button onClick={async () => {
        if (!form.vendor.trim()) { toast.error("Informe o vendedor"); return; }
        await a.addCommissionRule(form);
        setForm({ vendor: "", percent: 5, scope: "geral" });
        toast.success("Regra adicionada");
      }}>Adicionar</Button>
    </div>
  );
}

function OperatorForm() {
  const a = usePosAdvancedActions();
  const [form, setForm] = useState({ name: "", pin: "", role: "operador" as const });
  return (
    <div className="grid grid-cols-1 md:grid-cols-4 gap-2 items-end">
      <div><Label>Nome</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
      <div><Label>PIN</Label><Input value={form.pin} onChange={(e) => setForm({ ...form, pin: e.target.value })} /></div>
      <div><Label>Perfil</Label>
        <Select value={form.role} onValueChange={(v) => setForm({ ...form, role: v as typeof form.role })}>
          <SelectTrigger><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="operador">Operador</SelectItem>
            <SelectItem value="supervisor">Supervisor</SelectItem>
            <SelectItem value="gerente">Gerente</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Button onClick={async () => {
        if (!form.name || !form.pin) { toast.error("Nome e PIN obrigatórios"); return; }
        await a.addOperator(form);
        setForm({ name: "", pin: "", role: "operador" });
        toast.success("Operador adicionado");
      }}>Adicionar</Button>
    </div>
  );
}

function QuotesPanel({ sales }: { sales: Sale[] }) {
  const quotes = useQuotes();
  const a = usePosAdvancedActions();
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Orçamentos</CardTitle></CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground mb-3">
          Crie orçamentos diretamente do carrinho na aba <strong>Venda</strong> usando "Salvar como orçamento". Aqui você acompanha e converte.
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>Criado</TableHead>
              <TableHead>Cliente</TableHead>
              <TableHead>Total</TableHead>
              <TableHead>Status</TableHead>
              <TableHead></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {quotes.map((q) => (
              <TableRow key={q.id}>
                <TableCell>{q.number}</TableCell>
                <TableCell>{dt(q.createdAt)}</TableCell>
                <TableCell>{q.clientName ?? "—"}</TableCell>
                <TableCell>{fmt(q.total)}</TableCell>
                <TableCell><Badge variant="outline">{q.status}</Badge></TableCell>
                <TableCell className="text-right space-x-2">
                  {q.status === "aberto" && (
                    <Button size="sm" variant="outline" onClick={async () => {
                      if (!runtime.USE_REST_API) reservationsService.release(`quote:${q.id}`);
                      await a.updateQuote(q.id, { status: "convertido" });
                      toast.success("Orçamento convertido — reserva local liberada");
                    }}>Converter</Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={async () => {
                    if (!runtime.USE_REST_API) reservationsService.release(`quote:${q.id}`);
                    await a.removeQuote(q.id);
                    toast.success("Orçamento removido — reserva local liberada");
                  }}>Excluir</Button>

                </TableCell>
              </TableRow>
            ))}
            {quotes.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">Sem orçamentos. Total de vendas no histórico: {sales.length}</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function ReturnsPanel({ sales }: { sales: Sale[] }) {
  const returns = useReturns();
  const a = usePosAdvancedActions();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{
    saleId: string; method: PaymentMethod; reason: ReturnReason; notes: string;
  }>({ saleId: "", method: "dinheiro", reason: "defeito", notes: "" });

  const sale = useMemo(() => sales.find((s) => s.id === form.saleId), [sales, form.saleId]);
  const amount = sale ? sale.total : 0;

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">Devoluções e trocas</CardTitle>
          <Button size="sm" onClick={() => setOpen(true)}>Nova devolução / troca</Button>
        </div>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Data</TableHead>
              <TableHead>Venda</TableHead>
              <TableHead>Motivo</TableHead>
              <TableHead>Forma</TableHead>
              <TableHead>Valor</TableHead>
              <TableHead>Tipo</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {returns.map((r) => (
              <TableRow key={r.id}>
                <TableCell>{dt(r.createdAt)}</TableCell>
                <TableCell className="font-mono text-xs">{r.saleId.slice(0, 6)}</TableCell>
                <TableCell>{r.reason}</TableCell>
                <TableCell>{r.refundMethod}</TableCell>
                <TableCell>{fmt(r.refundAmount)}</TableCell>
                <TableCell>
                  <Badge variant={r.reason === "troca" ? "default" : "secondary"}>
                    {r.reason === "troca" ? "Troca" : "Devolução"}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
            {returns.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">Sem registros</TableCell></TableRow>
            )}
          </TableBody>
        </Table>

        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle>Nova devolução / troca</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Venda</Label>
                <Select value={form.saleId} onValueChange={(v) => setForm({ ...form, saleId: v })}>
                  <SelectTrigger><SelectValue placeholder="Selecione" /></SelectTrigger>
                  <SelectContent>
                    {sales.slice(0, 50).map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.id.slice(0, 6)} — {fmt(s.total)} — {dt(s.createdAt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <Label>Motivo</Label>
                  <Select value={form.reason} onValueChange={(v) => setForm({ ...form, reason: v as ReturnReason })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="defeito">Defeito</SelectItem>
                      <SelectItem value="arrependimento">Arrependimento</SelectItem>
                      <SelectItem value="troca">Troca</SelectItem>
                      <SelectItem value="outro">Outro</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Forma de reembolso</Label>
                  <Select value={form.method} onValueChange={(v) => setForm({ ...form, method: v as PaymentMethod })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="dinheiro">Dinheiro</SelectItem>
                      <SelectItem value="pix">PIX</SelectItem>
                      <SelectItem value="credito">Crédito</SelectItem>
                      <SelectItem value="debito">Débito</SelectItem>
                      <SelectItem value="vale">Vale-troca</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div>
                <Label htmlFor="posadvancedtab-campo-1">Observações</Label>
                <Input id="posadvancedtab-campo-1" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
              </div>
              <p className="text-sm">Valor: <strong>{fmt(amount)}</strong></p>
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setOpen(false)}>Cancelar</Button>
              <Button onClick={async () => {
                if (!sale) { toast.error("Selecione uma venda"); return; }
                await a.addReturn({
                  saleId: sale.id,
                  operator: "—",
                  items: sale.items,
                  refundMethod: form.method,
                  refundAmount: sale.total,
                  reason: form.reason,
                  notes: form.notes || undefined,
                });
                toast.success(form.reason === "troca" ? "Troca registrada" : "Devolução registrada");
                setOpen(false);
                setForm({ saleId: "", method: "dinheiro", reason: "defeito", notes: "" });
              }}>Confirmar</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

function todayStr() {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  return d.toISOString().slice(0, 10);
}
function inRange(iso: string, from: string, to: string) {
  const t = new Date(iso).getTime();
  const f = new Date(`${from}T00:00:00`).getTime();
  const e = new Date(`${to}T23:59:59`).getTime();
  return t >= f && t <= e;
}

function downloadCsv(name: string, rows: (string | number)[][]) {
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
}

function ReportsPanel({ sales }: { sales: Sale[] }) {
  const commissions = useCommissions();
  const today = todayStr();
  const past = new Date(); past.setDate(past.getDate() - 30);
  const [from, setFrom] = useState(past.toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const [vendorF, setVendorF] = useState("");

  const filtered = useMemo(
    () => sales.filter((s) => inRange(s.createdAt, from, to) && (!vendorF || (s.vendor ?? "").toLowerCase().includes(vendorF.toLowerCase()))),
    [sales, from, to, vendorF],
  );
  const valid = filtered.filter((s) => s.status === "concluida");
  const canceled = filtered.filter((s) => s.status === "cancelada");

  const byMethod = useMemo(() => {
    const m: Record<string, number> = {};
    valid.forEach((s) => s.payments.forEach((p) => { m[p.method] = (m[p.method] ?? 0) + p.amount; }));
    return m;
  }, [valid]);

  const byVendor = useMemo(() => {
    const m: Record<string, { count: number; total: number; discounts: number }> = {};
    valid.forEach((s) => {
      const k = s.vendor ?? "—";
      m[k] = m[k] ?? { count: 0, total: 0, discounts: 0 };
      m[k].count += 1; m[k].total += s.total; m[k].discounts += s.discount;
    });
    return m;
  }, [valid]);

  const topProducts = useMemo(() => {
    const m: Record<string, { name: string; qty: number; total: number }> = {};
    valid.forEach((s) => s.items.forEach((i) => {
      m[i.productId] = m[i.productId] ?? { name: i.name, qty: 0, total: 0 };
      m[i.productId].qty += i.quantity;
      m[i.productId].total += i.unitPrice * i.quantity;
    }));
    return Object.values(m).sort((a, b) => b.qty - a.qty).slice(0, 10);
  }, [valid]);

  const totalSold = valid.reduce((a, s) => a + s.total, 0);
  const totalDiscounts = valid.reduce((a, s) => a + s.discount, 0);
  const cancelTotal = canceled.reduce((a, s) => a + s.total, 0);
  const periodCommissions = commissions.filter((c) => inRange(c.createdAt, from, to));
  const commissionTotal = periodCommissions.reduce((a, c) => a + c.amount, 0);

  const exportCsv = () => {
    const rows: (string | number)[][] = [
      ["Data", "Venda", "Vendedor", "Cliente", "Total", "Desconto", "Status"],
      ...filtered.map((s) => [
        new Date(s.createdAt).toLocaleString(),
        s.id, s.vendor ?? "—", s.clientId ?? "—",
        s.total.toFixed(2), s.discount.toFixed(2), s.status,
      ]),
    ];
    downloadCsv(`relatorio-pdv_${from}_${to}.csv`, rows);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle className="text-base">Filtros</CardTitle></CardHeader>
        <CardContent>
          <div className="grid gap-2 md:grid-cols-4 items-end">
            <div><Label>De</Label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
            <div><Label>Até</Label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
            <div><Label>Vendedor</Label><Input placeholder="Todos" value={vendorF} onChange={(e) => setVendorF(e.target.value)} /></div>
            <Button variant="outline" onClick={exportCsv}>Exportar CSV</Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-4">
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Vendas válidas</p><p className="text-2xl font-semibold">{valid.length}</p><p className="text-xs">{fmt(totalSold)}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Cancelamentos</p><p className="text-2xl font-semibold">{canceled.length}</p><p className="text-xs">{fmt(cancelTotal)}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Descontos concedidos</p><p className="text-2xl font-semibold">{fmt(totalDiscounts)}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Comissões</p><p className="text-2xl font-semibold">{fmt(commissionTotal)}</p></CardContent></Card>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader><CardTitle className="text-base">Por forma de pagamento</CardTitle></CardHeader>
          <CardContent className="space-y-1 text-sm">
            {Object.entries(byMethod).map(([k, v]) => (
              <div key={k} className="flex justify-between"><span>{k}</span><span>{fmt(v)}</span></div>
            ))}
            {Object.keys(byMethod).length === 0 && <p className="text-muted-foreground">Sem dados</p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Por vendedor</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead>Vendedor</TableHead><TableHead>Vendas</TableHead><TableHead>Total</TableHead><TableHead>Desc.</TableHead></TableRow></TableHeader>
              <TableBody>
                {Object.entries(byVendor).map(([k, v]) => (
                  <TableRow key={k}><TableCell>{k}</TableCell><TableCell>{v.count}</TableCell><TableCell>{fmt(v.total)}</TableCell><TableCell>{fmt(v.discounts)}</TableCell></TableRow>
                ))}
                {Object.keys(byVendor).length === 0 && (
                  <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground">Sem dados</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        <Card className="md:col-span-2">
          <CardHeader><CardTitle className="text-base">Produtos mais vendidos</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead>Produto</TableHead><TableHead>Qtd</TableHead><TableHead>Total</TableHead></TableRow></TableHeader>
              <TableBody>
                {topProducts.map((p) => (
                  <TableRow key={p.name}><TableCell>{p.name}</TableCell><TableCell>{p.qty}</TableCell><TableCell>{fmt(p.total)}</TableCell></TableRow>
                ))}
                {topProducts.length === 0 && (
                  <TableRow><TableCell colSpan={3} className="text-center text-muted-foreground">Sem dados</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function HistoryPanel({ sales, audit }: { sales: Sale[]; audit: AuditEntry[] }) {
  const reservationsById = useReservationsStore((s) => s.reservations);
  const reservations = useMemo(() => Object.values(reservationsById), [reservationsById]);
  const today = todayStr();
  const past = new Date(); past.setDate(past.getDate() - 7);
  const [from, setFrom] = useState(past.toISOString().slice(0, 10));
  const [to, setTo] = useState(today);
  const [operator, setOperator] = useState("");
  const [saleId, setSaleId] = useState("");
  const [action, setAction] = useState<string>("all");

  const actions = useMemo(() => Array.from(new Set(audit.map((e) => e.action))).sort(), [audit]);

  const filtered = useMemo(() => {
    return audit.filter((e) => {
      if (!inRange(e.createdAt, from, to)) return false;
      if (operator && !e.operator.toLowerCase().includes(operator.toLowerCase())) return false;
      if (saleId && !(e.reference ?? "").includes(saleId)) return false;
      if (action !== "all" && e.action !== action) return false;
      return true;
    });
  }, [audit, from, to, operator, saleId, action]);

  const exportCsv = () => {
    const rows: (string | number)[][] = [
      ["Quando", "Operador", "Ação", "Referência", "Valor", "Detalhes"],
      ...filtered.map((e) => [
        new Date(e.createdAt).toLocaleString(),
        e.operator, e.action, e.reference ?? "", e.amount ?? "", e.details ?? "",
      ]),
    ];
    downloadCsv(`historico-pdv_${from}_${to}.csv`, rows);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">Histórico completo do PDV</CardTitle>
            <Button size="sm" variant="outline" onClick={exportCsv}>Exportar CSV</Button>
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid gap-2 md:grid-cols-5 items-end">
            <div><Label>De</Label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
            <div><Label>Até</Label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
            <div><Label>Operador</Label><Input placeholder="Todos" value={operator} onChange={(e) => setOperator(e.target.value)} /></div>
            <div><Label>Venda / Ref.</Label><Input placeholder="ID" value={saleId} onChange={(e) => setSaleId(e.target.value)} /></div>
            <div>
              <Label>Ação</Label>
              <Select value={action} onValueChange={setAction}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas</SelectItem>
                  {actions.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Eventos ({filtered.length})</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Quando</TableHead>
                <TableHead>Operador</TableHead>
                <TableHead>Ação</TableHead>
                <TableHead>Ref.</TableHead>
                <TableHead>Valor</TableHead>
                <TableHead>Detalhes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((e) => (
                <TableRow key={e.id}>
                  <TableCell>{dt(e.createdAt)}</TableCell>
                  <TableCell>{e.operator}</TableCell>
                  <TableCell><Badge variant="outline">{e.action}</Badge></TableCell>
                  <TableCell className="font-mono text-xs">{e.reference ?? "—"}</TableCell>
                  <TableCell>{e.amount != null ? fmt(e.amount) : "—"}</TableCell>
                  <TableCell className="max-w-[280px] truncate">{e.details ?? ""}</TableCell>
                </TableRow>
              ))}
              {filtered.length === 0 && (
                <TableRow><TableCell colSpan={6} className="text-center text-sm text-muted-foreground">Sem eventos no período</TableCell></TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Reservas locais ativas</CardTitle></CardHeader>
        <CardContent>
          {reservations.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma reserva ativa.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Ref</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead>Itens</TableHead>
                  <TableHead>Qtd total</TableHead>
                  <TableHead>Criada</TableHead>
                  <TableHead>Nota</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {reservations.map((r) => (
                  <TableRow key={r.refId}>
                    <TableCell className="font-mono text-xs">{r.refId}</TableCell>
                    <TableCell><Badge variant="outline">{r.kind}</Badge></TableCell>
                    <TableCell>{r.items.length}</TableCell>
                    <TableCell>{r.items.reduce((a, i) => a + i.quantity, 0)}</TableCell>
                    <TableCell>{dt(r.createdAt)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{r.note ?? ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Vendas no período</CardTitle></CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Data</TableHead>
                <TableHead>ID</TableHead>
                <TableHead>Vendedor</TableHead>
                <TableHead>Total</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sales.filter((s) => inRange(s.createdAt, from, to)).map((s) => (
                <TableRow key={s.id}>
                  <TableCell>{dt(s.createdAt)}</TableCell>
                  <TableCell className="font-mono text-xs">{s.id}</TableCell>
                  <TableCell>{s.vendor ?? "—"}</TableCell>
                  <TableCell>{fmt(s.total)}</TableCell>
                  <TableCell><Badge variant={s.status === "cancelada" ? "destructive" : "default"}>{s.status}</Badge></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
