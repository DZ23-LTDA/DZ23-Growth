import { useCallback, useState } from "react";

import type { BusinessDay } from "@/hooks/useBusinessDay";

import type { DraftForm } from "./useDraftForm";

export interface DraftDayField<T> {
  /** Nome do campo como está na tela, para dizer o que muda. */
  label: string;
  /** A data do campo; "" quando ele não aparece neste formulário agora. */
  read: (values: T) => string;
}

export interface DraftDayQuestion {
  draftDay: string;
  today: string;
  labels: string[];
  keep: () => void;
  useToday: () => void;
  /** A pessoa tentou salvar sem escolher. */
  asked: boolean;
}

/**
 * FIX-F6-FINAL (P-F6-05): rascunho de outro dia. As datas que a tela tinha sugerido (o "hoje" daquele dia) não mudam sozinhas nem seguem
 * caladas: a pessoa escolhe entre a data do rascunho e hoje. Data que ela mesma escolheu fica como está e não entra na pergunta.
 *
 * `reseed` é a troca que o formulário já faz na virada do dia. `requireChoice` devolve `true` (e chama a atenção) quando falta escolher:
 * quem salva para ali.
 */
export function useDraftDay<T>(
  form: Pick<DraftForm<T>, "values" | "setValues" | "draftDay" | "settleDraftDay">,
  day: Pick<BusinessDay, "today" | "todayNow">,
  fields: ReadonlyArray<DraftDayField<T>>,
  reseed: (values: T, from: string, to: string) => T,
): { question: DraftDayQuestion | null; requireChoice: () => boolean } {
  const [asked, setAsked] = useState(false);
  const { values, setValues, draftDay, settleDraftDay } = form;
  const { today, todayNow } = day;
  const labels = draftDay !== null && today !== "" && draftDay < today ? fields.filter((field) => field.read(values) === draftDay).map((field) => field.label) : [];
  const open = labels.length > 0;
  const settle = useCallback(() => { setAsked(false); settleDraftDay(); }, [settleDraftDay]);
  const requireChoice = useCallback(() => {
    if (open) setAsked(true);
    return open;
  }, [open]);
  const question = open && draftDay !== null
    ? { draftDay, today, labels, asked, keep: settle, useToday: () => { setValues((current) => reseed(current, draftDay, todayNow() || today)); settle(); } }
    : null;
  return { question, requireChoice };
}
