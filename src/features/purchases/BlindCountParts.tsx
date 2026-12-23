import { useCompanyZone } from "@/contexts/company-zone";
import type { EnteredNoteBefore } from "./api";
import { formatCents, formatIssuedDay } from "./format";

/**
 * FIX-O14A (R3-M-01, R3-M-02): enquanto há contagem cega e o perfil não aprova inventário, o SERVIDOR omite os números que dariam
 * o saldo (disponível, custo médio estimado, posição da empresa). A tela só diz que estão ocultos — não calcula nada.
 */
export const BLIND_COUNT_HIDDEN = "Oculto (contagem cega)";

/** Aviso curto abaixo da tabela quando alguma linha veio sem número por contagem cega. */
export function BlindCountNote() {
  return (
    <p className="text-xs text-muted-foreground">
      Há contagem cega em andamento: os números marcados como ocultos aparecem quando a contagem terminar ou para quem aprova o inventário.
    </p>
  );
}

/** Final da chave de acesso (número e série estão nela): o suficiente para achar a nota sem a chave inteira. */
function shortKey(accessKey: string): string {
  return accessKey.length > 12 ? `…${accessKey.slice(-12)}` : accessKey;
}

/**
 * FIX-O14A (R3-B-01) na tela do recebimento manual: a nota deste fornecedor JÁ entrou no estoque pela entrada por XML ANTES de
 * este recebimento ser aberto. Não bloqueia (o servidor deixa confirmar: pode ser outra compra), mas avisa que confirmar pode
 * dar a mesma mercadoria e a mesma conta duas vezes. As notas e os totais vêm do servidor.
 */
export function EnteredNotesBeforeWarning({ notes, hidden = 0 }: { notes: readonly EnteredNoteBefore[] | undefined; hidden?: number | undefined }) {
  const companyZone = useCompanyZone();
  if (!notes || notes.length === 0) return null;
  return (
    <section aria-label="Nota deste fornecedor já entrou por XML" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h3 className="font-semibold">Atenção: nota deste fornecedor já deu entrada por XML</h3>
      <p>
        {notes.length === 1 ? "Esta nota já entrou no estoque, com a conta a pagar dela," : "Estas notas já entraram no estoque, com a conta a pagar delas,"}
        {" antes de este recebimento ser aberto. Se a mercadoria é a mesma, confirmar daria entrada e conta em dobro: cancele este recebimento. Se for outra compra, pode confirmar."}
      </p>
      <ul aria-label="Notas que já entraram por XML" className="space-y-1">
        {notes.map((note) => (
          <li key={note.id} className="rounded-md border border-border bg-background p-2">
            {`Nota ${shortKey(note.accessKey)}`}
            {note.issuedAt ? ` · emitida em ${formatIssuedDay(note.issuedAt, companyZone)}` : ""}
            {note.totalCents !== undefined ? ` · ${formatCents(note.totalCents)}` : ""}
            {note.receiptId === undefined ? " · entrada em recebimento fora do seu acesso" : ""}
          </li>
        ))}
      </ul>
      {hidden > 0 ? (
        <p className="text-xs text-muted-foreground">
          {hidden === 1 ? "1 dessas notas entrou por um recebimento que o seu perfil não vê." : `${hidden} dessas notas entraram por recebimentos que o seu perfil não vê.`}
        </p>
      ) : null}
    </section>
  );
}
