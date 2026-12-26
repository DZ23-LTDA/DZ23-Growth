import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { SearchPicker } from "@/features/sales/SearchPicker";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";

import { SERVICE_ORDER_STATUSES, serviceOrderErrorInfo, type ServiceOrder, type ServiceOrderListParams, type ServiceOrderStatus } from "./api";
import { brl, dateTimeBr } from "./format";
import { useCustomerNames, useCustomerOptions, useServiceOrders } from "./hooks";
import { COUNTER_LABELS, osPath } from "./labels";
import { ServiceOrderForm } from "./ServiceOrderForm";
import { StatusBadge } from "./StatusBadge";
import { TechnicianSelect } from "./TechnicianSelect";

export const SERVICE_ORDERS_PAGE_SIZE = 50;
const NO_ORDERS: readonly ServiceOrder[] = [];
const noop = (): void => undefined;

/**
 * F5-E5 — lista das ordens de serviço: contadores por estado (do servidor), filtros de estado, técnico, cliente e período, tabela em
 * tela larga e cartões em 390 px. Estado, total e contadores vêm do servidor; a tela só mostra.
 */
export function ServiceOrdersList() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const wide = useWideLayout();
  const navigate = useNavigate();
  const canView = can("service_orders", "view");
  const canCreate = can("service_orders", "create");

  const [status, setStatus] = useState<ServiceOrderStatus | null>(null);
  const [technician, setTechnician] = useState("");
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [customerText, setCustomerText] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [formOpen, setFormOpen] = useState(false);
  // F5-H3: `?novo=1` (atalho "Nova OS" e missão da primeira OS) abre o formulário, só para quem pode criar OS.
  useRecordFromUrl({ records: NO_ORDERS, ready: true, onOpen: noop, onCreate: () => setFormOpen(true), createResource: "service_orders" });
  // P-b: o técnico é escolhido numa lista (pelo nome): o id vai direto para a consulta, sem esperar a digitação.
  const technicianApplied = technician;

  const params: ServiceOrderListParams = {
    limit: SERVICE_ORDERS_PAGE_SIZE,
    offset: (page - 1) * SERVICE_ORDERS_PAGE_SIZE,
    ...(status ? { status } : {}),
    ...(technicianApplied ? { technicianMemberId: technicianApplied } : {}),
    ...(customerId ? { customerPartyId: customerId } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const query = useServiceOrders(params, canView);
  const orders = query.data?.orders ?? NO_ORDERS;
  const canSeeNames = can("customers") || can("suppliers");
  const names = useCustomerNames(useMemo(() => orders.map((order) => order.customerPartyId), [orders]));
  const filtered = status !== null || technicianApplied !== "" || customerId !== null || from !== "" || to !== "";

  const clearFilters = () => {
    setStatus(null);
    setTechnician("");
    setCustomerId(null);
    setCustomerText("");
    setFrom("");
    setTo("");
    setPage(1);
  };

  if (!canView) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as ordens de serviço. Peça acesso a quem administra a empresa." />;
  }

  const customerName = (order: ServiceOrder): string => names.get(order.customerPartyId) ?? (canSeeNames ? "Cliente" : `Cliente: ${RESTRICTED.toLowerCase()}`);

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as ordens de serviço…" />;
    if (query.isError) {
      const info = serviceOrderErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as ordens de serviço. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as ordens de serviço" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (orders.length === 0) {
      return filtered ? (
        <ScreenState kind="empty" headingLevel="h2" title="Nenhuma OS com estes filtros" description="Tire um filtro ou abra uma nova OS." action={{ label: "Limpar filtros", onClick: clearFilters }} />
      ) : (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma ordem de serviço ainda"
          description="Quando o cliente trouxer um equipamento ou pedir um serviço, abra a OS aqui: itens, fotos, aceite e faturamento ficam no mesmo lugar."
          {...(canCreate ? { action: { label: "Abrir a primeira OS", onClick: () => setFormOpen(true) } } : {})}
        />
      );
    }
    if (!wide) {
      return (
        <ul aria-label="Ordens de serviço" className="space-y-3">
          {orders.map((order) => (
            <li key={order.id}>
              <article aria-label={order.number} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="font-semibold">{order.number}</p>
                  <StatusBadge status={order.status} />
                </div>
                <p className="break-words text-sm">{customerName(order)}</p>
                {order.equipment ? <p className="break-words text-xs text-muted-foreground">{order.equipment.description}</p> : null}
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold tabular-nums">{brl(order.totalCents)}</p>
                  <Link to={osPath(order.id)} aria-label={`Abrir ${order.number}`} className="inline-flex min-h-9 items-center text-sm font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Abrir</Link>
                </div>
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table aria-label="Ordens de serviço" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2">Número</th>
              <th scope="col" className="px-3 py-2">Cliente</th>
              <th scope="col" className="px-3 py-2">Equipamento</th>
              <th scope="col" className="px-3 py-2">Estado</th>
              <th scope="col" className="px-3 py-2">Aberta em</th>
              <th scope="col" className="px-3 py-2 text-right">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {orders.map((order) => (
              <tr key={order.id} data-order-id={order.id}>
                <td className="whitespace-nowrap px-3 py-2 align-top font-medium">
                  <Link to={osPath(order.id)} aria-label={`Abrir ${order.number}`} className="text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{order.number}</Link>
                </td>
                <td className="max-w-[16rem] break-words px-3 py-2 align-top">{customerName(order)}</td>
                <td className="max-w-[16rem] break-words px-3 py-2 align-top">{order.equipment?.description ?? "—"}</td>
                <td className="px-3 py-2 align-top"><StatusBadge status={order.status} /></td>
                <td className="whitespace-nowrap px-3 py-2 align-top tabular-nums">{dateTimeBr(order.createdAt, companyZone)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(order.totalCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const total = query.data?.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / SERVICE_ORDERS_PAGE_SIZE));
  const counts = query.data?.counts;
  const pressed = (on: boolean) => (on ? "default" : "outline");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Equipamentos e serviços em andamento: abra, execute, colha o aceite do cliente e fature.</p>
        {canCreate ? <Button type="button" onClick={() => setFormOpen(true)}>Nova OS</Button> : null}
      </div>

      {counts ? (
        <div role="group" aria-label="Resumo por estado" className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {SERVICE_ORDER_STATUSES.map((value) => (
            <div key={value} className="rounded-lg border border-border p-3">
              <p className="text-xs text-muted-foreground">{COUNTER_LABELS[value]}</p>
              <p className="text-2xl font-semibold tabular-nums">{counts[value]}</p>
            </div>
          ))}
        </div>
      ) : null}

      <div role="group" aria-label="Filtros" className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {SERVICE_ORDER_STATUSES.map((value) => (
            <Button key={value} type="button" size="sm" variant={pressed(status === value)} aria-pressed={status === value} onClick={() => { setStatus((current) => (current === value ? null : value)); setPage(1); }}>
              {COUNTER_LABELS[value]}
            </Button>
          ))}
          {filtered ? <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>Limpar filtros</Button> : null}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <TechnicianSelect value={technician} onChange={(value) => { setTechnician(value); setPage(1); }} emptyLabel="Todos os técnicos" />
          {can("customers") ? <SearchPicker
            label="Cliente"
            value={customerText}
            chosen={customerId !== null}
            onChange={(text) => { setCustomerText(text); setCustomerId(null); setPage(1); }}
            useResults={useCustomerOptions}
            onPick={(option) => { setCustomerId(option.id); setCustomerText(option.label); setPage(1); }}
            listLabel="Clientes encontrados"
            placeholder="Digite o nome do cliente"
          /> : <RestrictedField label="Cliente" what="você não vê os clientes, então não dá para filtrar por eles" />}
          <Field label="Criadas a partir de">
            <Input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} />
          </Field>
          <Field label="Criadas até">
            <Input type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} />
          </Field>
        </div>
      </div>

      {body()}

      {query.isSuccess && total > SERVICE_ORDERS_PAGE_SIZE ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}

      <ServiceOrderForm open={formOpen} onOpenChange={setFormOpen} onSaved={(order) => navigate(osPath(order.id))} />
    </div>
  );
}
