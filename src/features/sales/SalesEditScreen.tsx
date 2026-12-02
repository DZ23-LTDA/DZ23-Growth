import { useCallback } from "react";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { ApiError } from "@/lib/http/ApiError";

import { usePartyName, useSalesDocument } from "./hooks";
import { SalesDocumentForm, type SalesFormResult } from "./SalesDocumentForm";
import { documentActions, editingTitle } from "./sales-status";

export interface SalesEditScreenProps {
  documentId: string;
  /** Depois de salvar: volta para o detalhe do documento. */
  onSaved: (id: string) => void;
  onCancel: () => void;
}

/**
 * F2-G5 — editar orçamento ou pedido aberto com o MESMO formulário da G3 (`?editar=<id>` na página
 * Vendas). Documento travado (venda confirmada, orçamento convertido) não abre o formulário: a tela
 * explica e volta para o detalhe.
 */
export function SalesEditScreen({ documentId, onSaved, onCancel }: SalesEditScreenProps) {
  const { can } = useAccess();
  const query = useSalesDocument(documentId);
  const doc = query.data;
  const partyName = usePartyName(doc?.partyId);
  const onDone = useCallback((result: SalesFormResult) => onSaved(result.id), [onSaved]);

  if (query.isPending || (doc && partyName.isPending)) return <p role="status" className="p-4 text-sm text-muted-foreground">Carregando o documento…</p>;
  if (query.isError || !doc) {
    return (
      <div className="mx-auto w-full max-w-5xl space-y-3">
        <PageHeader title="Editar documento" />
        <p className="text-sm">{ApiError.from(query.error).httpStatus === 404 ? "Documento não encontrado." : "Não foi possível abrir o documento agora."}</p>
        <Button type="button" variant="outline" onClick={onCancel}>Voltar para Vendas</Button>
      </div>
    );
  }

  const editable = documentActions(doc).edit && can("sales", "edit");
  return (
    <div className="mx-auto w-full max-w-5xl">
      <PageHeader title={editingTitle(doc)} description="As mudanças valem para este documento; o número não muda." />
      {editable ? (
        <SalesDocumentForm
          initialKind={doc.kind === "orcamento" ? "orcamento" : "venda"}
          editing={{ document: doc, partyName: partyName.data ?? "Cliente" }}
          onDone={onDone}
          onCancel={onCancel}
        />
      ) : (
        <div className="space-y-3 rounded-md border border-border bg-muted/40 p-4 text-sm">
          <p>Este documento não pode mais ser editado: só orçamento em aberto e pedido aberto mudam. Para mudar valores de uma venda, cancele e faça outra.</p>
          <Button type="button" variant="outline" onClick={onCancel}>Voltar para o documento</Button>
        </div>
      )}
    </div>
  );
}
