import { useState } from "react";

import { Button } from "@/components/ui/button";
import type { InstantZone } from "@/lib/instante";

import { brl } from "../format";

import { detailErrorInfo, type AuthorityDivergence, type FiscalDocumentDetailData } from "./api";
import { useReviewAuthorityValues } from "./hooks";
import { dateTimeBr } from "./labels";

const FIELD_LABEL: Record<AuthorityDivergence["field"], string> = {
  vBC: "Base do ISS", vISSQN: "Valor do ISS", vCBS: "Valor da CBS", vIBSTot: "Valor do IBS", vLiq: "Valor líquido", vTotNF: "Total da nota",
};

/**
 * F4-102: quando a prefeitura ou a SEFIN nacional apurou valor diferente do calculado pelo DZ23, mostra os dois lado a lado. A tela só
 * mostra e registra a conferência: a nota, o título e o cálculo ficam como estão.
 */
export function AuthorityValues({ note, canEdit, timeZone }: { note: FiscalDocumentDetailData; canEdit: boolean; timeZone: InstantZone }) {
  const review = useReviewAuthorityValues(note.id);
  const [error, setError] = useState<string | null>(null);
  const divergences = note.authorityDivergences ?? [];
  if (divergences.length === 0) return null;
  const reviewedAt = divergences.every((item) => item.reviewedAt !== null) ? divergences[0]!.reviewedAt : null;
  const authority = note.type === "nfse" ? "Prefeitura" : "SEFIN nacional";
  return (
    <section aria-labelledby="valor-da-autoridade" className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h2 id="valor-da-autoridade" className="text-lg font-semibold">Valor da nota diferente na {authority === "Prefeitura" ? "prefeitura" : authority}</h2>
      <p>A nota está autorizada com o valor da {authority === "Prefeitura" ? "prefeitura" : authority}. O DZ23 não mudou a nota nem o financeiro: confira com o contador qual regra vale.</p>
      <table className="w-full max-w-xl tabular-nums">
        <thead>
          <tr className="border-b border-border text-left">
            <th scope="col" className="py-1 pr-2 font-medium">Valor</th>
            <th scope="col" className="py-1 pr-2 text-right font-medium">DZ23</th>
            <th scope="col" className="py-1 text-right font-medium">{authority}</th>
          </tr>
        </thead>
        <tbody>
          {divergences.map((item) => (
            <tr key={item.field}>
              <th scope="row" className="py-1 pr-2 text-left font-normal">{FIELD_LABEL[item.field]}</th>
              <td className="py-1 pr-2 text-right">{brl(item.dz23Cents)}</td>
              <td className="py-1 text-right">{brl(item.authorityCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {reviewedAt !== null ? <p role="status">Conferida em {dateTimeBr(reviewedAt, timeZone)}.</p> : null}
      {reviewedAt === null && canEdit ? (
        <Button type="button" variant="outline" className="min-h-11" disabled={review.isPending} aria-busy={review.isPending}
          onClick={() => { setError(null); review.mutate(undefined, { onError: (cause) => setError(detailErrorInfo(cause).message) }); }}>
          Marcar como conferida
        </Button>
      ) : null}
      {error ? <p role="alert" className="font-medium text-danger">{error}</p> : null}
    </section>
  );
}
