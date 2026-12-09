import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper, type IdempotencyKeeper } from "@/lib/idempotency";

import { CHARGE_KIND_LABELS, financeErrorInfo, type ChargeKind } from "./api";
import { brl } from "./format";
import { useCreateCharge } from "./hooks";

export interface ChargeTarget {
  installmentId: string;
  description: string;
  openCents: number;
}

export interface ChargeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targets: readonly ChargeTarget[];
  onDone?: () => void;
}

const KINDS: ChargeKind[] = ["boleto_pix", "pix", "cartao_link", "pix_automatico"];

type Outcome = "ok" | "ja";

/**
 * F3-I1 — "Cobrar": gera a cobrança (boleto com Pix, Pix, cartão por link ou Pix Automático) de cada parcela
 * escolhida (E1). Cada parcela tem a sua chave de idempotência, que se mantém enquanto o lote não termina: se uma
 * parcela falhar, o diálogo fica aberto com o resultado de cada uma e "Repetir as que faltam" cobra só as que
 * faltaram, com as mesmas chaves. Parcela que já tinha cobrança ativa (409) conta como "já cobrada". Provedor
 * sem credencial: "Pronto, aguardando credencial" (nada é gerado).
 */
export function ChargeDialog({ open, onOpenChange, targets, onDone }: ChargeDialogProps) {
  const [kind, setKind] = useState<ChargeKind>("boleto_pix");
  const [problem, setProblem] = useState<{ message: string; pending: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keepers = useRef(new Map<string, IdempotencyKeeper>());
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const create = useCreateCharge();

  // Fechou: o próximo lote começa do zero (chaves e resultados novos).
  useEffect(() => {
    if (open) return;
    keepers.current = new Map();
    setOutcomes(new Map());
    setProblem(null);
  }, [open]);

  if (!open || targets.length === 0) return null;
  const total = targets.reduce((sum, target) => sum + target.openCents, 0);

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    busyRef.current = true;
    setBusy(true);
    const results = new Map(outcomes);
    const settled = () => targets.filter((target) => results.has(target.installmentId)).length;
    try {
      for (const target of targets) {
        if (results.has(target.installmentId)) continue;
        let keeper = keepers.current.get(target.installmentId);
        if (!keeper) {
          keeper = createIdempotencyKeeper("cobranca");
          keepers.current.set(target.installmentId, keeper);
        }
        try {
          await create.mutateAsync({ installmentId: target.installmentId, kind, idempotencyKey: keeper.keyFor(kind) });
          results.set(target.installmentId, "ok");
        } catch (error) {
          if (financeErrorInfo(error).serverCode !== "CHARGE_ALREADY_ACTIVE") {
            setOutcomes(new Map(results));
            throw Object.assign(error instanceof Error ? error : new Error(String(error)), { stoppedAt: target.description });
          }
          results.set(target.installmentId, "ja");
        }
        keeper.reset();
      }
      setOutcomes(new Map(results));
      const already = [...results.values()].filter((outcome) => outcome === "ja").length;
      toast.success(targets.length === 1 ? (already ? "Esta parcela já tinha cobrança ativa." : "Cobrança gerada.") : already ? `${targets.length - already} cobranças geradas; ${already} já tinham cobrança ativa.` : `${targets.length} cobranças geradas.`);
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      const info = financeErrorInfo(error, undefined, { idempotent: true });
      const done = settled();
      const stoppedAt = (error as { stoppedAt?: string }).stoppedAt;
      setProblem({
        pending: info.providerPending,
        message: info.providerPending
          ? "Pronto, aguardando credencial: o provedor de cobrança ainda não foi conectado, então nada foi gerado. Conecte em Configurações › Integrações."
          : `${done > 0 ? `${done} de ${targets.length} cobranças foram geradas. ` : ""}${stoppedAt && targets.length > 1 ? `Parou em "${stoppedAt}": ` : ""}${info.message}`,
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Cobrar</DialogTitle>
          <DialogDescription>
            {targets.length === 1 ? `${targets[0]!.description} · ${brl(targets[0]!.openCents)}` : `${targets.length} parcelas · ${brl(total)} em aberto`}. O cliente recebe o link para pagar.
          </DialogDescription>
        </DialogHeader>
        {problem ? (
          <p role={problem.pending ? "status" : "alert"} className={problem.pending ? "rounded-md border border-border bg-muted p-3 text-sm" : "rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger"}>
            {problem.message}
          </p>
        ) : null}
        {outcomes.size > 0 && targets.length > 1 ? (
          <ul aria-label="Resultado por parcela" className="space-y-1 text-sm">
            {targets.map((target) => {
              const outcome = outcomes.get(target.installmentId);
              return (
                <li key={target.installmentId} className={outcome ? "text-foreground" : "text-danger"}>
                  <strong>{target.description}:</strong> {outcome === "ok" ? "cobrança gerada" : outcome === "ja" ? "já tinha cobrança ativa" : "faltou"}
                </li>
              );
            })}
          </ul>
        ) : null}
        <Field label="Como cobrar">
          <NativeSelect value={kind} disabled={busy || outcomes.size > 0} onChange={(event) => setKind(event.target.value as ChargeKind)}>
            {KINDS.map((item) => <option key={item} value={item}>{CHARGE_KIND_LABELS[item]}</option>)}
          </NativeSelect>
        </Field>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {outcomes.size > 0 ? `Repetir as que faltam (${targets.length - targets.filter((target) => outcomes.has(target.installmentId)).length})` : "Gerar cobrança"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
