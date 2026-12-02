import { useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useAccess } from "@/features/access/useAccess";
import { IMPORT_TARGETS, type ImportTarget } from "@/features/imports/api";
import { ImportWizard } from "@/features/imports/ImportWizard";
import { IMPORT_BATCH_PARAM, IMPORT_TARGET_PARAM } from "@/features/imports/paths";
import { usePageTitle } from "@/hooks/usePageTitle";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function targetParam(value: string | null): ImportTarget | undefined {
  return IMPORT_TARGETS.find((target) => target === value);
}

/**
 * F2-G7 — Configurações › Importar dados: assistente de planilha e migração de outro ERP (Conta
 * Azul, Bling, Omie, Tiny). `?destino=clientes|fornecedores|produtos|servicos` pré-escolhe o
 * destino (as listas mandam); `?lote=<id>` retoma uma importação (recarregar não perde a prévia).
 * Ver a página exige `data_imports.create`, como a rota e o servidor.
 */
export function ImportDataPage() {
  usePageTitle("Importar dados");
  const { can } = useAccess();
  const [searchParams, setSearchParams] = useSearchParams();
  const batchParam = searchParams.get(IMPORT_BATCH_PARAM);
  const initialBatchId = batchParam && UUID.test(batchParam) ? batchParam : undefined;

  if (!can("data_imports", "create")) {
    return (
      <ScreenState
        kind="forbidden"
        title="Sem permissão para importar dados"
        description="Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis (Importação de dados)."
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-2">
      <PageHeader
        title="Importar dados"
        description="Traga clientes, fornecedores, produtos e serviços de uma planilha ou de outro sistema (Conta Azul, Bling, Omie, Tiny). Você confere tudo antes de gravar e pode desfazer depois."
      />
      <ImportWizard
        initialTarget={targetParam(searchParams.get(IMPORT_TARGET_PARAM))}
        initialBatchId={initialBatchId}
        onBatchChange={(batchId) => {
          setSearchParams((current) => {
            const next = new URLSearchParams(current);
            if (batchId) next.set(IMPORT_BATCH_PARAM, batchId);
            else next.delete(IMPORT_BATCH_PARAM);
            return next;
          }, { replace: true });
        }}
      />
    </div>
  );
}

export default ImportDataPage;
