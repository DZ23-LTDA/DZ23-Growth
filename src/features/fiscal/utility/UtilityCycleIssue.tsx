import { Send } from "lucide-react";
import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { useContract, useContracts, usePartyNames, useSalesDocument } from "@/features/sales/hooks";
import { competenceLabel } from "@/features/sales/sales-status";

import { fiscalErrorInfo, type FiscalDocument } from "../api";
import { brl, dateBr } from "../format";
import { useFiscalEstablishments } from "../hooks";
import { useOriginDocuments } from "../transport/hooks";
import { CancelNoteAction, NoteLine } from "../transport/NoteActions";

import { cycleOriginId, UTILITY_MODEL_NAME, type UtilityModel } from "./api";
import { UtilityIssueDialog } from "./UtilityIssueDialog";

interface CycleDialog {
  cycleId: string;
  label: string;
}

/**
 * F4-M8b — o ciclo do contrato que vira NFCom ou NFGás: escolhe o contrato e o estabelecimento, mostra cada ciclo com a nota ligada a
 * ele (o estado vem do servidor) e abre a prévia dos impostos do servidor para emitir. Ciclo cancelado ou sem cobrança não emite;
 * ciclo com nota viva fica sem o botão (uma nota viva por origem) e, estando autorizada, oferece cancelar dentro do prazo.
 */
