import { useState } from "react";

import { ApiError } from "@/lib/http/ApiError";

import type { ReportResult } from "./api";

const FIRST_PAGE: ReadonlyArray<string | undefined> = [undefined];

/**
 * O caminho de quem anda numa lista de detalhe (REQ-F6-031): um cursor por página já aberta, a atual por último. Avançar usa o
 * `nextCursor` que o servidor mandou (a página seguinte começa depois da última linha vista); voltar refaz o caminho. Relatório que só
 * pagina por número não manda `nextCursor`: a página entra no caminho sem cursor, e o pedido vai só com o número.
 */
export function useListTrail() {
  const [trail, setTrail] = useState(FIRST_PAGE);
  const page = trail.length;
  return {
    page,
    cursor: trail[page - 1],
    toFirstPage: () => setTrail(FIRST_PAGE),
    /** `shown` = a página que está na tela, já carregada; durante a carga (`null`) avançar não faz nada, para não pular página. */
    goTo: (next: number, shown: ReportResult["page"]) => {
      if (next <= page) setTrail(trail.slice(0, Math.max(1, next)));
      else if (shown?.page === page && next === page + 1) setTrail([...trail, shown.nextCursor ?? undefined]);
    },
  };
}

/** O servidor recusou a continuação (ex.: o dia virou com a tela aberta e "mês atual" passou a ser outro período). */
export const isStaleCursor = (error: unknown): boolean => error instanceof ApiError && error.details?.serverCode === "REPORT_CURSOR_INVALID";
