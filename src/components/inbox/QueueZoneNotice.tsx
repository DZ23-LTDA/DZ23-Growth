import { useCallback, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { useAccess } from "@/features/access/useAccess";
import { FUSO_PADRAO } from "@/lib/date-br";
import { formatInstant } from "@/lib/instante";
import { timezoneOptionLabel } from "@/pages/settings/business-timezones";
import { InboxApiClient, type InboxQueueConfig } from "@/services/inbox-api-client";
import { useAuthStore } from "@/stores/authStore";

const keptKey = (companyId: string) => `dz23.atendimento.filas-em-brasilia.${companyId}`;

function readKept(companyId: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(keptKey(companyId)) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function minutesOfDay(instant: string, zone: string): number {
  const [hour, minute] = formatInstant(instant, zone, "hora").split(":").map(Number);
  return hour! * 60 + minute!;
}

/** Que horas são no fuso dado quando são 09:00 em Brasília (pela diferença de agora entre os dois relógios). */
function nineInBrasilia(zone: string): string {
  const now = new Date().toISOString();
  const minutes = (9 * 60 + minutesOfDay(now, zone) - minutesOfDay(now, FUSO_PADRAO) + 24 * 60) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
/**
 * FIX-F6-FINAL (R-F6-45, ponto 5): a tela antiga gravava São Paulo em toda fila de atendimento, sem dizer. Em empresa de outro fuso, o
 * horário e o prazo da fila contam pelo relógio de Brasília. Quem configura a empresa vê quais filas são e corrige cada uma com um clique;
 * nada muda sozinho, e a troca fica na trilha do atendimento com o fuso de antes e o de depois.
 */
export function QueueZoneNotice() {
  const companyZone = useCompanyZone();
  const companyId = useAuthStore((state) => state.selectedCompanyId) ?? "";
  const { can } = useAccess();
  const other = companyZone !== null && nineInBrasilia(companyZone) !== nineInBrasilia(FUSO_PADRAO);
  const enabled = can("settings", "edit") && other && companyId !== "";
  const [queues, setQueues] = useState<InboxQueueConfig[]>([]);
  const [kept, setKept] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      return (await InboxApiClient.listQueues()).filter((queue) => queue.active && queue.timezone === FUSO_PADRAO);
    } catch {
      // Sem a lista não há o que avisar: a tela de conversas mostra a própria falha de rede.
      return [];
    }
  }, []);

  useEffect(() => {
    let alive = true;
    setQueues([]);
    setDone(null);
    setError(null);
    setKept(readKept(companyId));
    if (enabled) void load().then((found) => { if (alive) setQueues(found); });
    return () => { alive = false; };
  }, [enabled, companyId, load]);

  if (!enabled || companyZone === null) return null;
  const label = timezoneOptionLabel(companyZone);
  const wrong = queues.filter((queue) => !kept.includes(queue.id));

  const fix = async (queue: InboxQueueConfig) => {
    setBusy(queue.id);
    setError(null);
    try {
      await InboxApiClient.update("queues", queue.id, { timezone: companyZone });
      setQueues((current) => current.filter((item) => item.id !== queue.id));
      setDone(`Fila ${queue.name}: o horário de atendimento agora é o de ${label}.`);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Não foi possível trocar o horário da fila. Tente de novo.");
    } finally {
      setBusy(null);
    }
  };
  const keep = (queue: InboxQueueConfig) => {
    const next = [...kept, queue.id];
    try { localStorage.setItem(keptKey(companyId), JSON.stringify(next)); } catch { /* sem armazenamento: o aviso volta na próxima visita */ }
    setKept(next);
  };

  return (
    <>
      {done ? <p role="status" className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">{done}</p> : null}
      {wrong.length > 0 ? (
        <section aria-label="Horário das filas de atendimento" className="mb-3 space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <p>
            <span className="font-medium">{wrong.length === 1 ? "Uma fila de atendimento está no horário de Brasília." : `${wrong.length} filas de atendimento estão no horário de Brasília.`}</span>
            {` A empresa está em ${label}: uma fila que abre às 09:00 está abrindo às ${nineInBrasilia(companyZone)} no relógio da empresa, e o prazo de resposta conta por esse horário. Corrigir vale para as próximas conversas; os prazos já marcados não mudam.`}
          </p>
          {error ? <p role="alert" className="text-danger">{error}</p> : null}
          <ul className="space-y-2">
            {wrong.map((queue) => (
              <li key={queue.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{queue.name}</span>
                <span className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" className="min-h-11 sm:min-h-0" disabled={busy !== null} aria-busy={busy === queue.id} aria-label={`Usar o horário da empresa na fila ${queue.name}`} onClick={() => void fix(queue)}>Usar o horário da empresa</Button>
                  <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" disabled={busy !== null} aria-label={`Manter o horário de Brasília na fila ${queue.name}`} onClick={() => keep(queue)}>Manter Brasília</Button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
