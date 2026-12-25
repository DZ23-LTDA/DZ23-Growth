import { Loader2, Undo2 } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serviceOrderErrorInfo, type PartMovement, type PartMovementKind, type PartReturnResult, type ServiceOrder } from "./api";
import { brl, dateTimeBr, qtyText, readQuantity } from "./format";
import { useProductUnits, useReturnPart, useServiceOrderParts } from "./hooks";
import { ErrorNote } from "./ErrorNote";

const KIND_TEXT: Record<PartMovementKind, string> = {
  consumo: "Consumida: saiu do estoque",
  devolucao: "Devolvida ao estoque",
  estorno: "Estornada: voltou ao estoque",
};

/** "2 UN" quando a unidade é conhecida; só o número quando o catálogo não respondeu. */
const qtyWithUnit = (qtyMilli: number, unit: string | null): string => (unit ? `${qtyText(qtyMilli)} ${unit}` : qtyText(qtyMilli));

type PanelOrder = Pick<ServiceOrder, "id" | "status" | "items">;

/**
 * P-c — peças da OS no estoque (`GET /api/service-orders/:id/parts`): reservas ativas (antes da conclusão) e movimentos do razão
 * (consumo na conclusão, devolução, estorno no cancelamento). O valor só aparece quando o servidor manda (quem vê custo); a tela
 * nunca calcula valor nem saldo. "Devolver peça" só na OS concluída e não faturada, para quem edita a OS: a confirmação mostra o
 * efeito no estoque (o valor proporcional é ESTIMADO, calculado pelo razão na confirmação) e o resultado mostra o valor REAL.
 */
