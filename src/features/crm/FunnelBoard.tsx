import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { CalendarDays, FileText, GripVertical, UserRound } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";

import { useWideLayout } from "@/components/ds/useWideLayout";
import { NativeSelect } from "@/features/catalog/fields";
import { cn } from "@/lib/utils";

import { countText, formatDateBR, formatMoneyCents } from "./format";
import { formatProbability, groupByStage, type CrmOpportunity, type CrmPipeline, type CrmStage, type FunnelColumn } from "./api";

export interface FunnelBoardProps {
  pipeline: CrmPipeline;
  opportunities: readonly CrmOpportunity[];
  /** Nome do cliente vinculado (a C7 devolve só o id). */
  partyName: (id: string | undefined) => string | undefined;
  salespersonName: (id: string | undefined) => string | undefined;
  /** Pode arrastar este cartão (vendas: editar e, no "só os seus", só o próprio). */
  canMove: (opportunity: CrmOpportunity) => boolean;
  /** Soltou noutra etapa: quem chama decide (perda pede motivo) e grava. */
  onMove: (opportunity: CrmOpportunity, stage: CrmStage, position: number) => void;
  onOpen: (opportunity: CrmOpportunity) => void;
}

const STAGE_PREFIX = "etapa:";
const CARD_PREFIX = "oportunidade:";

/**
 * F2-G10 — quadro do funil (Kanban) no domínio novo.
 *
 * Mover: arrastar com o mouse/toque (`PointerSensor`) ou pelo teclado (`KeyboardSensor` do
 * @dnd-kit): na alça "Mover …", espaço pega o cartão, setas esquerda/direita escolhem a etapa,
 * espaço solta e Esc cancela, com anúncios em português para o leitor de tela. Quem não arrasta
 * (WCAG 2.5.7) move pelo painel da oportunidade ("Mover para a etapa").
 * Abaixo de 640 px as colunas viram uma lista por etapa com seletor (sem rolagem lateral).
 */
export function FunnelBoard(props: FunnelBoardProps) {
  const wide = useWideLayout();
  const columns = useMemo(() => groupByStage(props.pipeline, props.opportunities), [props.pipeline, props.opportunities]);
  return wide ? <WideBoard {...props} columns={columns} /> : <NarrowBoard {...props} columns={columns} />;
}

type BoardProps = FunnelBoardProps & { columns: FunnelColumn[] };

