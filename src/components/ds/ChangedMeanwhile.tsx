import { Button } from "@/components/ui/button";

export interface ChangedRow {
  label: string;
  now: string;
  typed: string;
}

export interface ChangedMeanwhileProps {
  /** Só o que ficaria diferente do que vale agora. */
  rows: readonly ChangedRow[];
  busy: boolean;
  /** Salva por cima do que vale agora com o que a pessoa digitou. Sem ela, o botão envia o formulário em volta. */
  onKeepTyped?: () => void;
  onKeepCurrent: () => void;
  /** O registro não aceita mais mudança: só resta voltar. */
  locked?: { message: string; leaveLabel: string };
}

/**
 * FIX-REV-E: o que mostrar, dentro do aviso de erro, quando o servidor recusa (409) porque o registro mudou com a tela aberta.
 * O que foi digitado continua no formulário; a pessoa vê "Agora" ao lado de "Você digitou" e escolhe.
 */
export function ChangedMeanwhile({ rows, busy, onKeepTyped, onKeepCurrent, locked }: ChangedMeanwhileProps) {
  return (
    <>
      {rows.length > 0 ? (
        <ul aria-label="O que está diferente" className="space-y-1 tabular-nums text-foreground">
          {rows.map((row) => (
            <li key={row.label} className="break-words"><span className="font-medium">{row.label}.</span> Agora: {row.now}. Você digitou: {row.typed}.</li>
          ))}
        </ul>
      ) : null}
      {locked ? <p className="text-foreground">{locked.message}</p> : null}
      <div className="flex flex-wrap gap-2">
        {locked ? null : <Button type={onKeepTyped ? "button" : "submit"} size="sm" disabled={busy} onClick={onKeepTyped}>Salvar com o que eu digitei</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onKeepCurrent}>{locked ? locked.leaveLabel : "Ficar com o atual"}</Button>
      </div>
    </>
  );
}
