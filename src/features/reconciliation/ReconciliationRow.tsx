import { ArrowDown, ArrowRight, Landmark } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

import { errorMessage, type BankAccountOption, type ReconciliationLine, type Suggestion, type TrailEntry } from "./api";
import { ChooseOtherPanel } from "./ChooseOtherPanel";
import { CreateTitleFromLine } from "./CreateTitleFromLine";
import { formatDateBr, formatDateTimeBr, formatSignedCents } from "./format";
import { useApplySuggestionMutation, useIdempotencyKeeper } from "./hooks";
import { IgnoreDialog } from "./IgnoreDialog";
import { InlineError } from "./fields";
import { SuggestionCard } from "./SuggestionCard";
import { KIND_LABEL, whoLabel, type SuggestionLookups } from "./explain";
import { TransferPanel } from "./TransferPanel";
import { UndoDialog } from "./UndoDialog";

export interface RowPermissions {
  /** Conciliar, criar lançamento, transferir (`reconciliation.create`). */
  create: boolean;
  /** Ignorar (`reconciliation.edit`). */
  edit: boolean;
  /** Desfazer (`reconciliation.approve`). */
  approve: boolean;
}

/** Lado esquerdo: a linha do extrato, igual nas duas abas. */
function LineSummary({ line, selectable, reserveSlot = false, selected, onSelectedChange }: {
  line: ReconciliationLine;
  selectable: boolean;
  /** Mantém o alinhamento da coluna quando outras linhas têm caixa de seleção e esta não. */
  reserveSlot?: boolean;
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
}) {
  const incoming = line.amountCents > 0;
  return (
    <div className="flex min-w-0 items-start gap-3">
      {selectable ? (
        <label className="ux-caixa-alvo"><Checkbox
          checked={selected}
          onCheckedChange={(checked) => onSelectedChange(checked === true)}
          aria-label={`Selecionar a linha ${line.description}`}
        /></label>
      ) : reserveSlot ? <span className="w-[24px] shrink-0" aria-hidden="true" /> : null}
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm text-muted-foreground">{formatDateBr(line.postedOn)}</p>
        <p className="break-words font-medium text-foreground">{line.description}</p>
        {line.counterpartyName ? <p className="break-words text-sm text-muted-foreground">{line.counterpartyName}</p> : null}
        <p className={cn("text-lg font-semibold tabular-nums", incoming ? "text-success" : "text-danger")}>
          <span className="sr-only">{incoming ? "Entrada de " : "Saída de "}</span>
          {formatSignedCents(line.amountCents)}
        </p>
        {line.source === "open_finance" ? (
          <p className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Landmark className="size-3" aria-hidden="true" />Veio do banco conectado</p>
        ) : null}
      </div>
    </div>
  );
}

/** Esqueleto de uma linha: lado a lado em tela larga; em 390 px, a linha em cima e a sugestão embaixo (sem rolagem lateral). */
function RowFrame({ wide, left, right, rightLabel }: { wide: boolean; left: ReactNode; right: ReactNode; rightLabel: string }) {
  return (
    <li
      data-layout={wide ? "lado-a-lado" : "pilha"}
      className={cn("rounded-lg border border-border bg-card p-4", wide ? "grid grid-cols-[minmax(0,5fr)_auto_minmax(0,7fr)] items-start gap-4" : "flex flex-col gap-3")}
    >
      <div className="min-w-0">{left}</div>
      {wide ? <ArrowRight className="mt-6 size-4 text-muted-foreground" aria-hidden="true" /> : <ArrowDown className="size-4 self-center text-muted-foreground" aria-hidden="true" />}
      <div className={cn("min-w-0", !wide && "rounded-md border-l-2 border-primary/40 bg-muted/20 p-3")} role="group" aria-label={rightLabel}>{right}</div>
    </li>
  );
}

export interface PendingRowProps {
  line: ReconciliationLine;
  wide: boolean;
  permissions: RowPermissions;
  lookups: SuggestionLookups;
  accounts: readonly BankAccountOption[];
  selected: boolean;
  onSelectedChange: (selected: boolean) => void;
}

type Panel = "outro" | "criar" | "transferencia" | "ignorar" | null;

