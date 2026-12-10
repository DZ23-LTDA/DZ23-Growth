import { CheckCircle2, Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/features/catalog/fields";

import { bankingErrorInfo, type AccountLink, type BankAccount, type BankConnection, type ProviderAccount } from "./api";
import { useLinkConnectionAccounts, useSyncBankConnection } from "./hooks";

export interface ConnectionLinkPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connection: BankConnection | null;
  /** Contas ativas do DZ23. */
  accounts: readonly BankAccount[];
  /** Todas as conexões (para saber que conta já recebe extrato de outro banco). */
  allConnections: readonly BankConnection[];
  /** `bank_accounts.create`: pode criar a conta do DZ23 a partir da do banco. */
  canCreateAccounts: boolean;
  /** `reconciliation.create`: pode pedir a atualização do extrato. */
  canSync: boolean;
  onLinked?: () => void;
}

const NEW = "nova";
const SKIP = "skip";

const PROVIDER_KIND_LABELS: Readonly<Record<ProviderAccount["kind"], string>> = {
  corrente: "Conta corrente",
  poupanca: "Poupança",
  cartao_credito: "Cartão de crédito",
  outro: "Outra conta",
};

function digits(text: string | null | undefined): string {
  return (text ?? "").replace(/\D/gu, "");
}

function providerLabel(account: ProviderAccount): string {
  const parts = [account.bankName, PROVIDER_KIND_LABELS[account.kind]];
  if (account.branch) parts.push(`Ag. ${account.branch}`);
  if (account.number) parts.push(`Conta ${account.number}`);
  return parts.join(" · ");
}

function newLines(inserted: number): string {
  if (inserted === 0) return "Nenhum lançamento novo no extrato.";
  return inserted === 1 ? "1 lançamento novo no extrato." : `${inserted} lançamentos novos no extrato.`;
}

/**
 * F3-I2 — passo "Escolha a conta do DZ23 para cada conta do banco" (volta do Open Finance). Cada conta
 * que o banco liberou vira uma escolha: uma conta do DZ23 (a de mesmo número já vem sugerida), uma conta
 * nova criada a partir da do banco, ou "Não ligar". Conta do DZ23 que já recebe extrato de outro banco
 * fica desabilitada: o servidor só aceita uma conexão por conta.
 */
