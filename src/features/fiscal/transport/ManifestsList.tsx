import { Pencil, Plus, Send } from "lucide-react";
import { useState } from "react";

import { useEstablishmentZone } from "../establishment-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo, type FiscalDocument } from "../api";
import { useModelActions } from "../detail/hooks";
import { dateTimeBr } from "../detail/labels";
import { brl, dateBr } from "../format";

import type { Driver, Manifest, Vehicle } from "./api";
import { AddDocumentsDialog } from "./AddDocumentsDialog";
import { AddDriverDialog } from "./AddDriverDialog";
import { CloseManifestDialog } from "./CloseManifestDialog";
import { useDrivers, useManifests, useMdfeStatus, useOriginDocuments, useVehicles } from "./hooks";
import { IssueTransportDialog } from "./IssueTransportDialog";
import { routeText } from "./labels";
import { ManifestForm } from "./ManifestForm";
import { CancelNoteAction, NoteLine } from "./NoteActions";
import { OpenManifestsBanner } from "./OpenManifestsBanner";

type FormState = { manifest: Manifest | null } | null;

/**
 * F4-M8a — manifestos (origem do MDF-e) com a nota ligada a cada um e as ações do MDF-e: Encerrar (UF, município e data), Incluir
 * condutor, Incluir NF-e (carregamento posterior) e Cancelar (com o prazo restante). A situação do MDF-e (aberto, encerramento
 * pedido, encerrado) é a que o servidor devolve; MDF-e encerrado não tem cancelar nem novos eventos. CPF do condutor só mascarado.
 */
export function ManifestsList() {
  const { can } = useAccess();
  const canCreate = can("fiscal", "create");
  const manifests = useManifests();
  const vehicles = useVehicles();
  const drivers = useDrivers();
  const [form, setForm] = useState<FormState>(null);
  const items = manifests.data?.items ?? [];

  const body = () => {
    if (manifests.isPending) return <ScreenState kind="loading" title="Carregando os manifestos…" />;
    if (manifests.isError) {
      const info = fiscalErrorInfo(manifests.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os manifestos" description={info.message} action={{ label: "Tentar de novo", onClick: () => void manifests.refetch() }} />
      );
    }
    if (items.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhum manifesto ainda"
          description="O manifesto é a operação de origem do MDF-e: percurso, veículo, condutores e os documentos de cada descarga."
          {...(canCreate ? { action: { label: "Novo manifesto", onClick: () => setForm({ manifest: null }) } } : {})}
        />
      );
    }
    return (
      <ul aria-label="Manifestos de transporte" className="space-y-3">
        {items.map((manifest) => (
          <ManifestRow
            key={manifest.id}
            manifest={manifest}
            vehicles={vehicles.data ?? []}
            drivers={drivers.data ?? []}
            onEdit={() => setForm({ manifest })}
          />
        ))}
      </ul>
    );
  };

  return (
    <section aria-labelledby="manifestos-transporte" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="manifestos-transporte" className="text-lg font-semibold">Manifestos de transporte</h2>
        {canCreate && manifests.isSuccess && items.length > 0 ? (
          <Button type="button" size="sm" onClick={() => setForm({ manifest: null })}><Plus aria-hidden="true" />Novo manifesto</Button>
        ) : null}
      </div>
      <OpenManifestsBanner />
      {body()}
      {form ? <ManifestForm key={form.manifest?.id ?? "novo"} open onOpenChange={(open) => { if (!open) setForm(null); }} manifest={form.manifest} /> : null}
    </section>
  );
}

interface RowProps {
  manifest: Manifest;
  vehicles: readonly Vehicle[];
  drivers: readonly Driver[];
  onEdit: () => void;
}

