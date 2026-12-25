import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FUSO_PADRAO } from "@/lib/date-br";
import { timezoneOptionLabel } from "@/pages/settings/business-timezones";

import { timeBr } from "./api";
import { useAgendaCompanyId } from "./hooks";

const storageKey = (companyId: string) => `dz23.agenda.aviso-fuso.${companyId}`;

function alreadyRead(companyId: string): boolean {
  try {
    return localStorage.getItem(storageKey(companyId)) === "lido";
  } catch {
    return false;
  }
}

/**
 * FUSO-3 (P-F6-01): só para empresa fora do horário de Brasília. A agenda mostrava Brasília e passou a mostrar a hora da empresa: o
 * compromisso é o mesmo instante, mas o número na tela é outro. Quem marcou pelo número antigo precisa conferir. "Entendi" guarda neste
 * aparelho.
 */
export function AgendaZoneNotice({ timeZone }: { timeZone: string }) {
  const companyId = useAgendaCompanyId();
  const [read, setRead] = useState(() => alreadyRead(companyId));
  // Um meio-dia UTC qualquer de hoje (09:00 em Brasília): só serve para escrever a diferença.
  const example = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 12 * 3_600_000).toISOString();
  const now = timeBr(example, timeZone);
  const before = timeBr(example, FUSO_PADRAO);
  if (read || now === before) return null;
  const dismiss = () => {
    try { localStorage.setItem(storageKey(companyId), "lido"); } catch { /* sem armazenamento: o aviso volta na próxima visita */ }
    setRead(true);
  };
  return (
    <aside role="note" aria-label="Horário da agenda" className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/40 p-3 text-sm">
      <p className="min-w-0 flex-1">
        {`A agenda agora mostra a hora de ${timezoneOptionLabel(timeZone)}. Antes mostrava a de Brasília: um compromisso que aparecia às ${before} agora aparece às ${now}. `}
        Nenhum compromisso foi alterado. Se você combinou pela hora antiga, confira com o cliente e remarque se for preciso.
      </p>
      <Button type="button" size="sm" variant="outline" onClick={dismiss}>Entendi</Button>
    </aside>
  );
}