import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { useAccess } from "@/features/access/useAccess";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

import { inventoryErrorInfo, type MovementResult, type MovementRow } from "./api";
import { BLIND_COUNT_LABEL, formatDateTimeBR, formatMoney, formatQty, formatUnitCost, movementKindLabel, originInfo } from "./format";
import { useLocationLabel, useLocations, useMovements, useProductNames, useProductUnits, useReverseMovement, useReversePreview } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, ProductPicker, QueryProblem, type ProductChoice } from "./parts";

const PAGE_SIZE = 50;
const MANUAL_KINDS = new Set(["entry", "output", "adjustment"]);

/** Só o lançamento manual se estorna por aqui (o resto se desfaz pelo documento de origem). */
function isReversible(row: MovementRow): boolean {
  return MANUAL_KINDS.has(row.kind) && row.origin.kind === "estoque_manual" && !row.reversesMovementId && !row.returnedMovementId;
}

/**
 * F5-F2 — extrato do estoque (kardex): data, tipo, produto, depósito, origem (com link para o documento), entrada, saída,
 * saldo e valor. O custo médio depois do movimento fica no detalhe, com 4 casas. Estorno de lançamento manual com prévia.
 */
export function MovementsKardex() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canApprove = can("inventory", "approve");
  const [locationId, setLocationId] = useState("");
  const [product, setProduct] = useState<ProductChoice | null>(null);
  const [detail, setDetail] = useState<MovementRow | null>(null);
  const [reversing, setReversing] = useState<MovementRow | null>(null);

  const query = useMovements({ ...(locationId ? { locationId } : {}), ...(product ? { productId: product.id } : {}), limit: PAGE_SIZE });
  const locations = useLocations();
  const locationLabel = useLocationLabel();
  const productName = useProductNames();
  const unitOf = useProductUnits();

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os movimentos…" />;
  const pages = query.data?.pages ?? [];
  const rows = pages.flatMap((page) => page.items);
  const costVisible = pages[0]?.costVisible === true;

  const columns: Array<DataTableColumn<MovementRow>> = [
    { id: "data", header: "Data", cell: (row) => formatDateTimeBR(row.createdAt, companyZone) },
    { id: "tipo", header: "Tipo", cell: (row) => movementKindLabel(row.kind) },
    { id: "produto", header: "Produto", cell: (row) => <span className="font-medium">{productName(row.productId)}</span> },
    { id: "deposito", header: "Depósito", cell: (row) => locationLabel(row.locationId) },
    {
      id: "origem", header: "Origem",
      cell: (row) => {
        const origin = originInfo(row.origin.kind, row.origin.id);
        return origin.to ? <Link to={origin.to} className="font-medium text-primary underline underline-offset-4">{origin.label}</Link> : origin.label;
      },
    },
    { id: "entrada", header: "Entrada", className: "text-right tabular-nums", cell: (row) => (row.inQtyMilli === undefined ? BLIND_COUNT_LABEL : row.inQtyMilli > 0 ? formatQty(row.inQtyMilli, unitOf(row.productId)) : "—") },
    { id: "saida", header: "Saída", className: "text-right tabular-nums", cell: (row) => (row.outQtyMilli === undefined ? BLIND_COUNT_LABEL : row.outQtyMilli > 0 ? formatQty(row.outQtyMilli, unitOf(row.productId)) : "—") },
    { id: "saldo", header: "Saldo da empresa", className: "text-right tabular-nums", cell: (row) => (row.resultingCompanyQtyMilli === undefined ? "Oculto (contagem cega)" : formatQty(row.resultingCompanyQtyMilli, unitOf(row.productId))) },
    ...(costVisible ? [{
      id: "valor", header: "Valor", className: "text-right tabular-nums",
      cell: (row: MovementRow) => (row.valueCents === undefined ? (row.blindCount ? BLIND_COUNT_LABEL : "—") : formatMoney(row.valueCents)),
    } satisfies DataTableColumn<MovementRow>] : []),
    {
      id: "acoes", header: "Ações",
      cell: (row) => (
        <span className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={`Detalhes do movimento de ${productName(row.productId)}`} onClick={() => setDetail(row)}>Detalhes</Button>
          {canApprove && isReversible(row) ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Estornar movimento de ${productName(row.productId)}`} onClick={() => setReversing(row)}>Estornar</Button>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Depósito" className="w-full sm:w-56">
          <NativeSelect value={locationId} onChange={(event) => setLocationId(event.target.value)}>
            <option value="">Todos os depósitos</option>
            {(locations.data ?? []).map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
          </NativeSelect>
        </Field>
        <div className="w-full sm:w-72"><ProductPicker value={product} onChange={setProduct} /></div>
      </div>

      <DataTable
        label="Movimentos"
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhum movimento encontrado" description="Entradas, saídas, vendas e transferências aparecem aqui assim que acontecerem." action={{ label: "Ir para os saldos", to: "/dashboard/estoque?aba=saldos" }} />}
      />
      {query.hasNextPage ? (
        <div className="flex justify-center">
          <Button type="button" variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "Carregando…" : "Carregar mais"}</Button>
        </div>
      ) : null}

      <SidePanel open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }} title="Detalhe do movimento">
        {detail ? <MovementDetail row={detail} costVisible={costVisible} productName={productName(detail.productId)} locationName={locationLabel(detail.locationId)} unitOf={unitOf} /> : null}
      </SidePanel>
      {reversing ? <ReverseDialog row={reversing} productName={productName(reversing.productId)} unitOf={unitOf} onClose={() => setReversing(null)} /> : null}
    </div>
  );
}

type UnitOf = (productId: string) => string | undefined;

function MovementDetail({ row, costVisible, productName, locationName, unitOf }: { row: MovementRow; costVisible: boolean; productName: string; locationName: string; unitOf: UnitOf }) {
  const companyZone = useCompanyZone();
  const origin = originInfo(row.origin.kind, row.origin.id);
  const entries: Array<[string, ReactNode]> = [
    ["Produto", productName],
    ["Data e hora", formatDateTimeBR(row.createdAt, companyZone)],
    ["Tipo", movementKindLabel(row.kind)],
    ["Depósito", locationName],
    ["Origem", origin.to ? <Link to={origin.to} className="text-primary underline underline-offset-4">{origin.label}</Link> : origin.label],
    ["Quantidade", row.inQtyMilli === undefined || row.outQtyMilli === undefined ? BLIND_COUNT_LABEL : row.inQtyMilli > 0 ? `Entrada de ${formatQty(row.inQtyMilli, unitOf(row.productId))}` : `Saída de ${formatQty(row.outQtyMilli, unitOf(row.productId))}`],
    ["Saldo da empresa depois", row.resultingCompanyQtyMilli === undefined ? "Oculto (contagem cega)" : formatQty(row.resultingCompanyQtyMilli, unitOf(row.productId))],
    ...(row.reason ? [["Motivo", row.reason] as [string, ReactNode]] : []),
    ...(row.reversesMovementId ? [["Estorno de", "Este movimento desfaz outro lançamento."] as [string, ReactNode]] : []),
    ...(costVisible ? [
      ["Valor do movimento", row.valueCents === undefined ? (row.blindCount ? BLIND_COUNT_LABEL : "—") : formatMoney(row.valueCents)] as [string, ReactNode],
      ["Valor em estoque depois (empresa)", row.resultingValueCents === undefined ? (row.blindCount ? BLIND_COUNT_LABEL : "—") : formatMoney(row.resultingValueCents)] as [string, ReactNode],
      ["Custo médio depois do movimento", row.averageUnitCost === undefined ? (row.blindCount ? BLIND_COUNT_LABEL : "—") : formatUnitCost(row.averageUnitCost)] as [string, ReactNode],
    ] : []),
  ];
  return (
    <dl className="space-y-3 text-sm">
      {entries.map(([term, value]) => (
        <div key={term} className="space-y-0.5"><dt className="text-muted-foreground">{term}</dt><dd className="break-words font-medium tabular-nums">{value}</dd></div>
      ))}
    </dl>
  );
}

function ReverseDialog({ row, productName, unitOf, onClose }: { row: MovementRow; productName: string; unitOf: UnitOf; onClose: () => void }) {
  const formId = useId();
  const preview = useReversePreview(row.id);
  const reverse = useReverseMovement();
  const attempt = useAttemptKey("estorno");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [done, setDone] = useState<MovementResult | null>(null);
  const data = preview.data;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!data || reverse.isPending || refreshing) return;
    setProblem(null);
    if (reason.trim() === "") return setProblem("Diga o motivo do estorno.");
    const idempotencyKey = attempt.keyFor(`${row.id}:${data.previewHash}:${reason.trim()}`);
    reverse.mutate({ id: row.id, idempotencyKey, previewHash: data.previewHash, reason: reason.trim() }, {
      onSuccess: (result) => { attempt.reset(); setDone(result); toast.success("Movimento estornado."); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        setProblem(info.message);
        if (info.stale) {
          // A prévia perdeu a validade: recarrega e só libera o botão quando a prévia nova já está na tela.
          setRefreshing(true);
          void preview.refetch().then(() => setRefreshing(false));
        }
      },
    });
  }

  const movement = done?.movements[0];
  return (
    <SidePanel
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Estornar movimento"
      footer={done ? <Button type="button" onClick={onClose}>Fechar</Button> : (
        <>
          <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
          <Button type="submit" form={formId} variant="destructive" disabled={!data || reverse.isPending || refreshing} aria-busy={reverse.isPending || refreshing}>
            {reverse.isPending ? "Estornando…" : refreshing ? "Atualizando a prévia…" : "Confirmar estorno"}
          </Button>
        </>
      )}
    >
      {done ? (
        <div className="space-y-2" role="status">
          <p className="font-medium">Estorno feito.</p>
          {done.costVisible && movement?.valueCents !== undefined ? (
            <p data-testid="valor-real" className="text-sm tabular-nums">{`Valor real do estorno: ${formatMoney(movement.valueCents)}`}</p>
          ) : <p className="text-sm text-muted-foreground">Custo: sem permissão para ver.</p>}
        </div>
      ) : (
        <form id={formId} onSubmit={submit} noValidate className="space-y-4">
          <p className="text-sm">{`${movementKindLabel(row.kind)} de ${productName}: ${row.inQtyMilli === undefined || row.outQtyMilli === undefined ? BLIND_COUNT_LABEL : row.inQtyMilli > 0 ? formatQty(row.inQtyMilli, unitOf(row.productId)) : formatQty(row.outQtyMilli, unitOf(row.productId))}`}</p>
          {preview.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a prévia do estorno…</p> : null}
          {preview.isError ? <InlineError>{inventoryErrorInfo(preview.error).message}</InlineError> : null}
          {data ? (
            <div className="space-y-2 rounded-md border border-border p-3 text-sm">
              <p className="font-medium">{data.direction === "out" ? `Vai sair do estoque: ${formatQty(data.qtyMilli, unitOf(row.productId))}` : `Vai voltar ao estoque: ${formatQty(data.qtyMilli, unitOf(row.productId))}`}</p>
              {data.estimatedValueCents !== undefined ? (
                <>
                  <p data-testid="valor-estimado" className="tabular-nums">
                    {`Valor estimado: ${formatMoney(data.estimatedValueCents)} `}
                    <span className="text-muted-foreground">(estimado; o valor real aparece depois de confirmar)</span>
                  </p>
                  {data.originalValueCents !== undefined ? <p className="tabular-nums text-muted-foreground">{`Valor do movimento original: ${formatMoney(data.originalValueCents)}`}</p> : null}
                </>
              ) : <p className="text-muted-foreground">Custo: sem permissão para ver.</p>}
            </div>
          ) : null}
          <Field label="Motivo">
            <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <InlineError>{problem}</InlineError>
        </form>
      )}
    </SidePanel>
  );
}
