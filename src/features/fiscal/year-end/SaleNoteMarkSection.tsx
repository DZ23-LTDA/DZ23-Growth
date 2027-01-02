import { FileX2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { useAccess } from "@/features/access/useAccess";
import { ApiError } from "@/lib/http/ApiError";

import { dateTimeBr } from "../detail/labels";
import { useOriginDocuments } from "../issue/hooks";
import { useSaleNoteMarks } from "./hooks";
import { SaleNoteMarkDialog } from "./SaleNoteMarkDialog";
import { MARK_KIND_LABELS } from "./texts";

import type { IssuedDocument } from "../issue/api";
import type { SaleNoteMark } from "./api";

const personName = (name: string | null) => name ?? "pessoa sem nome cadastrado";
/** A nota que vale, ou que ainda pode valer. A autorizada só de teste não tira a venda do aviso. */
const covers = (note: IssuedDocument | null) => note !== null && (note.legallyValid || note.status !== "autorizada");

/**
 * PEND-226 — na tela da venda: "Esta venda não vai ter nota por aqui". Marca com motivo, mostra a marcação que está valendo, desfaz e
 * guarda as desfeitas. Só a oferece enquanto falta nota de alguma parte da venda. O servidor decide a permissão: marcar pede "aprovar" em
 * Notas fiscais; quem só alcança os próprios registros (403) não vê a seção. Marcar não impede emitir. `readOnly` (venda cancelada): só o histórico.
 */
export function SaleNoteMarkSection({ saleId, number, readOnly = false }: { saleId: string; number: string; readOnly?: boolean }) {
  const { can } = useAccess();
  const zone = useCompanyZone();
  const canView = can("fiscal", "view");
  const canMark = canView && !readOnly && can("fiscal", "approve");
  const query = useSaleNoteMarks(saleId, canView);
  const documents = useOriginDocuments({ kind: "venda", saleId }, canView && !readOnly);
  const [chosen, setChosen] = useState<{ mark?: SaleNoteMark } | null>(null);

  const current = query.data?.find((mark) => mark.undoneAt === null);
  const undone = query.data?.filter((mark) => mark.undoneAt !== null) ?? [];
  const groups = documents.data?.groups ?? [];
  const live = documents.data?.live ?? [];
  const missingNote = documents.isSuccess && (groups.length > 0 ? groups.some((group) => !covers(group.live)) : !live.some(covers));
  const canOffer = canMark && query.isSuccess && !current && missingNote;

  if (query.isError) {
    // 403: só alcança os próprios registros. 404: a venda não é de marcar.
    const status = ApiError.from(query.error).httpStatus;
    if (status === 403 || status === 404 || !canMark) return null;
    return (
      <div className="space-y-2">
        <p className="text-muted-foreground">Não foi possível ver se a venda está marcada como sem nota por aqui.</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
      </div>
    );
  }

  return (
    <>
      {current ? (
        <div role="group" aria-label="Venda sem nota por aqui" className="space-y-1 break-words rounded-md border border-border bg-muted/40 p-3">
          <p className="font-medium">{readOnly ? "Antes de ser cancelada, esta venda foi marcada como sem nota por aqui" : "Esta venda não vai ter nota por aqui"}: {MARK_KIND_LABELS[current.kind]}</p>
          <p>{current.reason}</p>
          {current.documentNumber ? <p>{`Número da nota: ${current.documentNumber}`}</p> : null}
          {current.accessKey ? <p className="break-all">{`Chave: ${current.accessKey}`}</p> : null}
          <p className="text-xs text-muted-foreground">{`Marcada por ${personName(current.createdByName)} em ${dateTimeBr(current.createdAt, zone)}`}</p>
          {canMark ? <Button type="button" size="sm" variant="outline" onClick={() => setChosen({ mark: current })}>Desfazer a marcação</Button> : null}
        </div>
      ) : null}
      {canOffer ? (
        <Button type="button" variant="outline" className="h-auto min-h-9 whitespace-normal text-left" onClick={() => setChosen({})}>
          <FileX2 className="mr-2 size-4 shrink-0" aria-hidden="true" />
          Esta venda não vai ter nota por aqui
        </Button>
      ) : null}
      {undone.length > 0 ? (
        <details className="text-xs text-muted-foreground">
          <summary className="min-h-6 cursor-pointer">{`Marcações desfeitas (${undone.length})`}</summary>
          <ul aria-label="Marcações desfeitas" className="mt-1 space-y-2">
            {undone.map((mark) => (
              <li key={mark.id} className="break-words">
                <p>{`${MARK_KIND_LABELS[mark.kind]}: ${mark.reason}`}</p>
                <p>{`Marcada por ${personName(mark.createdByName)} em ${dateTimeBr(mark.createdAt, zone)}`}</p>
                <p>{`Desfeita por ${personName(mark.undoneByName)} em ${dateTimeBr(mark.undoneAt, zone)}: ${mark.undoneReason ?? ""}`}</p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {chosen ? <SaleNoteMarkDialog sale={{ saleId, number, ...(chosen.mark ? { mark: chosen.mark } : {}) }} onClose={() => setChosen(null)} /> : null}
    </>
  );
}
