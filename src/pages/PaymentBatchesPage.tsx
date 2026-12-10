import { AccessGate } from "@/features/access/AccessGate";
import { BatchesView } from "@/features/payment-batches/BatchesView";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F3-I6 — Pagamentos em lote e DDA (Finanças). A tela fica em `src/features/payment-batches`; aqui só a guarda de
 * acesso (`payment_batches.view`) e o título da aba. Rota: `/dashboard/pagamentos` (junção no registro de módulos).
 */
export function PaymentBatchesPage() {
  usePageTitle("Pagamentos em lote");
  return (
    <AccessGate resource="payment_batches" action="view">
      <BatchesView />
    </AccessGate>
  );
}

export default PaymentBatchesPage;