export function ConnectionLinkPanel({ open, onOpenChange, connection, accounts, allConnections, canCreateAccounts, canSync, onLinked }: ConnectionLinkPanelProps) {
  const baseId = useId().replace(/:/gu, "");
  const link = useLinkConnectionAccounts();
  const sync = useSyncBankConnection();
  const submitting = useRef(false);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const linkedIds = useMemo(() => new Map((connection?.accounts ?? []).map((item) => [item.providerAccountId, item.bankAccountId])), [connection]);
  const pending = useMemo(() => (connection?.providerAccounts ?? []).filter((account) => !linkedIds.has(account.providerAccountId)), [connection, linkedIds]);
  const takenElsewhere = useMemo(() => {
    const ids = new Set<string>();
    for (const other of allConnections) {
      if (other.id === connection?.id || other.status === "revogada") continue;
      for (const item of other.accounts) ids.add(item.bankAccountId);
    }
    return ids;
  }, [allConnections, connection?.id]);
  const nameOf = (id: string) => accounts.find((account) => account.id === id)?.name ?? "conta do DZ23";

  // Cada abertura (ou outra conexão) começa do zero. Atualizar a lista depois de ligar NÃO volta a esta tela:
  // "Contas ligadas" só sai ao fechar o painel ou ao abrir outra conexão.
  const connectionId = connection?.id;
  useEffect(() => {
    if (!open) return;
    setDone(false);
    setProblem(null);
    setNotice(null);
    submitting.current = false;
  }, [open, connectionId]);

  // Sugestão de cada conta do banco: a conta do DZ23 de mesmo banco e número; senão, criar nova.
  // Congelada depois de ligar (a conexão atualizada já não tem contas pendentes).
  useEffect(() => {
    if (!open || done) return;
    const taken = new Set<string>(takenElsewhere);
    const next: Record<string, string> = {};
    for (const provider of pending) {
      const match = accounts.find((account) => !taken.has(account.id)
        && digits(account.accountNumber) !== "" && digits(account.accountNumber) === digits(provider.number)
        && (account.bankCode ?? "") === (provider.bankCode ?? ""));
      if (match) {
        next[provider.providerAccountId] = match.id;
        taken.add(match.id);
      } else {
        next[provider.providerAccountId] = canCreateAccounts ? NEW : "";
      }
    }
    setChoices(next);
  }, [open, done, pending, accounts, takenElsewhere, canCreateAccounts]);

  const links: AccountLink[] = pending.flatMap((provider) => {
    const choice = choices[provider.providerAccountId] ?? "";
    return choice === "" || choice === SKIP ? [] : [{ providerAccountId: provider.providerAccountId, bankAccountId: choice }];
  });

  const submit = async () => {
    if (!connection || submitting.current || links.length === 0) return;
    submitting.current = true;
    setProblem(null);
    try {
      await link.mutateAsync({ connectionId: connection.id, links });
      setDone(true);
      onLinked?.();
    } catch (error) {
      setProblem(bankingErrorInfo(error).message);
    } finally {
      submitting.current = false;
    }
  };

  const refreshNow = async () => {
    if (!connection) return;
    setProblem(null);
    setNotice(null);
    try {
      setNotice(newLines((await sync.mutateAsync(connection.id)).inserted));
    } catch (error) {
      setProblem(bankingErrorInfo(error).message);
    }
  };

  // Uma conta do DZ23 não recebe o extrato de duas contas do banco: a escolhida em outra linha fica desabilitada.
  const usedBy = (providerAccountId: string) => {
    const ids = new Set<string>();
    for (const [other, choice] of Object.entries(choices)) {
      if (other !== providerAccountId && choice !== "" && choice !== NEW && choice !== SKIP) ids.add(choice);
    }
    return ids;
  };

  const busy = link.isPending || sync.isPending;
  const formId = `${baseId}-form`;

  return (
    <SidePanel
      open={open}
      onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}
      title="Ligar as contas do banco"
      footer={done ? (
        <Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button>
      ) : connection && pending.length > 0 ? (
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Agora não</Button>
          <Button type="submit" form={formId} disabled={busy || links.length === 0}>
            {link.isPending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Ligar contas
          </Button>
        </>
      ) : (
        <Button type="button" onClick={() => onOpenChange(false)}>Fechar</Button>
      )}
    >
      {!connection ? (
        <p className="text-sm text-muted-foreground">Não encontramos esta conexão. Ela pode ter sido desligada.</p>
      ) : done ? (
        <div className="space-y-3" aria-live="polite">
          <p className="flex items-center gap-2 font-medium text-foreground">
            <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
            <span>Contas ligadas.</span>
          </p>
          <p className="text-sm text-muted-foreground">O extrato de {connection.institutionName ?? "o banco"} passa a chegar sozinho nas contas escolhidas.</p>
          {canSync ? (
            <Button type="button" variant="outline" disabled={sync.isPending} onClick={() => void refreshNow()}>
              {sync.isPending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Atualizar extrato agora
            </Button>
          ) : null}
          {notice ? <p role="status" className="text-sm text-foreground">{notice}</p> : null}
          {problem ? <p role="alert" className="text-sm text-danger">{problem}</p> : null}
        </div>
      ) : (
        <form
          id={formId}
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p className="text-sm text-foreground">Escolha a conta do DZ23 para cada conta do banco</p>
          {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}

          {connection.providerAccounts
            .filter((provider) => linkedIds.has(provider.providerAccountId))
            .map((provider) => (
              <p key={provider.providerAccountId} className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
                {providerLabel(provider)}
                <span className="block text-muted-foreground">Ligada a {nameOf(linkedIds.get(provider.providerAccountId)!)}</span>
              </p>
            ))}

          {pending.map((provider) => {
            const id = `${baseId}-${provider.providerAccountId}`;
            const usedElsewhere = usedBy(provider.providerAccountId);
            return (
              <Field key={provider.providerAccountId} label={providerLabel(provider)} id={id}>
                <NativeSelect
                  id={id}
                  value={choices[provider.providerAccountId] ?? ""}
                  onChange={(event) => setChoices((current) => ({ ...current, [provider.providerAccountId]: event.target.value }))}
                >
                  <option value="">Escolha uma conta</option>
                  {canCreateAccounts ? <option value={NEW}>Criar conta nova no DZ23</option> : null}
                  {accounts.map((account) => {
                    const taken = takenElsewhere.has(account.id);
                    const chosenInOtherRow = usedElsewhere.has(account.id);
                    return (
                      <option key={account.id} value={account.id} disabled={taken || chosenInOtherRow}>
                        {taken ? `${account.name} (já recebe extrato de outro banco)` : chosenInOtherRow ? `${account.name} (já escolhida para outra conta do banco)` : account.name}
                      </option>
                    );
                  })}
                  <option value={SKIP}>Não ligar esta conta</option>
                </NativeSelect>
              </Field>
            );
          })}

          {pending.length === 0 ? <p className="text-sm text-muted-foreground">Todas as contas deste banco já estão ligadas.</p> : null}
        </form>
      )}
    </SidePanel>
  );
}