export function PartsPanel({ order }: { order: PanelOrder }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canView = can("service_orders", "view");
  const canEdit = can("service_orders", "edit");
  const parts = useServiceOrderParts(order.id, canView);
  const data = parts.data;
  const productIds = data ? [...data.movements.map((movement) => movement.productId), ...data.reservations.map((reservation) => reservation.productId)] : [];
  const unitOf = useProductUnits(productIds, canView && can("products"));
  const [returning, setReturning] = useState<PartMovement | null>(null);

  const nameOf = (itemId: string): string => order.items.find((item) => item.id === itemId)?.description ?? "Peça";
  const canReturn = canEdit && order.status === "concluida";

  let body: ReactNode;
  const denied = !canView || (parts.isError && serviceOrderErrorInfo(parts.error).forbidden);
  if (denied) {
    body = <p className="text-sm text-muted-foreground">O seu perfil de acesso não vê as peças desta OS no estoque. Peça acesso a quem administra a empresa.</p>;
  } else if (parts.isPending) {
    body = <p role="status" className="text-sm text-muted-foreground">Carregando as peças…</p>;
  } else if (parts.isError) {
    body = (
      <div className="space-y-2 text-sm">
        <p className="text-danger">{`Não foi possível carregar as peças. ${serviceOrderErrorInfo(parts.error).message}`}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void parts.refetch()}>Tentar de novo</Button>
      </div>
    );
  } else if (data && data.movements.length === 0 && data.reservations.length === 0) {
    body = <p className="text-sm text-muted-foreground">Nenhuma peça reservada nem baixada ainda. As peças da OS são reservadas quando a execução começa e saem do estoque na conclusão.</p>;
  } else if (data) {
    body = (
      <div className="space-y-3">
        {data.reservations.length > 0 ? (
          <ul aria-label="Peças reservadas" className="space-y-2">
            {data.reservations.map((reservation) => (
              <li key={reservation.id}>
                <article aria-label={`${nameOf(reservation.itemId)} — reservada`} className="space-y-1 rounded-md border border-border p-3 text-sm">
                  <p className="break-words font-medium">{nameOf(reservation.itemId)}</p>
                  <p className="text-xs text-muted-foreground">Reservada para a execução</p>
                  <p className="tabular-nums">{qtyWithUnit(reservation.qtyMilli, unitOf(reservation.productId))}</p>
                </article>
              </li>
            ))}
          </ul>
        ) : null}
        {data.movements.length > 0 ? (
          <ul aria-label="Movimentos das peças" className="space-y-2">
            {data.movements.map((movement) => {
              const name = nameOf(movement.itemId);
              return (
                <li key={movement.id}>
                  <article aria-label={`${name} — ${KIND_TEXT[movement.kind]} em ${dateTimeBr(movement.createdAt, companyZone)}`} className="space-y-1 rounded-md border border-border p-3 text-sm">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 break-words font-medium">{name}</p>
                      {movement.valueCents !== undefined ? <p className="shrink-0 font-semibold tabular-nums">{brl(movement.valueCents)}</p> : null}
                    </div>
                    <p className="text-xs text-muted-foreground">{KIND_TEXT[movement.kind]}</p>
                    <p className="tabular-nums">{qtyWithUnit(movement.qtyMilli, unitOf(movement.productId))}</p>
                    {movement.reason ? <p className="break-words text-xs text-muted-foreground">{`Motivo: ${movement.reason}`}</p> : null}
                    <p className="text-xs text-muted-foreground">{dateTimeBr(movement.createdAt, companyZone)}</p>
                    {canReturn && movement.kind === "consumo" ? (
                      <Button type="button" size="sm" variant="outline" className="min-h-9" aria-label={`Devolver ${name} (saída de ${dateTimeBr(movement.createdAt, companyZone)})`} onClick={() => setReturning(movement)}>
                        <Undo2 className="mr-1.5 size-4" aria-hidden="true" />
                        Devolver peça
                      </Button>
                    ) : null}
                  </article>
                </li>
              );
            })}
          </ul>
        ) : null}
        {canEdit && order.status !== "concluida" && data.movements.some((movement) => movement.kind === "consumo") ? (
          <p className="text-xs text-muted-foreground">A devolução de peça é feita com a OS concluída e ainda não faturada.</p>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-labelledby="os-pecas" className="space-y-3 rounded-lg border border-border p-4">
      <h2 id="os-pecas" className="text-base font-semibold">Peças no estoque</h2>
      {body}
      {returning ? (
        <ReturnPartDialog orderId={order.id} movement={returning} name={nameOf(returning.itemId)} unit={unitOf(returning.productId)} onClose={() => setReturning(null)} />
      ) : null}
    </section>
  );
}

type Step = "form" | "review" | "done";

function ReturnPartDialog({ orderId, movement, name, unit, onClose }: { orderId: string; movement: PartMovement; name: string; unit: string | null; onClose: () => void }) {
  const returnPart = useReturnPart(orderId);
  const [keeper] = useState(() => createIdempotencyKeeper("devolver-peca"));
  const [step, setStep] = useState<Step>("form");
  const [quantity, setQuantity] = useState(qtyText(movement.qtyMilli));
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<PartReturnResult | null>(null);

  const qtyMilli = readQuantity(quantity);
  const trimmed = reason.trim();
  const valid = qtyMilli !== null && trimmed.length >= 3 && trimmed.length <= 500;

  const confirm = async () => {
    if (!valid || qtyMilli === null || returnPart.isPending) return;
    setProblem(null);
    try {
      const saved = await returnPart.mutateAsync({
        itemId: movement.itemId, movementId: movement.movementId, qtyMilli, reason: trimmed,
        idempotencyKey: keeper.keyFor(`${movement.movementId}|${qtyMilli}|${trimmed}`),
      });
      keeper.reset();
      setResult(saved);
      setStep("done");
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível devolver a peça. Tente de novo.");
      setProblem(info.uncertain ? `${info.message} Confirmar de novo é seguro: a chave é a mesma.` : info.message);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[92vh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Devolver peça ao estoque</DialogTitle>
          <DialogDescription>{`${name}: saíram ${qtyWithUnit(movement.qtyMilli, unit)} na conclusão da OS. Informe quanto volta e por quê.`}</DialogDescription>
        </DialogHeader>

        {step === "form" ? (
          <>
            <div className="space-y-3">
              <Field label="Quantidade a devolver">
                <Input inputMode="decimal" value={quantity} maxLength={20} aria-invalid={quantity.trim() !== "" && qtyMilli === null ? true : undefined} onChange={(event) => setQuantity(event.target.value)} />
              </Field>
              {quantity.trim() !== "" && qtyMilli === null ? <p role="alert" className="text-sm text-danger">Quantidade inválida: use números e vírgula para decimais (por exemplo 1,5).</p> : null}
              <Field label="Motivo da devolução">
                <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
              </Field>
              <p className="text-xs text-muted-foreground">O servidor confere se a quantidade cabe no que saiu desta peça.</p>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
              <Button type="button" disabled={!valid} onClick={() => setStep("review")}>Revisar devolução</Button>
            </DialogFooter>
          </>
        ) : null}

        {step === "review" && qtyMilli !== null ? (
          <>
            <div role="group" aria-label="Efeito no estoque" className="space-y-2 rounded-md border border-border p-3 text-sm">
              <p className="font-medium">Volta ao estoque</p>
              <p className="tabular-nums">{`${qtyWithUnit(qtyMilli, unit)} de ${name}`}</p>
              <p className="text-xs text-muted-foreground">No mesmo depósito e lote de onde a peça saiu.</p>
              {movement.valueCents !== undefined ? (
                <p className="text-xs text-muted-foreground">{`Valor estimado: proporcional ao custo da saída (${brl(movement.valueCents)} por ${qtyWithUnit(movement.qtyMilli, unit)}). O valor real é calculado pelo estoque na confirmação.`}</p>
              ) : null}
              <p className="break-words text-xs text-muted-foreground">{`Motivo: ${trimmed}`}</p>
              <p className="text-xs text-muted-foreground">Não dá para desfazer pela OS. Para corrigir, faça um lançamento manual de saída em Estoque.</p>
            </div>
            {problem ? <ErrorNote>{problem}</ErrorNote> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={returnPart.isPending} onClick={() => { setProblem(null); setStep("form"); }}>Corrigir</Button>
              <Button type="button" disabled={returnPart.isPending} aria-busy={returnPart.isPending} onClick={() => void confirm()}>
                {returnPart.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Confirmar devolução
              </Button>
            </DialogFooter>
          </>
        ) : null}

        {step === "done" && result ? (
          <>
            <div role="status" className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm">
              <p className="font-medium">Devolução registrada.</p>
              <p className="tabular-nums">{`Voltou ao estoque: ${qtyWithUnit(result.movement.qtyMilli, unit)} de ${name}.`}</p>
            </div>
            {result.movement.valueCents !== undefined ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-sm">
                <dt className="text-muted-foreground">Valor real devolvido ao estoque</dt>
                <dd className="text-right font-semibold tabular-nums">{brl(result.movement.valueCents)}</dd>
              </dl>
            ) : null}
            <DialogFooter>
              <Button type="button" onClick={onClose}>Fechar</Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
