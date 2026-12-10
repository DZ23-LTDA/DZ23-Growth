import { AccessGate } from "@/features/access/AccessGate";
import { ChargesView } from "@/features/charges/ChargesView";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F3-I4 — Cobranças (Finanças). A tela fica em `src/features/charges`; aqui só a guarda de acesso
 * (`charges.view`) e o título da aba. Rota: `/dashboard/cobrancas` (junção no registro de módulos).
 */
export function ChargesPage() {
  usePageTitle("Cobranças");
  return (
    <AccessGate resource="charges" action="view">
      <ChargesView />
    </AccessGate>
  );
}

export default ChargesPage;
