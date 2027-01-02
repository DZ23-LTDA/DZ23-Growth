import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Pencil, Search } from "lucide-react";

import { MetricValue } from "@/components/ds/MetricValue";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { SearchPicker } from "@/features/sales/SearchPicker";

import { FINANCE_ORIGINS, LOCKED_ORIGINS } from "../../../backend/shared/src/finance";

import { financeErrorInfo, type FinanceDirection, type FinanceOrigin, type TitleListItem, type TitleListParams, type TitleStatusFilter } from "./api";
import type { ChargeTarget } from "./ChargeDialog";
import { brl, dateBr, ORIGIN_LABELS, originBadge, originHref, STATUS_LABELS, visibleStatus } from "./format";
import { partyResource, partyResultsHook, useBankAccounts, useCategories, useCostCenters, useTitles } from "./hooks";
import type { RenegotiateTarget } from "./RenegotiateDialog";
import type { SettleTarget } from "./SettleDialog";

export const TITLES_PAGE_SIZE = 50;

export interface TitlesListProps {
  direction: FinanceDirection;
  onOpen: (item: TitleListItem) => void;
  onNew: () => void;
  onEdit: (item: TitleListItem) => void;
  onSettle: (targets: SettleTarget[]) => void;
  onRenegotiate: (items: RenegotiateTarget[]) => void;
  onCharge: (targets: ChargeTarget[]) => void;
  onDelete: (items: Array<{ installmentId: string; description: string }>) => void;
}

interface Filters {
  status: TitleStatusFilter | "";
  dueFrom: string;
  dueTo: string;
  competence: string;
  partyId: string;
  partyName: string;
  categoryId: string;
  costCenterId: string;
  bankAccountId: string;
  origin: FinanceOrigin | "";
  q: string;
}

const NO_FILTERS: Filters = { status: "", dueFrom: "", dueTo: "", competence: "", partyId: "", partyName: "", categoryId: "", costCenterId: "", bankAccountId: "", origin: "", q: "" };
const STATUS_OPTIONS: Array<[TitleStatusFilter | "", string]> = [
  ["", "Todas"], ["aberta", "Abertas"], ["vencida", "Vencidas"], ["parcial", "Pagas em parte"], ["paga", "Pagas"], ["cancelada", "Canceladas"], ["renegociada", "Renegociadas"],
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/u;
const STATUS_FROM_URL: Readonly<Record<string, TitleStatusFilter>> = { vencida: "vencida", vencido: "vencida", aberta: "aberta", aberto: "aberta" };

/** Filtros que os links "de onde veio" (fluxo de caixa e DRE) mandam no endereço: `situacao`, `competencia`, `categoria`. Valor inválido é ignorado. */
function filtersFromUrl(params: URLSearchParams): Filters {
  const status = STATUS_FROM_URL[(params.get("situacao") ?? "").toLowerCase()];
  const competence = params.get("competencia") ?? "";
  const category = params.get("categoria") ?? "";
  return {
    ...NO_FILTERS,
    ...(status ? { status } : {}),
    ...(MONTH.test(competence) ? { competence } : {}),
    ...(UUID.test(category) ? { categoryId: category } : {}),
  };
}

const isOpen = (item: TitleListItem) => item.status === "aberta" || item.status === "parcial";
const isLocked = (item: TitleListItem) => (LOCKED_ORIGINS as readonly string[]).includes(item.origin);
const titleName = (item: TitleListItem) => item.description;

function useDebounced<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (Object.is(value, debounced)) return undefined;
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, debounced, delay]);
  return debounced;
}

/**
 * F3-I1 — lista de contas a receber ou a pagar: filtros (situação, vencimento, competência, pessoa, categoria,
 * centro, conta, origem e busca), totais do filtro vindos do servidor (total, pago, em aberto, vencido; só somam
 * o que o perfil vê) e seleção múltipla para "Marcar como pago", "Cobrar" e "Renegociar". Em 390 px vira cartões.
 * Quem diz que uma parcela está vencida é o servidor (fuso da empresa): a tela não calcula o atraso.
 */
