import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";

import { useTechnicians } from "./hooks";

export interface TechnicianSelectProps {
  /** Id do técnico escolhido; "" = a opção vazia (`emptyLabel`). */
  value: string;
  onChange: (value: string) => void;
  /** Texto da opção vazia: "Sem técnico", "Todos os técnicos", "Escolha o técnico"… */
  emptyLabel: string;
  /** Nome do técnico atual quando ele não está na lista (membro inativo): nunca mostra o id. */
  currentName?: string | null;
  label?: string;
  disabled?: boolean;
  /** Frase curta abaixo do campo (por exemplo, por que está travado). */
  hint?: string;
}

const SELECT_CLASS = "h-11 w-full rounded-md border border-input bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60";

/**
 * P-b — escolha do técnico PELO NOME (`GET /api/service-orders/technicians`: id e nome dos membros ativos da empresa, sem
 * e-mail). O valor enviado continua sendo o id. A lista vem do servidor e já sai ordenada por ele; a tela não filtra quem pode.
 */
export function TechnicianSelect({ value, onChange, emptyLabel, currentName, label = "Técnico", disabled = false, hint }: TechnicianSelectProps) {
  const id = useId();
  const hintId = `${id}-dica`;
  const technicians = useTechnicians();
  const list = technicians.data ?? [];
  const missing = value !== "" && !list.some((technician) => technician.id === value);

  return (
    <div className="space-y-1">
      <Field label={label} id={id}>
        <select id={id} className={SELECT_CLASS} value={value} disabled={disabled} aria-describedby={hint ? hintId : undefined} onChange={(event) => onChange(event.target.value)}>
          <option value="">{emptyLabel}</option>
          {missing ? <option value={value}>{currentName?.trim() ? currentName : "Técnico atual"}</option> : null}
          {list.map((technician) => <option key={technician.id} value={technician.id}>{technician.name}</option>)}
        </select>
      </Field>
      {hint ? <p id={hintId} className="text-xs text-muted-foreground">{hint}</p> : null}
      {technicians.isPending && technicians.fetchStatus === "fetching" ? <p role="status" className="text-xs text-muted-foreground">Carregando os técnicos…</p> : null}
      {technicians.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-danger">
          <span>Não foi possível carregar a lista de técnicos.</span>
          <Button type="button" size="sm" variant="outline" className="min-h-9" onClick={() => void technicians.refetch()}>Carregar de novo</Button>
        </div>
      ) : null}
    </div>
  );
}