export function UtilityCycleIssue({ model }: { model: UtilityModel }) {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const canCreate = can("fiscal", "create");
  const name = UTILITY_MODEL_NAME[model];
  const canContracts = can("contracts");
  const contracts = useContracts({ status: "ativo" }, { enabled: canView && canContracts });
  const items = contracts.data ?? [];
  const names = usePartyNames(can("customers") || can("suppliers") ? items.map((contract) => contract.partyId) : []);
  const [chosenContract, setChosenContract] = useState<string | null>(null);
  const contractId = chosenContract !== null && items.some((contract) => contract.id === chosenContract) ? chosenContract : (items[0]?.id ?? null);
  const detail = useContract(contractId);
  const establishments = useFiscalEstablishments(canView);
  const active = (establishments.data ?? []).filter((item) => item.active);
  const [chosenEstablishment, setChosenEstablishment] = useState<string | null>(null);
  const establishmentId = chosenEstablishment !== null && active.some((item) => item.id === chosenEstablishment) ? chosenEstablishment : (active[0]?.id ?? null);
  const [dialog, setDialog] = useState<CycleDialog | null>(null);
  const contract = items.find((item) => item.id === contractId) ?? null;
  // FIX-O15 (2b): a venda do ciclo traz o nome de cada item; a lacuna do servidor cita o item pelo id, e a tela troca pelo nome.
  const dialogSaleId = dialog ? (detail.data?.billings.find((billing) => billing.id === dialog.cycleId)?.salesDocumentId ?? null) : null;
  const dialogSale = useSalesDocument(can("sales") ? dialogSaleId : null);
  const itemLabels = Object.fromEntries((dialogSale.data?.items ?? []).map((item) => [item.id, item.description]));

  if (!canView) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />;
  }
  if (!canContracts) {
    return <ScreenState kind="forbidden" headingLevel="h2" description={`O seu perfil de acesso não inclui os contratos, e a ${name} sai do ciclo de um contrato. Peça acesso a quem administra a empresa.`} />;
  }
  if (contracts.isPending) return <ScreenState kind="loading" title="Carregando os contratos…" />;
  if (contracts.isError) {
    const info = fiscalErrorInfo(contracts.error);
    return info.forbidden ? (
      <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
    ) : (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os contratos" description={info.message} action={{ label: "Tentar de novo", onClick: () => void contracts.refetch() }} />
    );
  }
  if (items.length === 0) {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhum contrato ativo ainda"
        description={`A ${name} nasce do ciclo de cobrança de um contrato ativo. Cadastre e ative o contrato em Vendas › Contratos.`}
      />
    );
  }

  const contractLabel = (number: number, partyId: string) => `Contrato nº ${number}${names.get(partyId) ? ` · ${names.get(partyId)}` : ""}`;
  const billings = [...(detail.data?.billings ?? [])].sort((a, b) => b.competence.localeCompare(a.competence));

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Contrato">
          <NativeSelect value={contractId ?? ""} onChange={(event) => setChosenContract(event.target.value)}>
            {items.map((item) => <option key={item.id} value={item.id}>{contractLabel(item.number, item.partyId)}</option>)}
          </NativeSelect>
        </Field>
        {active.length > 1 ? (
          <Field label="Estabelecimento que emite">
            <NativeSelect value={establishmentId ?? ""} onChange={(event) => setChosenEstablishment(event.target.value)}>
              {active.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
      </div>
      {detail.isPending && contractId ? <ScreenState kind="loading" title="Carregando os ciclos…" /> : null}
      {detail.isError ? (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os ciclos" description={fiscalErrorInfo(detail.error).message} action={{ label: "Tentar de novo", onClick: () => void detail.refetch() }} />
      ) : null}
      {detail.isSuccess && billings.length === 0 ? <p className="text-sm text-muted-foreground">Este contrato ainda não gerou nenhuma cobrança. A {name} sai do ciclo depois da cobrança gerada.</p> : null}
      {detail.isSuccess && billings.length > 0 && contract ? (
        <ul aria-label="Ciclos do contrato" className="space-y-3">
          {billings.map((billing) => (
            <CycleRow key={billing.id} model={model} billing={billing} originId={cycleOriginId(contract.id, billing.id)} label={`${contractLabel(contract.number, contract.partyId)} · ${competenceLabel(billing.competence)}`}
              canEmitHere={canCreate && establishmentId !== null} onEmit={(label) => setDialog({ cycleId: billing.id, label })} />
          ))}
        </ul>
      ) : null}
      {dialog && contract && establishmentId ? (
        <UtilityIssueDialog
          open
          onOpenChange={(open) => { if (!open) setDialog(null); }}
          model={model}
          cycle={{ contractId: contract.id, cycleId: dialog.cycleId, establishmentId }}
          label={dialog.label}
          itemLabels={itemLabels}
        />
      ) : null}
    </div>
  );
}

type Billing = NonNullable<ReturnType<typeof useContract>["data"]>["billings"][number];

/**
 * FIX-O9 (f): um ciclo do contrato com a nota dele, pelo filtro do servidor (origem `contrato_ciclo` e o modelo), não entre as notas
 * mais recentes. Emitir só depois de ler a nota do ciclo (uma nota viva por origem).
 */
function CycleRow({ model, billing, originId, label, canEmitHere, onEmit }: {
  model: UtilityModel; billing: Billing; originId: string; label: string; canEmitHere: boolean; onEmit: (label: string) => void;
}) {
  const name = UTILITY_MODEL_NAME[model];
  const notes = useOriginDocuments({ kind: "contrato_ciclo", id: originId }, { type: model });
  const live: FiscalDocument | null = notes.data?.live ?? null;
  const last: FiscalDocument | null = notes.data?.last ?? null;
  const canEmit = canEmitHere && notes.isSuccess && billing.status !== "cancelada" && Boolean(billing.salesDocumentId) && live === null;
  return (
    <li aria-label={`Ciclo ${competenceLabel(billing.competence)}`} className="space-y-2 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="font-medium">{competenceLabel(billing.competence)}</span>
        <span className="tabular-nums text-muted-foreground">Vence {dateBr(billing.dueDate)} · {brl(billing.amountCents)}</span>
      </div>
      {billing.status === "cancelada" ? <p className="text-muted-foreground">Cobrança cancelada: não gera nota.</p> : null}
      {billing.status !== "cancelada" && !billing.salesDocumentId ? <p className="text-muted-foreground">Ainda sem cobrança gerada para este ciclo.</p> : null}
      {last ? <NoteLine document={last} /> : null}
      {notes.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p>Não foi possível ler a nota deste ciclo agora; emitir fica indisponível até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void notes.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {canEmit ? (
          <Button type="button" size="sm" onClick={() => onEmit(label)}><Send aria-hidden="true" />Ver prévia e emitir {name}</Button>
        ) : null}
        {live ? <CancelNoteAction document={live} buttonLabel={`Cancelar ${name}`} /> : null}
      </div>
    </li>
  );
}
