import { ArrowLeftRight, History, Pencil, PowerOff } from "lucide-react";
import { useId } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { MetricValue } from "@/components/ds/MetricValue";
import { Button } from "@/components/ui/button";

import type { BalanceRow, BankAccount, BankConnection } from "./api";
import { ConnectionStatus } from "./ConnectionStatus";
import { ACCOUNT_KIND_LABELS, bankName, formatDateBR } from "./format";

export type BalancesState = "loading" | "ready" | "forbidden" | "error";

export interface BankAccountsCan {
  create: boolean;
  edit: boolean;
  delete: boolean;
  sync: boolean;
}

export interface BankAccountsListProps {
  accounts: readonly BankAccount[];
  balances: readonly BalanceRow[];
  balancesState: BalancesState;
  onRetryBalances: () => void;
  connections: readonly BankConnection[];
  can: BankAccountsCan;
  now?: Date;
  onEdit: (account: BankAccount) => void;
  onMovements: (account: BankAccount) => void;
  onTransfer: (account: BankAccount) => void;
  onDeactivate: (account: BankAccount) => void;
}

const SOURCE = "Saldo inicial da conta somado aos lançamentos de caixa até hoje";

/** Linha com o banco, a agência e o número ("Itaú Unibanco (341) · Ag. 1234 · Conta 56789-0"). */
function bankLine(account: BankAccount): string | null {
  const parts: string[] = [];
  if (account.bankCode) {
    const name = bankName(account.bankCode);
    parts.push(name ? `${name} (${account.bankCode})` : `Banco ${account.bankCode}`);
  }
  if (account.branch) parts.push(`Ag. ${account.branch}`);
  if (account.accountNumber) parts.push(`Conta ${account.accountNumber}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Conexão ativa do banco que alimenta esta conta (a mais recente que ainda vale). */
function connectionOf(account: BankAccount, connections: readonly BankConnection[]): BankConnection | null {
  const mine = connections.filter((connection) => connection.status !== "revogada" && connection.accounts.some((link) => link.bankAccountId === account.id));
  if (mine.length === 0) return null;
  return [...mine].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
}

interface CardProps {
  account: BankAccount;
  balance: BalanceRow | undefined;
  balancesState: BalancesState;
  onRetryBalances: () => void;
  connection: BankConnection | null;
  can: BankAccountsCan;
  now: Date | undefined;
  onEdit: (account: BankAccount) => void;
  onMovements: (account: BankAccount) => void;
  onTransfer: (account: BankAccount) => void;
  onDeactivate: (account: BankAccount) => void;
}

function AccountCard({ account, balance, balancesState, onRetryBalances, connection, can, now, onEdit, onMovements, onTransfer, onDeactivate }: CardProps) {
  const companyZone = useCompanyZone();
  const headingId = useId();
  const line = bankLine(account);
  return (
    <section aria-labelledby={headingId} className="flex h-full min-w-0 flex-col gap-3 rounded-lg border border-border bg-background p-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={headingId} className="min-w-0 break-words text-base font-semibold text-foreground">{account.name}</h3>
          {account.isDefault ? (
            <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">Conta principal</span>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">{ACCOUNT_KIND_LABELS[account.kind]}</p>
        {line ? <p className="break-words text-sm text-muted-foreground">{line}</p> : null}
      </div>

      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">Saldo hoje</p>
        {balancesState === "forbidden" ? (
          <p className="text-sm text-muted-foreground">O seu perfil não vê saldos</p>
        ) : balancesState === "loading" ? (
          <p role="status" className="text-sm text-muted-foreground">Carregando o saldo…</p>
        ) : balancesState === "error" || !balance ? (
          <MetricValue status="indisponivel" format="brl" source={SOURCE} action={{ label: "Tentar de novo", onClick: onRetryBalances }} />
        ) : (
          <>
            <MetricValue status="ok" value={balance.balanceCents / 100} format="brl" source={SOURCE} />
            {balance.balanceCents < 0 ? <p className="text-xs font-medium text-danger">Saldo negativo</p> : null}
            <p className="text-xs text-muted-foreground">
              {balance.lastEntryAt ? `Último lançamento em ${formatDateBR(balance.lastEntryAt, companyZone)}` : "Sem lançamentos ainda"}
            </p>
          </>
        )}
      </div>

      {connection ? (
        <ConnectionStatus connection={connection} canConnect={can.create} canSync={can.sync} canDisconnect={can.delete} {...(now ? { now } : {})} />
      ) : null}

      <div className="mt-auto flex flex-wrap gap-2 pt-1">
        <Button type="button" variant="outline" size="sm" aria-label={`Ver movimentos de ${account.name}`} onClick={() => onMovements(account)}>
          <History aria-hidden="true" />
          Movimentos
        </Button>
        {can.create ? (
          <Button type="button" variant="outline" size="sm" aria-label={`Transferir de ${account.name}`} onClick={() => onTransfer(account)}>
            <ArrowLeftRight aria-hidden="true" />
            Transferir
          </Button>
        ) : null}
        {can.edit ? (
          <Button type="button" variant="outline" size="sm" aria-label={`Editar ${account.name}`} onClick={() => onEdit(account)}>
            <Pencil aria-hidden="true" />
            Editar
          </Button>
        ) : null}
        {can.delete ? (
          <Button type="button" variant="ghost" size="sm" aria-label={`Desativar ${account.name}`} onClick={() => onDeactivate(account)}>
            <PowerOff aria-hidden="true" />
            Desativar
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * F3-I2 — cartões das contas ativas, um por conta: saldo de hoje, banco, último lançamento e a situação
 * da conexão do banco (sempre visível). Uma coluna em 390 px; duas em tela larga. Sem tabela: o cartão
 * mostra tudo o que a pessoa precisa sem rolar para o lado.
 */
export function BankAccountsList({
  accounts, balances, balancesState, onRetryBalances, connections, can, now, onEdit, onMovements, onTransfer, onDeactivate,
}: BankAccountsListProps) {
  const byId = new Map(balances.map((row) => [row.bankAccountId, row]));
  return (
    <ul aria-label="Contas bancárias" className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {accounts.map((account) => (
        <li key={account.id} className="min-w-0">
          <AccountCard
            account={account}
            balance={byId.get(account.id)}
            balancesState={balancesState}
            onRetryBalances={onRetryBalances}
            connection={connectionOf(account, connections)}
            can={can}
            now={now}
            onEdit={onEdit}
            onMovements={onMovements}
            onTransfer={onTransfer}
            onDeactivate={onDeactivate}
          />
        </li>
      ))}
    </ul>
  );
}
