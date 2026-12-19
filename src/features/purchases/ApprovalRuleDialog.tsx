import { useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

import { purchaseErrorInfo, type ApprovalRule, type PurchaseErrorInfo } from "./api";
import { centsToInput, formatCents, parseMoneyToCents } from "./format";
import { useApprovalRuleEditor, useSaveApprovalRule } from "./hooks";
import { ActionError } from "./parts";

export interface ApprovalRuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * P-d (auditoria O7) — configurar a alçada de aprovação de compras (`PUT /api/purchases/approval-rule`, decisão
 * `settings.edit`, empresa inteira: "só os seus" recebe 403 `ACCESS_OWN_ONLY`). A alçada decide QUEM aprova, nunca dispensa
 * a aprovação. Vai a versão que a pessoa viu (`expectedVersion`; 0 sem alçada): se outra pessoa mudou antes, o servidor
 * recusa e a tela oferece carregar de novo.
 */
export function ApprovalRuleDialog({ open, onOpenChange }: ApprovalRuleDialogProps) {
  const query = useApprovalRuleEditor(open);
  const info = query.isError ? purchaseErrorInfo(query.error) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Alçada de aprovação</DialogTitle>
          <DialogDescription>Quem pode aprovar o próprio pedido de compra. Todo pedido continua passando por uma aprovação.</DialogDescription>
        </DialogHeader>
        {query.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando a alçada…" /> : null}
        {info ? (
          info.forbidden
            ? <p role="alert" className="text-sm font-medium text-danger">A alçada vale para a empresa inteira: o seu perfil não pode vê-la nem mudá-la. Peça a quem administra a empresa.</p>
            : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a alçada" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
        ) : null}
        {query.isSuccess ? (
          <RuleForm
            key={query.data ? `${query.data.id}-${query.data.version}` : "sem-alcada"}
            rule={query.data}
            reloading={query.isFetching}
            onReload={() => void query.refetch()}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function RuleForm({ rule, reloading, onReload, onClose }: { rule: ApprovalRule | null; reloading: boolean; onReload: () => void; onClose: () => void }) {
  const save = useSaveApprovalRule();
  const [minTotal, setMinTotal] = useState(rule ? centsToInput(rule.minTotalCents) : "");
  const [requireDifferent, setRequireDifferent] = useState(rule?.requireDifferentApprover ?? false);
  const [active, setActive] = useState(rule?.active ?? true);
  const [problem, setProblem] = useState<string | null>(null);
  const [failure, setFailure] = useState<PurchaseErrorInfo | null>(null);
  const minCents = minTotal.trim() ? parseMoneyToCents(minTotal) : 0;

  const submit = async () => {
    setFailure(null);
    if (minCents === null) { setProblem("Use o formato 1.234,50."); return; }
    setProblem(null);
    try {
      await save.mutateAsync({ minTotalCents: minCents, requireDifferentApprover: requireDifferent, active, expectedVersion: rule?.version ?? 0 });
      toast.success("Alçada salva.");
      onClose();
    } catch (error) {
      setFailure(purchaseErrorInfo(error));
    }
  };

  const concurrent = failure?.serverCode === "PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE";
  return (
    <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p className="rounded-md border border-border bg-muted p-3 text-sm">
        {rule
          ? `Hoje: ${rule.active ? "ligada" : "desligada"}, a partir de ${formatCents(rule.minTotalCents)}, ${rule.requireDifferentApprover ? "quem criou não aprova o próprio pedido" : "quem criou pode aprovar o próprio pedido"}.`
          : "Sem alçada configurada: quem tem permissão de aprovar compras aprova qualquer pedido, inclusive o próprio."}
      </p>
      <Field label="A partir de (valor do pedido)">
        <Input inputMode="decimal" value={minTotal} aria-invalid={problem ? true : undefined} onChange={(event) => setMinTotal(event.target.value)} />
      </Field>
      {problem ? <p role="alert" className="text-xs font-medium text-danger">{problem}</p> : null}
      <div className="flex items-center gap-2">
        <Checkbox id="alcada-outra-pessoa" checked={requireDifferent} onCheckedChange={(checked) => setRequireDifferent(checked === true)} />
        <label htmlFor="alcada-outra-pessoa" className="text-sm">Quem criou o pedido não aprova o próprio pedido a partir deste valor</label>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="alcada-ligada" checked={active} onCheckedChange={(checked) => setActive(checked === true)} />
        <label htmlFor="alcada-ligada" className="text-sm">Alçada ligada</label>
      </div>
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        <li>{`O que muda: ${active && requireDifferent && minCents !== null ? `pedidos a partir de ${formatCents(minCents)} precisam de outra pessoa para aprovar.` : "quem tem permissão de aprovar continua aprovando qualquer pedido."}`}</li>
        <li>Vale para os próximos pedidos aprovados, na empresa inteira. A mudança fica no histórico de auditoria.</li>
        <li>Para desfazer: abra a alçada de novo e mude os valores.</li>
      </ul>
      <ActionError info={failure} onRetry={concurrent ? onReload : undefined} retryLabel="Carregar a alçada de novo" />
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Voltar</Button>
        <Button type="submit" disabled={save.isPending || reloading}>Salvar alçada</Button>
      </DialogFooter>
    </form>
  );
}
