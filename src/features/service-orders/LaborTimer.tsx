import { Play, Square } from "lucide-react";
import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { SearchPicker } from "@/features/sales/SearchPicker";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serviceOrderErrorInfo, type LaborEntry, type ServiceOrder } from "./api";
import { brl, dateTimeBr, localToIso } from "./format";
import { useCancelLabor, useLabor, useManualLabor, useOwnOnlyServiceOrders, useServiceSearch, useStartLabor, useStopLabor, useTechnicianNames } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { TechnicianSelect } from "./TechnicianSelect";

const STATUS_TEXT: Record<LaborEntry["status"], string> = { em_andamento: "Cronômetro correndo", lancado: "Lançado", cancelado: "Cancelado" };

/**
 * F5-E5 — apontamento de mão de obra: liga e para o cronômetro (relógio do SERVIDOR) ou lança início e fim à mão. Minutos, valor
 * hora e total vêm do servidor (`minutos × valor hora ÷ 60`, NBR 5891); a tela só mostra. O serviço sai do catálogo. Dois
 * apontamentos abertos do mesmo técnico na mesma OS: o servidor responde 409 e a mensagem aparece aqui.
 */
export function LaborTimer({ order }: { order: Pick<ServiceOrder, "id" | "status" | "technicianMemberId" | "technicianName"> }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("service_orders", "edit");
  // G-18: o apontamento JÁ LANÇADO só é cancelado por quem aprova ordens de serviço (a rota exige `approve`).
  const canApprove = can("service_orders", "approve");
  // "Só os seus": o técnico aponta só a própria mão de obra (sem técnico no pedido = quem lança).
  const ownOnly = useOwnOnlyServiceOrders();
  const technicianName = useTechnicianNames();
  const running = order.status === "em_execucao";
  const labor = useLabor(order.id, true);
  const start = useStartLabor(order.id);
  const manual = useManualLabor(order.id);
  const stop = useStopLabor(order.id);
  const cancel = useCancelLabor(order.id);
  const [startKeeper] = useState(() => createIdempotencyKeeper("apontar-iniciar"));
  const [manualKeeper] = useState(() => createIdempotencyKeeper("apontar-manual"));
  const [stopKeeper] = useState(() => createIdempotencyKeeper("apontar-parar"));

  const [serviceId, setServiceId] = useState<string | null>(null);
  const [serviceText, setServiceText] = useState("");
  const [technician, setTechnician] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const [startedAt, setStartedAt] = useState("");
  const [endedAt, setEndedAt] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [canceling, setCanceling] = useState<LaborEntry | null>(null);

  const technicianValue = ownOnly ? "" : technician ?? order.technicianMemberId ?? "";
  const nameOf = (id: string): string => technicianName(id) ?? (id === order.technicianMemberId && order.technicianName ? order.technicianName : "Técnico");
  const entries = labor.data ?? [];

  const guard = (): boolean => {
    if (serviceId === null) {
      setProblem("Escolha o serviço de mão de obra no catálogo: o valor da hora vem dele.");
      return false;
    }
    return true;
  };

  const run = async (action: () => Promise<unknown>, fallback: string) => {
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, fallback).message);
    }
  };

  const begin = () => {
    if (!guard() || serviceId === null) return;
    void run(
      () => start.mutateAsync({ ...(technicianValue ? { technicianMemberId: technicianValue } : {}), serviceProductId: serviceId, idempotencyKey: startKeeper.keyFor(`${serviceId}|${technicianValue}|${entries.length}`) }),
      "Não foi possível ligar o cronômetro. Tente de novo.",
    );
  };

  const launch = () => {
    if (!guard() || serviceId === null) return;
    const from = localToIso(startedAt, companyZone);
    const to = localToIso(endedAt, companyZone);
    if (!from || !to) {
      setProblem("Informe o início e o fim do período.");
      return;
    }
    void run(
      async () => {
        await manual.mutateAsync({ ...(technicianValue ? { technicianMemberId: technicianValue } : {}), serviceProductId: serviceId, startedAt: from, endedAt: to, idempotencyKey: manualKeeper.keyFor(`${serviceId}|${technicianValue}|${from}|${to}`) });
        manualKeeper.reset();
        setStartedAt("");
        setEndedAt("");
        setShowManual(false);
      },
      "Não foi possível lançar as horas. Tente de novo.",
    );
  };

  const halt = (entry: LaborEntry) => void run(() => stop.mutateAsync({ entryId: entry.id, idempotencyKey: stopKeeper.keyFor(`${entry.id}|${entry.version}`) }), "Não foi possível parar o cronômetro. Tente de novo.");

  return (
    <section aria-labelledby="os-mao-de-obra" className="space-y-3 rounded-lg border border-border p-4">
      <h2 id="os-mao-de-obra" className="text-base font-semibold">Mão de obra</h2>
      {labor.isError ? <p className="text-sm text-danger">Não foi possível carregar os apontamentos. Tente de novo em instantes.</p> : null}
      {labor.isSuccess && entries.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma hora lançada ainda. Ligue o cronômetro ou lance as horas à mão.</p> : null}
      {entries.length > 0 ? (
        <ul aria-label="Apontamentos de mão de obra" className="space-y-2">
          {entries.map((entry) => (
            <li key={entry.id} className="space-y-1 rounded-md border border-border p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium">{STATUS_TEXT[entry.status]}</p>
                {entry.status === "lancado" && entry.totalCents !== null ? <p className="font-semibold tabular-nums">{brl(entry.totalCents)}</p> : null}
              </div>
              <p className="text-xs text-muted-foreground">{`${nameOf(entry.technicianMemberId)} · ${dateTimeBr(entry.startedAt, companyZone)}${entry.endedAt ? ` a ${dateTimeBr(entry.endedAt, companyZone)}` : ""}`}</p>
              {entry.minutes !== null ? <p>{`${entry.minutes} min`}</p> : null}
              <p className="text-xs text-muted-foreground">{`${brl(entry.hourlyRateCents)} por hora`}</p>
              {entry.cancelReason ? <p className="text-xs text-muted-foreground">{`Motivo: ${entry.cancelReason}`}</p> : null}
              {canEdit && entry.status === "em_andamento" ? (
                <Button type="button" size="sm" className="min-h-9" disabled={stop.isPending} onClick={() => halt(entry)}>
                  <Square className="mr-1.5 size-4" aria-hidden="true" />
                  Parar cronômetro
                </Button>
              ) : null}
              {(entry.status === "em_andamento" && canEdit) || (entry.status === "lancado" && canEdit && canApprove) ? (
                <Button type="button" size="sm" variant="ghost" className="ml-2 min-h-9" aria-label={`Cancelar apontamento de ${entry.minutes !== null ? `${entry.minutes} min` : "cronômetro correndo"}`} onClick={() => setCanceling(entry)}>
                  Cancelar
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {canEdit && running ? (
        <div className="space-y-3 border-t border-border pt-3">
          {can("products") ? <SearchPicker
            label="Serviço de mão de obra"
            value={serviceText}
            chosen={serviceId !== null}
            onChange={(text) => { setServiceText(text); setServiceId(null); }}
            useResults={useServiceSearch}
            onPick={(option) => { setServiceId(option.id); setServiceText(option.label); }}
            listLabel="Serviços encontrados"
            placeholder="Digite o nome do serviço"
          /> : <RestrictedField label="Serviço de mão de obra" what="você não vê os produtos e serviços, e o apontamento precisa de um serviço do catálogo" />}
          <TechnicianSelect
            value={technicianValue}
            onChange={setTechnician}
            emptyLabel="Eu (quem está lançando)"
            currentName={order.technicianName ?? null}
            disabled={ownOnly}
            {...(ownOnly ? { hint: "Você aponta só a sua mão de obra." } : {})}
          />
          {showManual ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Início"><Input type="datetime-local" value={startedAt} onChange={(event) => setStartedAt(event.target.value)} /></Field>
              <Field label="Fim"><Input type="datetime-local" value={endedAt} onChange={(event) => setEndedAt(event.target.value)} /></Field>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={start.isPending} onClick={begin}>
              <Play className="mr-1.5 size-4" aria-hidden="true" />
              Iniciar cronômetro
            </Button>
            {showManual ? (
              <Button type="button" variant="outline" disabled={manual.isPending} onClick={launch}>Lançar horas</Button>
            ) : (
              <Button type="button" variant="outline" onClick={() => setShowManual(true)}>Lançar horas manualmente</Button>
            )}
          </div>
        </div>
      ) : null}
      {canEdit && !running ? <p className="text-xs text-muted-foreground">O cronômetro só liga com a OS em execução.</p> : null}
      {problem ? <ErrorNote>{problem}</ErrorNote> : null}

      {canceling ? (
        <CancelDialog
          entry={canceling}
          onClose={() => setCanceling(null)}
          onConfirm={async (reason, idempotencyKey) => {
            await cancel.mutateAsync({ entryId: canceling.id, reason, idempotencyKey });
          }}
        />
      ) : null}
    </section>
  );
}

function CancelDialog({ entry, onClose, onConfirm }: { entry: LaborEntry; onClose: () => void; onConfirm: (reason: string, idempotencyKey: string) => Promise<void> }) {
  const [keeper] = useState(() => createIdempotencyKeeper("apontar-cancelar"));
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = reason.trim().length >= 3;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await onConfirm(reason.trim(), keeper.keyFor(`${entry.id}|${entry.version}|${reason.trim()}`));
      onClose();
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível cancelar o apontamento.").message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Cancelar o apontamento</DialogTitle>
          <DialogDescription>{entry.status === "lancado" ? "O apontamento já lançado sai do total da OS. Só quem aprova ordens de serviço pode cancelá-lo." : "O cronômetro é descartado sem lançar horas."}</DialogDescription>
        </DialogHeader>
        <Field label="Motivo">
          <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
        </Field>
        {problem ? <ErrorNote>{problem}</ErrorNote> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={!valid || busy} onClick={() => void submit()}>Cancelar o apontamento</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
