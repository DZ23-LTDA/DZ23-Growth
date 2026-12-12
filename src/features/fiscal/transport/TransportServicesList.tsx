import { Pencil, Plus, Send, Truck } from "lucide-react";
import { useState } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo, type FiscalDocument } from "../api";
import { CorrectionLetterDialog } from "../detail/CorrectionLetterDialog";
import { useModelActions } from "../detail/hooks";
import { brl, dateBr } from "../format";

import { KIND_BY_MODEL, type TransportModel, type TransportService } from "./api";
import { CancelDeliveryProofDialog } from "./CancelDeliveryProofDialog";
import { DeliveryProofDialog } from "./DeliveryProofDialog";
import { useOriginDocuments, useTransportServices } from "./hooks";
import { IssueTransportDialog } from "./IssueTransportDialog";
import { KIND_LABEL, routeText } from "./labels";
import { CancelNoteAction, NoteLine } from "./NoteActions";
import { TransportServiceForm } from "./TransportServiceForm";

const MODEL_NAME: Record<TransportModel, string> = { cte: "CT-e", cteos: "CT-e OS", cte_simplificado: "CT-e Simplificado" };

type FormState = { service: TransportService | null } | null;

/**
 * F4-M8a — prestações de transporte (origem do CT-e, CT-e OS e CT-e Simplificado) com a nota ligada a cada uma. O estado vem do
 * servidor: "autorizada" só quando a nota volta autorizada; prestação com CT-e vivo fica travada (alterar só depois de cancelar).
 * Emitir abre a prévia dos impostos do servidor. O que o emissor não oferece para o modelo (cancelar, carta de correção) não aparece.
 */
export function TransportServicesList({ model }: { model: TransportModel }) {
  const { can } = useAccess();
  const canCreate = can("fiscal", "create");
  const services = useTransportServices(KIND_BY_MODEL[model]);
  const [form, setForm] = useState<FormState>(null);
  const items = services.data?.items ?? [];

  const body = () => {
    if (services.isPending) return <ScreenState kind="loading" title="Carregando as prestações de transporte…" />;
    if (services.isError) {
      const info = fiscalErrorInfo(services.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as prestações" description={info.message} action={{ label: "Tentar de novo", onClick: () => void services.refetch() }} />
      );
    }
    if (items.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma prestação de transporte ainda"
          description={`A prestação é a operação de origem do ${MODEL_NAME[model]}: quem envia, quem recebe, quem paga o frete e as NF-e transportadas.`}
          {...(canCreate ? { action: { label: "Nova prestação", onClick: () => setForm({ service: null }) } } : {})}
        />
      );
    }
    return (
      <ul aria-label="Prestações de transporte" className="space-y-3">
        {items.map((service) => (
          <ServiceRow key={service.id} service={service} model={model} onEdit={() => setForm({ service })} />

        ))}
      </ul>
    );
  };

  return (
    <section aria-labelledby="prestacoes-transporte" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="prestacoes-transporte" className="text-lg font-semibold">Prestações de transporte</h2>
        {canCreate && services.isSuccess && items.length > 0 ? (
          <Button type="button" size="sm" onClick={() => setForm({ service: null })}><Plus aria-hidden="true" />Nova prestação</Button>
        ) : null}
      </div>

      {body()}
      {form ? <TransportServiceForm key={form.service?.id ?? "novo"} open onOpenChange={(open) => { if (!open) setForm(null); }} service={form.service} defaultKind={KIND_BY_MODEL[model]} /> : null}
    </section>
  );
}

interface RowProps {
  service: TransportService;
  model: TransportModel;
  onEdit: () => void;
}