function WideBoard({ columns, partyName, salespersonName, canMove, onMove, onOpen }: BoardProps) {
  const [activeId, setActiveId] = useState<string | null>(null);
  // Etapa escolhida pelas setas durante a movimentação pelo teclado (null = mouse/toque).
  const keyboardTarget = useRef<string | null>(null);
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  const byId = useMemo(() => {
    const map = new Map<string, CrmOpportunity>();
    columns.forEach((column) => column.items.forEach((item) => map.set(item.id, item)));
    return map;
  }, [columns]);
  const stageById = useMemo(() => new Map(columns.map((column) => [column.stage.id, column.stage])), [columns]);

  const coordinateGetter = useRef<KeyboardCoordinateGetter>((event, { currentCoordinates, context }) => {
    const step = event.code === "ArrowRight" ? 1 : event.code === "ArrowLeft" ? -1 : 0;
    if (step === 0) return undefined;
    event.preventDefault();
    const order = columnsRef.current.map((column) => column.stage.id);
    const from = order.indexOf(keyboardTarget.current ?? "");
    if (from < 0) return undefined;
    const to = Math.max(0, Math.min(order.length - 1, from + step));
    if (to === from) return undefined;
    keyboardTarget.current = order[to]!;
    const rect = context.droppableRects.get(`${STAGE_PREFIX}${order[to]}`);
    if (rect && rect.width > 0) return { x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 96) };
    // Sem medida (ambiente sem layout): desloca o suficiente para o @dnd-kit registrar o passo.
    return { x: currentCoordinates.x + (to - from), y: currentCoordinates.y };
  }).current;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter }),
  );

  const collisionDetection = useRef<CollisionDetection>((args) => {
    if (keyboardTarget.current) return [{ id: `${STAGE_PREFIX}${keyboardTarget.current}` }];
    const inside = pointerWithin(args);
    return inside.length > 0 ? inside : rectIntersection(args);
  }).current;

  const titleOf = (id: string | number | undefined) => byId.get(String(id).replace(CARD_PREFIX, ""))?.title ?? "Oportunidade";
  const stageNameOf = (id: string | number | undefined) => stageById.get(String(id ?? "").replace(STAGE_PREFIX, ""))?.name ?? "";

  const announcements: Announcements = {
    onDragStart: ({ active }) => {
      const item = byId.get(String(active.id).replace(CARD_PREFIX, ""));
      return `${titleOf(active.id)} selecionada na etapa ${stageById.get(item?.stageId ?? "")?.name ?? ""}. Use as setas esquerda e direita para escolher a etapa, espaço para soltar e Esc para cancelar.`;
    },
    onDragOver: ({ active, over }) => {
      const target = keyboardTarget.current ?? over?.id;
      return target ? `${titleOf(active.id)} sobre a etapa ${stageNameOf(target)}.` : `${titleOf(active.id)} fora das etapas.`;
    },
    onDragEnd: ({ active, over }) => {
      const target = keyboardTarget.current ?? over?.id;
      return target ? `${titleOf(active.id)} solta na etapa ${stageNameOf(target)}.` : `${titleOf(active.id)} solta fora das etapas; nada mudou.`;
    },
    onDragCancel: ({ active }) => `Movimentação cancelada. ${titleOf(active.id)} continua onde estava.`,
  };

  const onDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id).replace(CARD_PREFIX, "");
    setActiveId(id);
    const fromKeyboard = typeof KeyboardEvent !== "undefined" && event.activatorEvent instanceof KeyboardEvent;
    keyboardTarget.current = fromKeyboard ? byId.get(id)?.stageId ?? null : null;
  };

  // A etapa escolhida pelo teclado fica guardada até a próxima pegada (o anúncio do fim ainda lê);
  // `onDragStart` zera para mouse e toque.
  const finish = () => setActiveId(null);

  const onDragEnd = (event: DragEndEvent) => {
    const opportunity = byId.get(String(event.active.id).replace(CARD_PREFIX, ""));
    // Pelo teclado vale a etapa escolhida pelas setas (o "sobre" do @dnd-kit chega um quadro depois).
    const stageId = keyboardTarget.current ?? String(event.over?.id ?? "").replace(STAGE_PREFIX, "");
    const stage = stageById.get(stageId);
    finish();
    if (!opportunity || !stage || stage.id === opportunity.stageId) return;
    const target = columns.find((column) => column.stage.id === stage.id);
    onMove(opportunity, stage, target ? target.items.filter((item) => item.id !== opportunity.id).length : 0);
  };

  const active = activeId ? byId.get(activeId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={finish}
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: "Para mover a oportunidade, pressione espaço. Use as setas esquerda e direita para escolher a etapa e espaço para soltar. Esc cancela.",
        },
      }}
    >
      {/* Grade que quebra linha (sem rolagem lateral): o @dnd-kit rolaria o contêiner em vez de mover pelo teclado, e a tela segue o reflow da WCAG 1.4.10. */}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(12.5rem,1fr))] items-start gap-3 pb-3">
        {columns.map((column) => (
          <StageColumn key={column.stage.id} column={column}>
            {column.items.map((item) => (
              <OpportunityCard
                key={item.id}
                opportunity={item}
                draggable={canMove(item)}
                partyName={partyName}
                salespersonName={salespersonName}
                onOpen={onOpen}
              />
            ))}
          </StageColumn>
        ))}
      </div>
      <DragOverlay dropAnimation={null}>
        {active ? <CardBody opportunity={active} partyName={partyName} salespersonName={salespersonName} overlay /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function StageColumn({ column, children }: { column: FunnelColumn; children: ReactNode }) {
  const headingId = useId();
  const { setNodeRef, isOver } = useDroppable({ id: `${STAGE_PREFIX}${column.stage.id}` });
  const tone = column.stage.kind === "ganha" ? "border-t-success" : column.stage.kind === "perdida" ? "border-t-danger" : "border-t-primary";
  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      className={cn(
        "flex min-w-0 flex-col rounded-md border border-border border-t-4 bg-muted/40 p-2 transition-colors duration-200 motion-reduce:transition-none",
        tone,
        isOver && "bg-primary/10 ring-2 ring-primary",
      )}
    >
      <header className="space-y-0.5 px-1 pb-2">
        <h2 id={headingId} className="truncate text-sm font-semibold text-foreground">{column.stage.name}</h2>
        <p className="text-xs text-muted-foreground">{countText(column.items.length)}</p>
        <p className="text-sm font-semibold tabular-nums text-foreground">{formatMoneyCents(column.totalCents)}</p>
        <p className="text-xs tabular-nums text-muted-foreground">{`Chance ${formatProbability(column.stage.probabilityBp)} · ponderado ${formatMoneyCents(column.weightedCents)}`}</p>
      </header>
      <div className="flex min-h-24 flex-col gap-2">
        {column.items.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">Arraste uma oportunidade para cá</p>
        ) : children}
      </div>
    </section>
  );
}

interface CardProps {
  opportunity: CrmOpportunity;
  partyName: FunnelBoardProps["partyName"];
  salespersonName: FunnelBoardProps["salespersonName"];
}

