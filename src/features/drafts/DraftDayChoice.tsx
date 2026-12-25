import { useId, useRef } from "react";

import { Button } from "@/components/ui/button";

import type { DraftDayQuestion } from "./useDraftDay";

const dayBr = (day: string) => day.split("-").reverse().join("/");
const inSentence = (labels: readonly string[]) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} e ${labels.at(-1)}`);

/** FIX-F6-FINAL (P-F6-05): a pergunta, no topo do formulário. Tentar salvar sem escolher traz o foco para cá. */
export function DraftDayChoice({ question }: { question: DraftDayQuestion | null }) {
  const id = useId();
  const focused = useRef(false);
  if (!question) {
    focused.current = false;
    return null;
  }
  const focusOnce = (button: HTMLButtonElement | null) => {
    if (!button || !question.asked || focused.current) return;
    focused.current = true;
    button.focus();
  };
  return (
    <div role="group" aria-label="Data do rascunho" aria-describedby={id} className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
      <p id={id}>
        <span className="font-medium">{`Este rascunho é de ${dayBr(question.draftDay)} e hoje é ${dayBr(question.today)}.`}</span>
        {` ${inSentence(question.labels)}: qual data vale?`}
      </p>
      {question.asked ? <p role="alert" className="font-medium text-danger">Escolha a data antes de salvar.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button ref={focusOnce} type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" onClick={question.keep}>{`Manter ${dayBr(question.draftDay)}`}</Button>
        <Button type="button" size="sm" className="min-h-11 sm:min-h-0" onClick={question.useToday}>{`Usar hoje, ${dayBr(question.today)}`}</Button>
      </div>
    </div>
  );
}