function ManifestRow({ manifest, vehicles, drivers, onEdit }: RowProps) {
  const { can } = useAccess();
  // FIX-O9 (f): o MDF-e deste manifesto pelo filtro do servidor (origem), não entre os mais recentes.
  const notes = useOriginDocuments({ kind: "manifesto", id: manifest.id }, { type: "mdfe" });
  const documentsReady = notes.isSuccess;
  const live: FiscalDocument | null = notes.data?.live ?? null;
  const last: FiscalDocument | null = notes.data?.last ?? null;
  const noteZone = useEstablishmentZone(live);
  const canCreate = can("fiscal", "create");
  const canEdit = can("fiscal", "edit");
  const [dialog, setDialog] = useState<"emitir" | "encerrar" | "condutor" | "nfe" | null>(null);
  const authorized = live?.status === "autorizada";
  const status = useMdfeStatus(live?.id ?? "", authorized);
  const actions = useModelActions("mdfe", manifest.establishmentId, authorized && canEdit);
  const closure = status.data?.closure ?? null;
  const route = routeText(manifest.startUf, manifest.endUf);
  const plate = (id: string) => vehicles.find((vehicle) => vehicle.id === id)?.plate ?? "veículo cadastrado";
  const driverLine = (id: string) => {
    const driver = drivers.find((item) => item.id === id) ?? status.data?.addedDrivers.find((item) => item.id === id);
    return driver ? `${driver.name} · ${driver.cpfMasked}` : "Condutor cadastrado";
  };
  const addedIds = status.data?.addedDrivers.map((driver) => driver.id) ?? [];

  return (
    <li aria-label={`Manifesto ${route}`} className="space-y-3 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 space-y-0.5">
          <h3 className="break-words font-semibold">Manifesto {route}</h3>
          <p className="text-xs text-muted-foreground">
            {manifest.route.length > 0 ? `Via ${manifest.route.join(", ")} · ` : ""}{manifest.emitterType === "carga_propria" ? "Carga própria" : "Prestador de serviço"} · fato em {dateBr(manifest.factDate)}
          </p>
        </div>
        <span className="tabular-nums font-semibold">{brl(manifest.cargo.valueCents)}</span>
      </div>
      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        <p><span className="text-muted-foreground">Veículo </span>{plate(manifest.vehicleId)}{manifest.trailerIds.length > 0 ? ` + ${manifest.trailerIds.map(plate).join(", ")}` : ""}</p>
        <ul aria-label="Condutores do manifesto" className="space-y-0.5">
          {[...manifest.driverIds, ...addedIds.filter((id) => !manifest.driverIds.includes(id))].map((id) => <li key={id} className="break-words">{driverLine(id)}</li>)}
        </ul>
      </div>
      {last ? <NoteLine document={last} /> : null}
      {notes.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p>Não foi possível ler o MDF-e deste manifesto agora; emitir e editar ficam indisponíveis até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void notes.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {live && authorized && closure?.state === "aberto" && canEdit && actions.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <p>Não foi possível saber quais ações o emissor oferece agora; encerrar, incluir condutor e incluir NF-e ficam indisponíveis até conseguir.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void actions.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}
      {closure?.state === "encerrado" ? (
        <p className="text-xs text-muted-foreground">Encerrado em {dateTimeBr(closure.closedAt, noteZone)} · protocolo {closure.protocol}</p>
      ) : null}
      {closure?.state === "encerramento_pendente" ? (
        <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs">Encerramento pedido: aguardando a autoridade. O DZ23 consulta de novo sozinho; a tela atualiza.</p>
      ) : null}
      {live ? (
        <p className="text-xs text-muted-foreground">Manifesto travado: há um MDF-e em andamento ou autorizado. Para alterar, cancele o MDF-e (dentro do prazo) ou encerre-o e crie outro manifesto.</p>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        {/* FIX-O9 (27): Editar só depois de saber se há MDF-e vivo (o mesmo sinal do Emitir). */}
        {!live && canEdit && documentsReady ? <Button type="button" size="sm" variant="outline" onClick={onEdit}><Pencil aria-hidden="true" />Editar manifesto</Button> : null}
        {!live && canCreate && documentsReady ? <Button type="button" size="sm" onClick={() => setDialog("emitir")}><Send aria-hidden="true" />Emitir MDF-e</Button> : null}
        {/* FIX-O9 (g): cada evento do MDF-e só quando o emissor oferece (o servidor diz por modelo). */}
        {live && authorized && closure?.state === "aberto" && canEdit ? (
          <>
            {actions.data?.close === true ? <Button type="button" size="sm" variant="outline" onClick={() => setDialog("encerrar")}>Encerrar MDF-e</Button> : null}
            {actions.data?.includeDriver === true ? <Button type="button" size="sm" variant="outline" onClick={() => setDialog("condutor")}>Incluir condutor</Button> : null}
            {manifest.laterLoading && actions.data?.includeDfe === true ? <Button type="button" size="sm" variant="outline" onClick={() => setDialog("nfe")}>Incluir NF-e</Button> : null}
          </>
        ) : null}
        {live && authorized && closure?.state === "aberto" ? <CancelNoteAction document={live} buttonLabel="Cancelar MDF-e" /> : null}
      </div>
      {dialog === "emitir" ? (
        <IssueTransportDialog open onOpenChange={(open) => setDialog(open ? "emitir" : null)} target={{ kind: "manifesto", id: manifest.id, label: `Manifesto ${route}` }} />
      ) : null}
      {live ? <CloseManifestDialog open={dialog === "encerrar"} onOpenChange={(open) => setDialog(open ? "encerrar" : null)} document={live} manifest={manifest} /> : null}
      {live ? <AddDriverDialog open={dialog === "condutor"} onOpenChange={(open) => setDialog(open ? "condutor" : null)} document={live} includedDriverIds={[...manifest.driverIds, ...addedIds]} /> : null}
      {live && manifest.laterLoading ? (
        <AddDocumentsDialog open={dialog === "nfe"} onOpenChange={(open) => setDialog(open ? "nfe" : null)} document={live} defaultCityIbge={manifest.unloading[0]?.cityIbge ?? ""} />
      ) : null}
    </li>
  );
}