function OpportunityCard({ opportunity, draggable, partyName, salespersonName, onOpen }: CardProps & { draggable: boolean; onOpen: (opportunity: CrmOpportunity) => void }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `${CARD_PREFIX}${opportunity.id}`, disabled: !draggable });
  return (
    <article
      ref={setNodeRef}
      aria-label={opportunity.title}
      className={cn(
        "group relative flex gap-1 rounded-md border border-border bg-card p-2 shadow-sm transition-[box-shadow,border-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-foreground/20 hover:shadow motion-reduce:transition-none",
        isDragging && "opacity-40",
      )}
    >
      {draggable ? (
        <button
          type="button"
          {...attributes}
          {...listeners}
          aria-roledescription="cartão arrastável"
          aria-label={`Mover ${opportunity.title}`}
          className="flex w-6 shrink-0 cursor-grab touch-none items-start justify-center rounded pt-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
        >
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
      ) : null}
      <div className="min-w-0 flex-1">
        <CardBody opportunity={opportunity} partyName={partyName} salespersonName={salespersonName} onOpen={onOpen} />
      </div>
    </article>
  );
}

function CardBody({ opportunity, partyName, salespersonName, onOpen, overlay = false }: CardProps & { onOpen?: (opportunity: CrmOpportunity) => void; overlay?: boolean }) {
  const customer = opportunity.partyId ? partyName(opportunity.partyId) ?? "Cliente vinculado" : opportunity.contactName;
  const seller = salespersonName(opportunity.salespersonId);
  const content = (
    <>
      <span className="block truncate text-sm font-semibold text-foreground">{opportunity.title}</span>
    </>
  );
  return (
    <div className={cn("space-y-1", overlay && "w-64 rounded-md border border-primary bg-card p-3 shadow-lg")}>
      {onOpen ? (
        <button
          type="button"
          aria-label={`Abrir ${opportunity.title}`}
          onClick={() => onOpen(opportunity)}
          className="block w-full rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {content}
        </button>
      ) : content}
      {customer ? <span className="block truncate text-xs text-muted-foreground">{customer}</span> : null}
      <span className="block text-sm font-semibold tabular-nums text-foreground">{formatMoneyCents(opportunity.valueCents)}</span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <UserRound className="size-3" aria-hidden="true" />
          {seller ?? "Sem vendedor"}
        </span>
        {opportunity.expectedCloseDate ? (
          <span className="inline-flex items-center gap-1">
            <CalendarDays className="size-3" aria-hidden="true" />
            {`Previsão ${formatDateBR(opportunity.expectedCloseDate)}`}
          </span>
        ) : null}
      </span>
      <span className="flex flex-wrap gap-1">
        {opportunity.status === "ganha" ? <Tag className="bg-success/10 text-success">Ganha</Tag> : null}
        {opportunity.status === "perdida" ? <Tag className="bg-danger/10 text-danger">Perdida</Tag> : null}
        {opportunity.quoteId ? (
          <Tag className="bg-primary/10 text-primary">
            <FileText className="size-3" aria-hidden="true" />
            Orçamento gerado
          </Tag>
        ) : null}
        {opportunity.isDemo ? <Tag className="bg-muted text-muted-foreground">Demonstração</Tag> : null}
      </span>
    </div>
  );
}

function Tag({ className, children }: { className: string; children: ReactNode }) {
  return <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium", className)}>{children}</span>;
}

function NarrowBoard({ columns, partyName, salespersonName, onOpen }: BoardProps) {
  const selectId = useId();
  const [stageId, setStageId] = useState(columns[0]?.stage.id ?? "");
  const column = columns.find((candidate) => candidate.stage.id === stageId) ?? columns[0];
  if (!column) return null;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <label htmlFor={selectId} className="text-sm font-medium text-foreground">Etapa</label>
        <NativeSelect id={selectId} value={column.stage.id} onChange={(event) => setStageId(event.target.value)}>
          {columns.map((candidate) => (
            <option key={candidate.stage.id} value={candidate.stage.id}>{`${candidate.stage.name} (${candidate.items.length})`}</option>
          ))}
        </NativeSelect>
      </div>
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {`${column.stage.name}: ${countText(column.items.length).toLowerCase()} · ${formatMoneyCents(column.totalCents)}`}
      </p>
      {column.items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">Nenhuma oportunidade nesta etapa.</p>
      ) : (
        <ul className="space-y-2" aria-label={`Oportunidades em ${column.stage.name}`}>
          {column.items.map((item) => (
            <li key={item.id}>
              <article aria-label={item.title} className="rounded-md border border-border bg-card p-3 shadow-sm">
                <CardBody opportunity={item} partyName={partyName} salespersonName={salespersonName} onOpen={onOpen} />
              </article>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