function ServiceRow({ service, model, onEdit }: RowProps) {
  const { can } = useAccess();
  // FIX-O9 (f): a nota desta prestação pelo filtro do servidor (origem), não entre as mais recentes.
  const notes = useOriginDocuments({ kind: "prestacao_transporte", id: service.id }, { type: model });
  const documentsReady = notes.isSuccess;
  const live: FiscalDocument | null = notes.data?.live ?? null;
  const last: FiscalDocument | null = notes.data?.last ?? null;
  const canCreate = can("fiscal", "create");
  const canEdit = can("fiscal", "edit");
  const route = routeText(service.startUf, service.endUf);
  const [dialog, setDialog] = useState<"emitir" | "comprovante" | "cancelar-comprovante" | "carta" | null>(null);
  const authorized = live?.status === "autorizada";
  const actions = useModelActions(model, service.establishmentId, authorized && canEdit);
  const name = MODEL_NAME[model];

  return (
    <li aria-label={`Prestação ${route}`} className="space-y-3 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 space-y-0.5">
          <h3 className="flex items-center gap-1.5 break-words font-semibold"><Truck className="size-4 shrink-0" aria-hidden="true" />Prestação {route}</h3>
          <p className="text-xs text-muted-foreground">{KIND_LABEL[service.kind]} · CFOP {service.cfop} · fato em {dateBr(service.factDate)}</p>
        </div>
        <span className="tabular-nums font-semibold">{brl(service.serviceValueCents)}</span>
      </div>
      <p className="text-xs text-muted-foreground">{service.transportedKeys.length} {service.transportedKeys.length === 1 ? "NF-e transportada" : "NF-e transportadas"}</p>
      {last ? <NoteLine document={last} /> : null}
      {notes.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p>Não foi possível ler a nota desta prestação agora; emitir fica indisponível até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void notes.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {live && authorized && canEdit && actions.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {/* O CT-e OS (modelo 67) não tem comprovante de entrega: o aviso só cita o que o modelo oferece. */}
          <p>Não foi possível saber quais ações o emissor oferece agora; {model === "cteos" ? "a carta de correção fica indisponível" : "comprovante de entrega e carta de correção ficam indisponíveis"} até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void actions.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {live ? (
        <p className="text-xs text-muted-foreground">Prestação travada: há um {name} em andamento ou autorizado. Para alterar a prestação, cancele o {name} antes.</p>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {/* FIX-O9 (27): Editar só depois de saber se há nota viva (o mesmo sinal do Emitir). */}
        {!live && canEdit && documentsReady ? <Button type="button" size="sm" variant="outline" onClick={onEdit}><Pencil aria-hidden="true" />Editar prestação</Button> : null}
        {!live && canCreate && documentsReady ? <Button type="button" size="sm" onClick={() => setDialog("emitir")}><Send aria-hidden="true" />Emitir {name}</Button> : null}
        {/* FIX-O9 (g): comprovante de entrega e o cancelamento dele só quando o emissor oferece para o modelo (o servidor diz). */}
        {live && authorized && canEdit && actions.data?.deliveryProof === true ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setDialog("comprovante")}>Comprovante de entrega</Button>
        ) : null}
        {live && authorized && canEdit && actions.data?.cancelDeliveryProof === true ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setDialog("cancelar-comprovante")}>Cancelar comprovante de entrega</Button>
        ) : null}
        {live && authorized && canEdit && actions.data?.correctionLetter === true ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setDialog("carta")}>Carta de correção</Button>
        ) : null}
        {live ? <CancelNoteAction document={live} buttonLabel={`Cancelar ${name}`} /> : null}
      </div>
      {dialog === "emitir" ? (
        <IssueTransportDialog open onOpenChange={(open) => setDialog(open ? "emitir" : null)} target={{ kind: "prestacao_transporte", id: service.id, model, label: `Prestação ${route} · ${brl(service.serviceValueCents)}` }} />
      ) : null}
      {live && dialog === "comprovante" ? <DeliveryProofDialog open onOpenChange={(open) => setDialog(open ? "comprovante" : null)} document={live} /> : null}
      {live && dialog === "cancelar-comprovante" ? (
        <CancelDeliveryProofDialog open onOpenChange={(open) => setDialog(open ? "cancelar-comprovante" : null)} document={live} />
      ) : null}
      {live ? <CorrectionLetterDialog open={dialog === "carta"} onOpenChange={(open) => setDialog(open ? "carta" : null)} document={live} recipientName="Tomador do serviço" establishmentName="Estabelecimento da nota" /> : null}
    </li>
  );
}