/** Linha pendente: o extrato à esquerda, a melhor sugestão (explicada) à direita e as outras saídas embaixo dela. */
export function PendingRow({ line, wide, permissions, lookups, accounts, selected, onSelectedChange }: PendingRowProps) {
  const [panel, setPanel] = useState<Panel>(null);
  const apply = useApplySuggestionMutation();
  const keeper = useIdempotencyKeeper("concil");
  const best: Suggestion | undefined = line.suggestions[0];
  const canAct = permissions.create || permissions.edit;

  function confirm() {
    if (!best || apply.isPending) return;
    apply.mutate(
      { line, suggestion: best, idempotencyKey: keeper.keyFor(JSON.stringify({ line: line.id, best })) },
      { onSuccess: () => { keeper.reset(); toast.success(best.kind === "duplicata" ? "Linha ignorada como duplicata." : "Linha conciliada."); } },
    );
  }

  const actions = canAct ? (
    <div role="group" aria-label="Outras opções para esta linha" className="flex flex-wrap gap-2">
      {permissions.create ? <Button type="button" size="sm" variant="outline" onClick={() => setPanel("outro")}>Escolher outro lançamento</Button> : null}
      {permissions.create ? <Button type="button" size="sm" variant="outline" onClick={() => setPanel("criar")}>Criar lançamento</Button> : null}
      {permissions.create ? <Button type="button" size="sm" variant="outline" onClick={() => setPanel("transferencia")}>É transferência</Button> : null}
      {permissions.edit ? <Button type="button" size="sm" variant="ghost" onClick={() => setPanel("ignorar")}>Ignorar</Button> : null}
    </div>
  ) : null;

  const right = (
    <div className="space-y-3">
      {best ? (
        <SuggestionCard
          line={line}
          suggestion={best}
          lookups={lookups}
          confirmLabel={best.kind === "duplicata" ? "Ignorar duplicata" : "Confirmar"}
          canConfirm={best.kind === "duplicata" ? permissions.edit : permissions.create}
          busy={apply.isPending}
          onConfirm={confirm}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          Não achamos um lançamento com este valor e esta data. Escolha um lançamento existente, crie um novo ou, se for dinheiro entre as suas contas, marque como transferência.
        </p>
      )}
      <InlineError>{apply.isError ? errorMessage(apply.error) : null}</InlineError>
      {actions}
    </div>
  );

  return (
    <>
      <RowFrame
        wide={wide}
        rightLabel={`Sugestão para ${line.description}`}
        left={<LineSummary line={line} selectable={permissions.create && Boolean(best)} reserveSlot={permissions.create} selected={selected} onSelectedChange={onSelectedChange} />}
        right={right}
      />
      {permissions.create ? (
        <>
          <ChooseOtherPanel line={line} open={panel === "outro"} onOpenChange={(open) => setPanel(open ? "outro" : null)} lookups={lookups} canConfirm={permissions.create} />
          <CreateTitleFromLine
            line={line}
            open={panel === "criar"}
            onOpenChange={(open) => setPanel(open ? "criar" : null)}
            preset={best?.kind === "titulo_novo_por_regra" && best.proposedDocument ? { categoryId: best.proposedDocument.categoryId, description: best.proposedDocument.description, ...(best.ruleId ? { ruleId: best.ruleId } : {}) } : {}}
          />
          <TransferPanel line={line} open={panel === "transferencia"} onOpenChange={(open) => setPanel(open ? "transferencia" : null)} accounts={accounts} canConfirm={permissions.create} />
        </>
      ) : null}
      {permissions.edit ? <IgnoreDialog line={line} open={panel === "ignorar"} onOpenChange={(open) => setPanel(open ? "ignorar" : null)} /> : null}
    </>
  );
}

export interface DoneRowProps {
  line: ReconciliationLine;
  wide: boolean;
  permissions: RowPermissions;
}

/** Conciliada ou ignorada: quem fez, quando, se foi automático, e "Desfazer" com motivo. */
export function DoneRow({ line, wide, permissions }: DoneRowProps) {
  const companyZone = useCompanyZone();
  const [undoing, setUndoing] = useState(false);
  const active = line.trail.find((entry): entry is TrailEntry => entry.undone === null);
  const history = line.trail.filter((entry) => entry.undone !== null);

  const right = (
    <div className="space-y-2">
      {active ? (
        <>
          <p className="font-medium text-foreground">{KIND_LABEL[active.kind]}</p>
          {active.kind === "ignorada" && active.note ? <p className="break-words text-sm text-muted-foreground">Motivo: {active.note}</p> : null}
          <p className="text-sm text-muted-foreground">
            {active.auto ? "Conciliada automaticamente, por regra" : `Feita por ${whoLabel(active.by, active.byName)}`} em {formatDateTimeBr(active.at, companyZone)}.
          </p>
          {active.auto ? <p className="text-xs text-muted-foreground">Foi o DZ23 que ligou esta linha, sem ninguém clicar. Se estiver errada, desfaça e o motivo fica registrado.</p> : null}
          {permissions.approve ? (
            <Button type="button" size="sm" variant="outline" onClick={() => setUndoing(true)}>Desfazer</Button>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Sem registro da conciliação. Atualize a tela.</p>
      )}
      {history.length > 0 ? (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">Já foi desfeita {history.length} {history.length === 1 ? "vez" : "vezes"}</summary>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {history.map((entry) => (
              <li key={entry.id}>{KIND_LABEL[entry.kind]}, desfeita por {whoLabel(entry.undone!.by, entry.undone!.byName)} em {formatDateTimeBr(entry.undone!.at, companyZone)}: {entry.undone!.reason}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );

  return (
    <>
      <RowFrame
        wide={wide}
        rightLabel={`Situação de ${line.description}`}
        left={<LineSummary line={line} selectable={false} selected={false} onSelectedChange={() => {}} />}
        right={right}
      />
      {active && permissions.approve ? <UndoDialog line={line} entry={active} open={undoing} onOpenChange={setUndoing} /> : null}
    </>
  );
}