export function TitlesList({ direction, onOpen, onNew, onEdit, onSettle, onRenegotiate, onCharge, onDelete }: TitlesListProps) {
  const { can } = useAccess();
  const wide = useWideLayout();
  const resource = direction === "receber" ? "finance_receivables" : "finance_payables";
  const canCreate = can(resource, "create");
  const canEdit = can(resource, "edit");
  const canDelete = can(resource, "delete");
  const canApprove = can(resource, "approve");
  const canCharge = direction === "receber" && can("charges", "create");
  // F3-I6: contas a pagar escolhidas vão para um lote novo (aprovação por alçada).
  const canBatch = direction === "pagar" && can("payment_batches", "create");
  const navigate = useNavigate();

  // Lidos uma vez ao montar (valor inicial): quem chega de um link do fluxo ou do DRE já vê a lista filtrada.
  const [urlParams] = useSearchParams();
  const [fromUrl] = useState(() => filtersFromUrl(urlParams));
  const [filters, setFilters] = useState<Filters>(fromUrl);
  const [page, setPage] = useState(1);
  const [moreFilters, setMoreFilters] = useState(Boolean(fromUrl.competence || fromUrl.categoryId));
  const [selected, setSelected] = useState<Map<string, TitleListItem>>(new Map());
  const q = useDebounced(filters.q.trim(), 300);

  const params: TitleListParams = {
    direction,
    page,
    pageSize: TITLES_PAGE_SIZE,
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.dueFrom ? { dueFrom: filters.dueFrom } : {}),
    ...(filters.dueTo ? { dueTo: filters.dueTo } : {}),
    ...(filters.competence ? { competence: filters.competence } : {}),
    ...(filters.partyId ? { partyId: filters.partyId } : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.costCenterId ? { costCenterId: filters.costCenterId } : {}),
    ...(filters.bankAccountId ? { bankAccountId: filters.bankAccountId } : {}),
    ...(filters.origin ? { origin: filters.origin } : {}),
    ...(q ? { q } : {}),
  };
  const query = useTitles(params);
  const categories = useCategories();
  const costCenters = useCostCenters();
  const accounts = useBankAccounts();

  const patch = (next: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...next }));
    setPage(1);
    setSelected(new Map());
  };
  const filtered = JSON.stringify({ ...filters, q }) !== JSON.stringify(NO_FILTERS);

  const toggle = (item: TitleListItem) => setSelected((current) => {
    const next = new Map(current);
    if (next.has(item.installmentId)) next.delete(item.installmentId);
    else next.set(item.installmentId, item);
    return next;
  });

  const chosen = [...selected.values()];
  const chosenOpen = chosen.filter(isOpen);
  const toSettle = (item: TitleListItem): SettleTarget => ({
    installmentId: item.installmentId,
    description: item.installments > 1 && !/parcela\s*\d/iu.test(item.description) ? `${item.description} · parcela ${item.number}/${item.installments}` : item.description,
    dueDate: item.dueDate,
    openCents: item.openCents,
    direction: item.direction,
    expectedBankAccountId: item.expectedBankAccountId,
    paymentMethod: item.paymentMethod,
  });

  const items = query.data?.items ?? [];
  const totals = query.data?.totals;
  const counts = useMemo(() => ({ total: query.data?.total ?? 0 }), [query.data?.total]);
  const lastPage = Math.max(1, Math.ceil(counts.total / TITLES_PAGE_SIZE));
  const label = direction === "receber" ? "a receber" : "a pagar";

  const canDeleteItem = (item: TitleListItem) => canDelete && !isLocked(item) && item.status === "aberta" && item.paidCents === 0;
  const statusBadge = (item: TitleListItem) => {
    const status = visibleStatus(item);
    const tone = status === "vencida" ? "bg-danger/10 text-danger" : status === "paga" ? "bg-success/10 text-success" : "bg-muted text-foreground";
    return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{STATUS_LABELS[status]}</span>;
  };
  const seal = (item: TitleListItem) => {
    const text = originBadge(item.origin, item.documentNumber);
    if (!text) return null;
    const href = originHref(item.origin, item.originRef);
    return href
      ? <Link to={href} className="inline-flex rounded-full border border-border px-2 py-0.5 text-xs text-primary underline-offset-4 hover:underline">{text}</Link>
      : <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-xs">{text}</span>;
  };
  const installmentText = (item: TitleListItem) => (item.installments > 1 ? `Parcela ${item.number} de ${item.installments}` : "");

  const metric = (title: string, cents: number) => (
    <dl className="min-w-0 space-y-1">
      <dt className="text-sm text-muted-foreground">{title}</dt>
      <dd>
        <MetricValue status="ok" value={cents / 100} format="brl" source={`Contas ${label}, soma do filtro atual (servidor)`} />
      </dd>
    </dl>
  );

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as contas…" />;
    if (query.isError) {
      const info = financeErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui estas contas. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as contas" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (items.length === 0) {
      const newLabel = direction === "receber" ? "Nova conta a receber" : "Nova conta a pagar";
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title={filtered ? "Nenhuma conta com estes filtros" : `Nenhuma conta ${label}`}
          description={filtered ? "Tente outros filtros ou limpe a busca." : direction === "receber" ? "Lance o que seus clientes vão pagar. Vendas e contratos criam contas a receber sozinhos." : "Lance o que você vai pagar. Compras e comissões criam contas a pagar sozinhas."}
          {...(filtered ? { action: { label: "Limpar filtros", onClick: () => patch(NO_FILTERS) } } : canCreate ? { action: { label: newLabel, onClick: onNew } } : {})}
        />
      );
    }
    if (!wide) {
      return (
        <ul data-testid="finance-mobile-list" aria-label={`Contas ${label}`} className="space-y-3">
          {items.map((item) => (
            <li key={item.installmentId}>
              <article aria-label={titleName(item)} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-start gap-3">
                  <label className="ux-caixa-alvo"><input type="checkbox" className="size-5 accent-primary" aria-label={`Selecionar ${titleName(item)}`} checked={selected.has(item.installmentId)} onChange={() => toggle(item)} /></label>
                  <div className="min-w-0 flex-1 space-y-1">
                    <button type="button" aria-label={`Abrir ${titleName(item)}`} className="block max-w-full break-words text-left text-sm font-semibold underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onOpen(item)}>
                      {titleName(item)}
                    </button>
                    {item.partyName ? <p className="text-sm text-muted-foreground">{item.partyName}</p> : null}
                    {installmentText(item) ? <p className="text-xs text-muted-foreground">{installmentText(item)}</p> : null}
                  </div>
                  <p className="shrink-0 text-sm font-semibold tabular-nums">{brl(item.amountCents)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{`Vence em ${dateBr(item.dueDate)}`}</span>
                  {statusBadge(item)}
                  {seal(item)}
                </div>
                {item.paidCents > 0 ? <p className="text-xs text-muted-foreground">{`Pago ${brl(item.paidCents)} · em aberto ${brl(item.openCents)}`}</p> : null}
                <div className="flex flex-wrap gap-2">
                  {canEdit && isOpen(item) ? <Button type="button" size="sm" onClick={() => onSettle([toSettle(item)])}>Marcar como pago</Button> : null}
                  {canEdit ? <Button type="button" size="sm" variant="outline" onClick={() => onEdit(item)}>Editar</Button> : null}
                  {canDeleteItem(item) ? <Button type="button" size="sm" variant="ghost" onClick={() => onDelete([{ installmentId: item.installmentId, description: titleName(item) }])}>Excluir</Button> : null}
                </div>
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="overflow-x-auto rounded-lg border border-border">
        <table data-testid="finance-desktop-table" aria-label={`Contas ${label}`} className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="w-10 px-3 py-2"><span className="sr-only">Selecionar</span></th>
              <th scope="col" className="px-3 py-2">Vencimento</th>
              <th scope="col" className="px-3 py-2">Descrição</th>
              <th scope="col" className="px-3 py-2">Situação</th>
              <th scope="col" className="px-3 py-2 text-right">Valor</th>
              <th scope="col" className="px-3 py-2 text-right">Em aberto</th>
              <th scope="col" className="px-3 py-2"><span className="sr-only">Ações</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((item) => (
              <tr key={item.installmentId} className={selected.has(item.installmentId) ? "bg-primary/5" : undefined}>
                <td className="px-3 py-2"><label className="ux-caixa-alvo"><input type="checkbox" className="size-4 accent-primary" aria-label={`Selecionar ${titleName(item)}`} checked={selected.has(item.installmentId)} onChange={() => toggle(item)} /></label></td>
                <td className="whitespace-nowrap px-3 py-2">{dateBr(item.dueDate)}</td>
                <td className="max-w-[22rem] px-3 py-2">
                  <button type="button" aria-label={`Abrir ${titleName(item)}`} className="block max-w-full truncate text-left font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onOpen(item)}>
                    {titleName(item)}
                  </button>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    {item.partyName ? <span>{item.partyName}</span> : null}
                    {installmentText(item) ? <span>{installmentText(item)}</span> : null}
                    {seal(item)}
                  </span>
                </td>
                <td className="px-3 py-2">{statusBadge(item)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{brl(item.amountCents)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">{brl(item.openCents)}</td>
                <td className="px-3 py-2">
                  <div className="flex justify-end gap-1">
                    {canEdit && isOpen(item) ? <Button type="button" size="sm" aria-label={`Marcar como pago ${titleName(item)}`} onClick={() => onSettle([toSettle(item)])}>Marcar como pago</Button> : null}
                    {canEdit ? <Button type="button" size="icon" variant="ghost" aria-label={`Editar ${titleName(item)}`} onClick={() => onEdit(item)}><Pencil className="size-4" aria-hidden="true" /></Button> : null}
                    {canDeleteItem(item) ? <Button type="button" size="sm" variant="ghost" aria-label={`Excluir ${titleName(item)}`} onClick={() => onDelete([{ installmentId: item.installmentId, description: titleName(item) }])}>Excluir</Button> : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {totals ? (
        <div role="group" aria-label="Totais do filtro" className="grid grid-cols-2 gap-3 rounded-lg border border-border p-3 lg:grid-cols-4">
          {metric("Total", totals.amountCents)}
          {metric("Pago", totals.paidCents)}
          {metric("Em aberto", totals.openCents)}
          {metric("Vencido", totals.overdueCents)}
        </div>
      ) : null}
      {totals ? <p className="text-xs text-muted-foreground">Esta lista mostra a situação de hoje, também das contas de meses já fechados.</p> : null}
      {query.data?.partial ? <p className="text-xs text-muted-foreground">Os totais somam só o que o seu perfil de acesso enxerga.</p> : null}

      <section aria-label="Filtros" className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-[1fr_12rem_auto]">
          <div className="relative">
            <Field label="Buscar">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
                <Input className="pl-8" value={filters.q} placeholder="Descrição, pessoa ou número" onChange={(event) => patch({ q: event.target.value })} />
              </div>
            </Field>
          </div>
          <Field label="Situação">
            <NativeSelect value={filters.status} onChange={(event) => patch({ status: event.target.value as TitleStatusFilter | "" })}>
              {STATUS_OPTIONS.map(([value, text]) => <option key={value || "todas"} value={value}>{text}</option>)}
            </NativeSelect>
          </Field>
          <div className="flex items-end gap-2">
            <Button type="button" variant="outline" aria-expanded={moreFilters} onClick={() => setMoreFilters((value) => !value)}>Mais filtros</Button>
            {filtered ? <Button type="button" variant="ghost" onClick={() => patch(NO_FILTERS)}>Limpar</Button> : null}
          </div>
        </div>
        {moreFilters ? (
          <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Vencimento de"><Input type="date" value={filters.dueFrom} onChange={(event) => patch({ dueFrom: event.target.value })} /></Field>
            <Field label="Vencimento até"><Input type="date" value={filters.dueTo} onChange={(event) => patch({ dueTo: event.target.value })} /></Field>
            <Field label="Competência"><Input type="month" value={filters.competence} onChange={(event) => patch({ competence: event.target.value })} /></Field>
            <Field label="Categoria">
              <NativeSelect value={filters.categoryId} onChange={(event) => patch({ categoryId: event.target.value })}>
                <option value="">Todas</option>
                {(categories.data ?? []).filter((category) => category.kind === (direction === "receber" ? "receita" : "despesa")).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Centro de custo">
              <NativeSelect value={filters.costCenterId} onChange={(event) => patch({ costCenterId: event.target.value })}>
                <option value="">Todos</option>
                {(costCenters.data ?? []).map((center) => <option key={center.id} value={center.id}>{center.name}</option>)}
              </NativeSelect>
            </Field>
            {can("bank_accounts") ? <Field label="Conta">
              <NativeSelect value={filters.bankAccountId} onChange={(event) => patch({ bankAccountId: event.target.value })}>
                <option value="">Todas</option>
                {(accounts.data ?? []).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
              </NativeSelect>
            </Field> : <RestrictedField label="Conta" what="você não vê as contas bancárias" />}
            <Field label="Origem">
              <NativeSelect value={filters.origin} onChange={(event) => patch({ origin: event.target.value as FinanceOrigin | "" })}>
                <option value="">Todas</option>
                {FINANCE_ORIGINS.map((origin) => <option key={origin} value={origin}>{ORIGIN_LABELS[origin]}</option>)}
              </NativeSelect>
            </Field>
            <div className="sm:col-span-2">
              {can(partyResource(direction)) ? <SearchPicker
                label={direction === "receber" ? "Cliente" : "Fornecedor"}
                value={filters.partyName}
                chosen={Boolean(filters.partyId)}
                listLabel="Pessoas encontradas"
                placeholder="Digite o nome"
                onChange={(text) => patch({ partyName: text, partyId: "" })}
                onPick={(option) => patch({ partyId: option.id, partyName: option.label })}
                useResults={partyResultsHook(direction)}
              /> : <RestrictedField label={direction === "receber" ? "Cliente" : "Fornecedor"} what={direction === "receber" ? "você não vê os clientes" : "você não vê os fornecedores"} />}
            </div>
          </div>
        ) : null}
      </section>

      {chosen.length > 0 ? (
        <div role="region" aria-label="Ações para as contas escolhidas" className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
          <p className="mr-auto text-sm font-medium" aria-live="polite">{chosen.length === 1 ? "1 selecionada" : `${chosen.length} selecionadas`}</p>
          {canEdit && chosenOpen.length > 0 ? <Button type="button" size="sm" onClick={() => onSettle(chosenOpen.map(toSettle))}>Marcar como pago</Button> : null}
          {canCharge && chosenOpen.length > 0 ? <Button type="button" size="sm" variant="outline" onClick={() => onCharge(chosenOpen.map((item) => ({ installmentId: item.installmentId, description: toSettle(item).description, openCents: item.openCents })))}>Cobrar</Button> : null}
          {canBatch && chosenOpen.length > 0 ? (
            <Button type="button" size="sm" variant="outline" onClick={() => navigate(`/dashboard/pagamentos?novo=1&parcelas=${chosenOpen.map((item) => item.installmentId).join(",")}`)}>Pôr em lote</Button>
          ) : null}
          {canApprove && chosenOpen.length > 0 && chosenOpen.every((item) => !isLocked(item) && item.partyId) ? (
            <Button type="button" size="sm" variant="outline" onClick={() => onRenegotiate(chosenOpen.map((item) => ({ installmentId: item.installmentId, description: toSettle(item).description, dueDate: item.dueDate, openCents: item.openCents, partyId: item.partyId, direction: item.direction })))}>Renegociar</Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Map())}>Limpar seleção</Button>
        </div>
      ) : null}

      {body()}

      {counts.total > TITLES_PAGE_SIZE ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2 text-sm">
          <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => { setPage((value) => value - 1); setSelected(new Map()); }}>Anterior</Button>
          <span>{`Página ${page} de ${lastPage}`}</span>
          <Button type="button" variant="outline" size="sm" disabled={page >= lastPage} onClick={() => { setPage((value) => value + 1); setSelected(new Map()); }}>Próxima</Button>
        </nav>
      ) : null}
    </div>
  );
}
