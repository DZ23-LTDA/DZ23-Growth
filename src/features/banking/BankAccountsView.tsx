import { ArrowLeftRight, Info, Plus, Undo2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { MetricValue } from "@/components/ds/MetricValue";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { isForbidden, useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import type { BankAccount } from "./api";
import { AccountMovements } from "./AccountMovements";
import { BankAccountForm } from "./BankAccountForm";
import { BankAccountsList, type BalancesState } from "./BankAccountsList";
import { ConnectBankButton } from "./ConnectBankButton";
import { ConnectionLinkPanel } from "./ConnectionLinkPanel";
import { DeactivateAccountDialog } from "./DeactivateAccountDialog";
import { useBalances, useBankAccounts, useBankConnections, useUpdateBankAccount } from "./hooks";
import { bankingErrorInfo } from "./api";
import { TransferDialog } from "./TransferDialog";
import { TransfersPanel } from "./TransfersPanel";

/** Parâmetros do endereço: `?novo=1` (atalho N T) abre a transferência; `?conexao=<id>` abre o passo de ligar as contas. */
const NEW_PARAM = "novo";
const CONNECTION_PARAM = "conexao";
const TOTAL_SOURCE = "Soma dos saldos de hoje das contas que o seu perfil vê";

/**
 * F3-I2 — tela de contas bancárias: total da empresa, um cartão por conta (saldo de hoje, banco, último
 * lançamento e situação da conexão do banco), nova conta, transferência (N T), conectar banco e o passo
 * de ligar as contas na volta do Open Finance. Quem decide o acesso é o servidor; a tela só esconde o que
 * o perfil já não pode.
 */
export function BankAccountsView() {
  const { can, status: accessStatus } = useAccess();
  const [params, setParams] = useSearchParams();
  const accounts = useBankAccounts();
  const balances = useBalances();
  const connections = useBankConnections();
  const update = useUpdateBankAccount();

  const perms = {
    create: can("bank_accounts", "create"),
    edit: can("bank_accounts", "edit"),
    delete: can("bank_accounts", "delete"),
    sync: can("reconciliation", "create"),
    approve: can("bank_accounts", "approve"),
  };

  const [formAccount, setFormAccount] = useState<BankAccount | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [transfer, setTransfer] = useState<{ open: boolean; from?: string }>({ open: false });
  const [movements, setMovements] = useState<BankAccount | null>(null);
  const [undoOpen, setUndoOpen] = useState(false);
  const [deactivating, setDeactivating] = useState<BankAccount | null>(null);
  const [reactivateProblem, setReactivateProblem] = useState<string | null>(null);

  // "Hoje" é o dia da empresa: o servidor devolve a data dos saldos no fuso dela.
  // FUSO-TELAS: sem o dia que o servidor devolveu com os saldos, vale o dia da EMPRESA (e "" enquanto o fuso não chega).
  const businessDay = useBusinessDay();
  const today = balances.data?.accounts[0]?.asOf ?? businessDay.today;

  const all = useMemo(() => accounts.data ?? [], [accounts.data]);
  const active = useMemo(() => all.filter((account) => account.active), [all]);
  const inactive = useMemo(() => all.filter((account) => !account.active), [all]);

  // Atalho N T e links: o parâmetro abre o que pediu e sai do endereço.
  const novo = params.get(NEW_PARAM);
  useEffect(() => {
    if (novo === null) return;
    // Espera o acesso e (para a transferência) a lista de contas: o parâmetro só sai depois de tratado.
    if (accessStatus !== "ready") return;
    if (novo !== "conta" && !accounts.isSuccess && !accounts.isError) return;
    const next = new URLSearchParams(params);
    next.delete(NEW_PARAM);
    setParams(next, { replace: true });
    if (!perms.create) return;
    if (novo === "conta") {
      setFormAccount(null);
      setFormOpen(true);
    } else if (active.length > 0) {
      setTransfer({ open: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reage ao parâmetro e ao fim do carregamento
  }, [novo, accessStatus, accounts.isSuccess, accounts.isError]);

  const linkId = params.get(CONNECTION_PARAM);
  const linkConnection = linkId && connections.data ? connections.data.find((item) => item.id === linkId) ?? null : null;
  const linkOpen = Boolean(linkId) && perms.edit && connections.isSuccess;
  const closeLink = () => {
    const next = new URLSearchParams(params);
    next.delete(CONNECTION_PARAM);
    setParams(next, { replace: true });
  };
  const openLink = (id: string) => {
    const next = new URLSearchParams(params);
    next.set(CONNECTION_PARAM, id);
    setParams(next, { replace: true });
  };

  const listKind = useScreenState(accounts, { isEmpty: (data) => (data as BankAccount[]).length === 0 });
  const balancesState: BalancesState = balances.isPending ? "loading" : balances.isError ? (isForbidden(balances.error) ? "forbidden" : "error") : "ready";

  const waitingConnections = (connections.data ?? []).filter((item) => (item.status === "ativa" || item.status === "erro") && item.accounts.length === 0);

  const openNewAccount = () => {
    setFormAccount(null);
    setFormOpen(true);
  };
  const openEdit = (account: BankAccount) => {
    setFormAccount(account);
    setFormOpen(true);
  };
  const reactivate = async (account: BankAccount) => {
    setReactivateProblem(null);
    try {
      await update.mutateAsync({ id: account.id, patch: { active: true } });
      toast.success(`Conta reativada: ${account.name}.`);
    } catch (error) {
      setReactivateProblem(bankingErrorInfo(error).message);
    }
  };

  const actions = (
    <>
      {perms.create ? (
        <Button type="button" onClick={openNewAccount}>
          <Plus aria-hidden="true" />
          Nova conta
        </Button>
      ) : null}
      {perms.create && active.length > 0 ? (
        <Button type="button" variant="outline" onClick={() => setTransfer({ open: true })}>
          <ArrowLeftRight aria-hidden="true" />
          Transferir entre contas
        </Button>
      ) : null}
      {perms.approve && all.length > 0 ? (
        <Button type="button" variant="outline" onClick={() => setUndoOpen(true)}>
          <Undo2 aria-hidden="true" />
          Desfazer transferência
        </Button>
      ) : null}
      {perms.create ? <ConnectBankButton variant="outline" canDisconnect={perms.delete} /> : null}
    </>
  );

  const waitingNotices = waitingConnections.map((connection) => (
    <p key={connection.id} className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
      <span>{connection.institutionName ?? "Banco"}: falta escolher as contas do DZ23 para começar a receber o extrato.</span>
      {perms.edit ? <Button type="button" size="sm" onClick={() => openLink(connection.id)}>Escolher contas</Button> : null}
    </p>
  ));

  let content;
  if (listKind === "loading") {
    content = <ScreenState kind="loading" title="Carregando as contas…" />;
  } else if (listKind === "forbidden") {
    content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê as contas bancárias. Peça acesso a quem administra a empresa." />;
  } else if (listKind === "error" || listKind === "offline") {
    content = <ScreenState kind={listKind} headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void accounts.refetch() }} />;
  } else if (listKind === "empty") {
    content = (
      <div className="space-y-4">
        {waitingNotices}
        <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhuma conta cadastrada"
        description="Cadastre a conta do banco ou o caixa da empresa para ver o saldo e registrar pagamentos e recebimentos."
        action={perms.create ? { label: "Cadastrar a primeira conta", onClick: openNewAccount } : undefined}
        />
      </div>
    );
  } else {
    content = (
      <div className="space-y-4">
        {listKind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void accounts.refetch() }} /> : null}

        {balancesState !== "forbidden" ? (
          <section aria-labelledby="bancos-total" className="space-y-1 rounded-lg border border-border bg-muted/30 p-4">
            <h2 id="bancos-total" className="text-sm font-medium text-muted-foreground">Total da empresa</h2>
            {balancesState === "loading" ? (
              <p role="status" className="text-sm text-muted-foreground">Carregando o saldo…</p>
            ) : balancesState === "error" || !balances.data ? (
              <MetricValue status="indisponivel" format="brl" source={TOTAL_SOURCE} action={{ label: "Tentar de novo", onClick: () => void balances.refetch() }} />
            ) : (
              <MetricValue status="ok" value={balances.data.totalCents / 100} format="brl" source={TOTAL_SOURCE} />
            )}
            {balances.data?.partial ? (
              <p className="flex items-start gap-2 text-sm text-foreground">
                <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span>Você vê só parte das contas</span>
              </p>
            ) : null}
          </section>
        ) : null}

        {connections.isError ? (
          <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
            Não foi possível ver as conexões com o banco.
            <Button type="button" variant="outline" size="sm" onClick={() => void connections.refetch()}>Tentar de novo</Button>
          </p>
        ) : null}

        {waitingNotices}

        {linkId && !perms.edit ? (
          <p role="status" className="text-sm text-muted-foreground">Você não tem permissão para ligar as contas do banco. Peça a quem administra a empresa.</p>
        ) : null}

        {active.length > 0 ? (
          <BankAccountsList
            accounts={active}
            balances={balances.data?.accounts ?? []}
            balancesState={balancesState}
            onRetryBalances={() => void balances.refetch()}
            connections={connections.data ?? []}
            can={perms}
            onEdit={openEdit}
            onMovements={setMovements}
            onTransfer={(account) => setTransfer({ open: true, from: account.id })}
            onDeactivate={setDeactivating}
          />
        ) : (
          <p className="text-sm text-muted-foreground">Nenhuma conta ativa. Cadastre uma conta nova ou reative uma das desativadas.</p>
        )}

        {inactive.length > 0 ? (
          <details className="rounded-lg border border-border p-3">
            <summary className="cursor-pointer text-sm font-medium text-foreground">{`Contas desativadas (${inactive.length})`}</summary>
            <ul className="mt-3 space-y-2">
              {inactive.map((account) => (
                <li key={account.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="min-w-0 break-words text-foreground">{account.name}</span>
                  {perms.edit ? (
                    <Button type="button" variant="outline" size="sm" disabled={update.isPending} aria-label={`Reativar ${account.name}`} onClick={() => void reactivate(account)}>
                      Reativar
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {reactivateProblem ? <p role="alert" className="mt-2 text-sm text-danger">{reactivateProblem}</p> : null}
          </details>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Contas bancárias"
        description="Saldo de cada conta, transferências e a conexão com o seu banco."
        actions={actions}
      />
      {balances.data?.accounts[0]?.asOf ? null : <BusinessDayNotice day={businessDay} />}
      {content}

      <BankAccountForm open={formOpen} onOpenChange={setFormOpen} account={formAccount} today={today} day={today ? undefined : businessDay} />
      <TransferDialog
        open={transfer.open}
        onOpenChange={(open) => setTransfer((current) => ({ ...current, open }))}
        accounts={active}
        balances={balances.data?.accounts ?? []}
        today={today}
        day={today ? undefined : businessDay}
        {...(transfer.from ? { fromAccountId: transfer.from } : {})}
      />
      {perms.approve ? <TransfersPanel open={undoOpen} onOpenChange={setUndoOpen} accounts={all} /> : null}
      <AccountMovements open={movements !== null} onOpenChange={(open) => { if (!open) setMovements(null); }} account={movements} />
      <DeactivateAccountDialog
        account={deactivating}
        onOpenChange={(open) => { if (!open) setDeactivating(null); }}
        canTransfer={perms.create}
        onTransferBalance={(account) => setTransfer({ open: true, from: account.id })}
        onDone={(account) => toast.success(`Conta desativada: ${account.name}.`)}
      />
      <ConnectionLinkPanel
        open={linkOpen}
        onOpenChange={(open) => { if (!open) closeLink(); }}
        connection={linkConnection}
        accounts={active}
        allConnections={connections.data ?? []}
        canCreateAccounts={perms.create}
        canSync={perms.sync}
      />
    </div>
  );
}
