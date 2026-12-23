import { Button } from "@/components/ui/button";

export interface ChangedRow {
  label: string;
  now: string;
  typed: string;
}

/** O que outra pessoa mudou e quem está na tela não tocou: já aparece com o valor de agora no formulário. */
export interface ChangedByOthersRow {
  label: string;
  now: string;
  /** O valor quando a tela foi aberta. */
  before: string;
}

/** Aviso, não relatório: mudança em massa mostra as primeiras e conta o resto. */
const MAX_OTHERS = 20;

export interface ChangedMeanwhileProps {
  /** Só o que ficaria diferente do que vale agora. */
  rows: readonly ChangedRow[];
  others?: readonly ChangedByOthersRow[];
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
export function ChangedMeanwhile({ rows, others = [], busy, onKeepTyped, onKeepCurrent, locked }: ChangedMeanwhileProps) {
  return (
    <>
      {rows.length > 0 ? (
        <ul aria-label="O que está diferente" className="space-y-1 tabular-nums text-foreground">
          {rows.map((row, index) => (
            <li key={`${index}:${row.label}`} className="break-words"><span className="font-medium">{row.label}.</span> Agora: {row.now}. Você digitou: {row.typed}.</li>
          ))}
        </ul>
      ) : null}
      {others.length > 0 ? (
        <div className="space-y-1 text-foreground">
          <p>Outra pessoa também mudou isto, que você não tocou. O valor de agora já está no formulário e fica como está:</p>
          <ul aria-label="O que a outra pessoa mudou" className="space-y-1 tabular-nums">
            {others.slice(0, MAX_OTHERS).map((row, index) => (
              <li key={`${index}:${row.label}`} className="break-words"><span className="font-medium">{row.label}.</span> Agora: {row.now}. Quando você abriu: {row.before}.</li>
            ))}
          </ul>
          {others.length > MAX_OTHERS ? <p>E mais {others.length - MAX_OTHERS}, também já no formulário.</p> : null}
        </div>
      ) : null}
      {locked ? <p className="text-foreground">{locked.message}</p> : null}
      <div className="flex flex-wrap gap-2">
        {locked ? null : <Button type={onKeepTyped ? "button" : "submit"} size="sm" disabled={busy} onClick={onKeepTyped}>Salvar com o que eu digitei</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onKeepCurrent}>{locked ? locked.leaveLabel : "Ficar com o atual"}</Button>
      </div>
    </>
  );
}
