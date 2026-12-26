import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { makeIdempotencyKey } from "@/lib/idempotency";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import { salesErrorInfo, type SaleApproval, type SalesErrorInfo } from "./api";
import { useConvertSalesDocument, useInvoiceSalesOrder } from "./hooks";

export type ConvertTarget = "venda" | "pedido" | "faturar";

const LABEL: Record<ConvertTarget, string> = {
  venda: "Converter em venda",
  pedido: "Gerar pedido",
  faturar: "Faturar pedido",
};

export interface ConvertButtonProps {
  document: Pick<SalesDocument, "id" | "kind" | "number" | "version">;
  to: ConvertTarget;
  /** O documento criado (ou o já existente, quando a conversão se repete). */
  onDone: (created: SalesDocument) => void;
  /**
   * Recusa do servidor (crédito, total a conferir, alçada, situação). `retry` repete com o que a pessoa
   * confirmou, somado ao que ela já tinha confirmado, e a MESMA chave de idempotência (só quem tem
   * `sales.approve` deve ver o botão que libera o crédito).
   */
  onProblem: (info: SalesErrorInfo, retry: (approval: SaleApproval) => void) => void;
  variant?: "default" | "outline";
}

/**
 * F2-G5 — conversão em 1 clique (orçamento → venda ou pedido; pedido → venda).
 *
 * Clique duplo: a trava em `ref` barra o segundo clique antes de o botão desabilitar; a chave de
 * idempotência é a mesma enquanto o botão existir, então uma resposta perdida e um novo clique
 * devolvem o MESMO documento (o servidor também devolve o destino ativo, F2-FIX6).
 */
export function ConvertButton({ document, to, onDone, onProblem, variant = "default" }: ConvertButtonProps) {
  const convert = useConvertSalesDocument();
  const invoice = useInvoiceSalesOrder();
  const busyRef = useRef(false);
  const keyRef = useRef(makeIdempotencyKey(to === "faturar" ? "faturar" : `converter-${to}`));
  const [busy, setBusy] = useState(false);

  const run = async (approval: SaleApproval) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const input = { id: document.id, idempotencyKey: keyRef.current, version: document.version, ...approval };
      const created = to === "faturar" ? await invoice.mutateAsync(input) : await convert.mutateAsync({ ...input, to });
      onDone(created);
    } catch (error) {
      onProblem(salesErrorInfo(error), (added) => void run({ ...approval, ...added }));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Button type="button" variant={variant} disabled={busy} aria-busy={busy} onClick={() => void run({})}>
      {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
      {LABEL[to]}
    </Button>
  );
}
