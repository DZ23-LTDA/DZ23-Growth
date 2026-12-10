import { AccessGate } from "@/features/access/AccessGate";
import { BankAccountsView } from "@/features/banking/BankAccountsView";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F3-I2 — Contas bancárias (Finanças). A tela fica em `src/features/banking`; aqui só a guarda de
 * acesso (`bank_accounts.view`) e o título da aba. Rota: `/dashboard/bancos` (junção no registro de módulos).
 */
export function BankAccountsPage() {
  usePageTitle("Contas bancárias");
  return (
    <AccessGate resource="bank_accounts" action="view">
      <BankAccountsView />
    </AccessGate>
  );
}

export default BankAccountsPage;
