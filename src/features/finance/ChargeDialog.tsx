import { useRef, useState } from "react";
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

/**
 * F3-I1 — "Cobrar": gera a cobrança (boleto com Pix, Pix, cartão por link ou Pix Automático) de cada parcela
 * escolhida (E1). Cada parcela tem a sua chave de idempotência: repetir não gera cobrança em dobro. Provedor
 * sem credencial: "Pronto, aguardando credencial" (nada é gerado).
 */
export function ChargeDialog({ open, onOpenChange, targets, onDone }: ChargeDialogProps) {
  const [kind, setKind] = useState<ChargeKind>("boleto_pix");
  const [problem, setProblem] = useState<{ message: string; pending: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keepers = useRef(new Map<string, IdempotencyKeeper>());
  const create = useCreateCharge();

  if (!open || targets.length === 0) return null;
  const total = targets.reduce((sum, target) => sum + target.openCents, 0);

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    busyRef.current = true;
    setBusy(true);
    let done = 0;
    try {
      for (const target of targets) {
        let keeper = keepers.current.get(target.installmentId);
        if (!keeper) {
          keeper = createIdempotencyKeeper("cobranca");
          keepers.current.set(target.installmentId, keeper);
        }
        await create.mutateAsync({ installmentId: target.installmentId, kind, idempotencyKey: keeper.keyFor(kind) });
        keeper.reset();
        done += 1;
      }
      toast.success(targets.length === 1 ? "Cobrança gerada." : `${targets.length} cobranças geradas.`);
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      const info = financeErrorInfo(error);
      const prefix = done > 0 ? `${done} de ${targets.length} cobranças foram geradas. ` : "";
      setProblem({
        pending: info.providerPending,
        message: info.providerPending
          ? "Pronto, aguardando credencial: o provedor de cobrança ainda não foi conectado, então nada foi gerado. Conecte em Configurações › Integrações."
          : `${prefix}${info.message}`,
      });
      if (done > 0) onDone?.();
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
        <Field label="Como cobrar">
          <NativeSelect value={kind} disabled={busy} onChange={(event) => setKind(event.target.value as ChargeKind)}>
            {KINDS.map((item) => <option key={item} value={item}>{CHARGE_KIND_LABELS[item]}</option>)}
          </NativeSelect>
        </Field>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Gerar cobrança
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
