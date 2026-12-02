import { FileUp } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import type { ImportTarget } from "./api";
import { TARGET_INFO } from "./fields";
import { importDataHref } from "./paths";

export interface ImportEntryLinkProps {
  target: ImportTarget;
  label: string;
  variant?: "default" | "outline";
}

/**
 * F2-G7 — entrada do assistente de importação nas listas (Clientes, Fornecedores, Catálogo): no
 * estado vazio ("Importar planilha", prop `emptyActions`) e no cabeçalho ("Importar"). Só aparece
 * para quem pode importar (`data_imports.create`) E cadastrar no destino — o mesmo que o servidor exige.
 */
export function ImportEntryLink({ target, label, variant = "outline" }: ImportEntryLinkProps) {
  const { can } = useAccess();
  if (!can("data_imports", "create") || !can(TARGET_INFO[target].resource, "create")) return null;
  return (
    <Button asChild variant={variant}>
      <Link to={importDataHref(target)}>
        <FileUp className="mr-1.5 size-4" aria-hidden="true" />
        {label}
      </Link>
    </Button>
  );
}
