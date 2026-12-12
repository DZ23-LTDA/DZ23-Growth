import { useParams } from "react-router";

import { ScreenState } from "@/components/ds/ScreenState";
import { FiscalDocumentDetail } from "@/features/fiscal/detail/FiscalDocumentDetail";
import { FISCAL_PATH } from "@/features/fiscal/paths";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F4-I2 — `/dashboard/fiscal/:id`: detalhe da nota fiscal (estado, valores, linha do tempo, XML/PDF e as ações que o estado e a
 * permissão deixam). A lista de notas, a venda e o PDV apontam para cá. O acesso à tela é o de "notas fiscais: ver" (o router).
 */
export function FiscalDocumentPage() {
  usePageTitle("Nota fiscal");
  const { id } = useParams();
  if (!id) {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h1"
        title="Nota fiscal não encontrada"
        description="O endereço não tem o identificador da nota."
        action={{ label: "Voltar para as notas fiscais", to: FISCAL_PATH }}
      />
    );
  }
  return <FiscalDocumentDetail id={id} />;
}
