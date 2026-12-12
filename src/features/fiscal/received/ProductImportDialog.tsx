import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/features/catalog/fields";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { brl } from "../format";

import { receivedErrorInfo, type ReceivedErrorInfo, type ReceivedNote } from "./api";
import { useConfirmProductImport, useProductImportPreview } from "./hooks";
import { cnpjText } from "./labels";
import type { ProductImportAction, ProductImportChoice, ProductImportOutcome, ProductImportPreview } from "./product-import";

const PRODUCTS_PATH = "/dashboard/produtos";

export interface ProductImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  note: ReceivedNote;
}

/**
 * F4-I4 — importar os produtos da nota recebida para o catálogo. A prévia vem do servidor (itens do XML guardado, com o produto
 * que ele sugere vincular ou "criar novo"); a pessoa pode trocar "vincular" por "criar novo" e confirma. Vincular a um produto que
 * já existe não muda custo nem estoque; produto novo nasce com preço de venda igual ao custo da nota. Nada é calculado aqui: o
 * custo mostrado é o que o servidor leu do XML e a tela devolve o `previewHash` e as escolhas.
 */
export function ProductImportDialog({ open, onOpenChange, note }: ProductImportDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Importar produtos da nota</DialogTitle>
          <DialogDescription>Confira como cada item da nota vira produto no catálogo. Nada é gravado até você confirmar.</DialogDescription>
        </DialogHeader>
        <ImportBody note={note} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function ImportBody({ note, onClose }: { note: ReceivedNote; onClose: () => void }) {
  const [nonce, setNonce] = useState(0);
  const preview = useProductImportPreview(note.id, nonce);

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Lendo os itens do XML da nota no servidor…</p>;
  if (preview.isError) {
    const info = receivedErrorInfo(preview.error);
    return (
      <>
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{info.message}</div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button>
        </DialogFooter>
      </>
    );
  }
  if (preview.data.productImportId) {
    return (
      <>
        <div role="status" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>Os produtos desta nota já foram importados. Não há o que importar de novo.</p>
          <Link to={PRODUCTS_PATH} className="font-medium text-primary underline underline-offset-4">Ver os produtos</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }
  return <ImportForm key={`${nonce}-${preview.data.previewHash}`} note={note} preview={preview.data} onClose={onClose} onRefresh={() => setNonce((current) => current + 1)} />;
}

interface FormProps {
  note: ReceivedNote;
  preview: ProductImportPreview;
  onClose: () => void;
  onRefresh: () => void;
}

const MATCHED_BY: Record<"gtin" | "codigo_fornecedor", string> = {
  gtin: "pelo código de barras",
  codigo_fornecedor: "pelo código do fornecedor",
};

function ImportForm({ note, preview, onClose, onRefresh }: FormProps) {
  const confirm = useConfirmProductImport(note.id);
  const [keeper] = useState(() => createIdempotencyKeeper("importar-produtos-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [actions, setActions] = useState<Record<number, ProductImportAction>>(() => Object.fromEntries(preview.items.map((item) => [item.itemNumber, item.suggestion.action])));
  const [problem, setProblem] = useState<ReceivedErrorInfo | null>(null);
  const [outcome, setOutcome] = useState<ProductImportOutcome | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const changed = preview.items.some((item) => (actions[item.itemNumber] ?? item.suggestion.action) !== item.suggestion.action);
  const choices = (): ProductImportChoice[] => preview.items.map((item) => {
    const action = actions[item.itemNumber] ?? item.suggestion.action;
    return item.suggestion.action === "vincular" && action === "vincular"
      ? { itemNumber: item.itemNumber, action, productId: item.suggestion.productId }
      : { itemNumber: item.itemNumber, action };
  });

  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    const items = changed ? choices() : undefined;
    try {
      setOutcome(await confirm.mutateAsync({ previewHash: preview.previewHash, ...(items ? { items } : {}), idempotencyKey: keeper.keyFor(JSON.stringify({ hash: preview.previewHash, items })) }));
    } catch (error) {
      setProblem(receivedErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (outcome) {
    return (
      <>
        <div role="status" className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
          <p>{`Produtos importados: ${outcome.created === 1 ? "1 criado" : `${outcome.created} criados`} e ${outcome.linked === 1 ? "1 vinculado" : `${outcome.linked} vinculados`}.`}</p>
          <ul aria-label="Produtos da nota" className="space-y-1">
            {outcome.items.map((item) => (
              <li key={item.itemNumber}>{`Item ${item.itemNumber}: ${item.productName} (${item.productSku}) — ${item.action === "criar" ? "criado" : "vinculado"}`}</li>
            ))}
          </ul>
          <Link to={PRODUCTS_PATH} className="font-medium text-primary underline underline-offset-4">Ver os produtos</Link>
        </div>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  return (
    <>
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">{`Nota de ${note.issuerName ?? cnpjText(note.issuerCnpj)}: ${preview.items.length === 1 ? "1 item" : `${preview.items.length} itens`}.`}</p>
        <div role="note" className="space-y-1 rounded-md border border-border bg-muted/40 p-3">
          <p>Vincular a um produto que já existe não muda o custo nem o estoque dele.</p>
          <p>Produto novo nasce com preço de venda igual ao custo da nota. Ajuste o preço depois, no cadastro do produto.</p>
          <p>Nenhum estoque é lançado por aqui.</p>
        </div>
        {preview.items.length === 0 ? (
          <p className="text-muted-foreground">O XML guardado da nota não traz itens para importar.</p>
        ) : (
          <ul aria-label="Itens da nota" className="space-y-3">
            {preview.items.map((item) => {
              const suggestion = item.suggestion;
              return (
                <li key={item.itemNumber} className="space-y-2 rounded-md border border-border p-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium">{`${item.itemNumber}. ${item.name}`}</p>
                    <p className="break-words text-xs text-muted-foreground">
                      {`Código do fornecedor ${item.supplierCode}${item.gtin ? ` · código de barras ${item.gtin}` : ""}${item.ncm ? ` · NCM ${item.ncm}` : ""}`}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">{`${item.quantity}${item.unit ? ` ${item.unit}` : ""} · custo da nota ${brl(item.unitPriceCents)} cada`}</p>
                  </div>
                  {suggestion.action === "vincular" ? (
                    <>
                      <Field label={`O que fazer com o item ${item.itemNumber}`}>
                        <NativeSelect
                          value={actions[item.itemNumber] ?? suggestion.action}
                          onChange={(event) => { setActions((current) => ({ ...current, [item.itemNumber]: event.target.value as ProductImportAction })); setProblem(null); }}
                        >
                          <option value="vincular">{`Vincular a ${suggestion.productName} (${suggestion.productSku})`}</option>
                          <option value="criar">Criar produto novo</option>
                        </NativeSelect>
                      </Field>
                      <p className="text-xs text-muted-foreground">{`Produto encontrado ${MATCHED_BY[suggestion.matchedBy]}.`}</p>
                    </>
                  ) : (
                    <p className="font-medium">Produto novo: será criado no catálogo.</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.uncertain ? <p className="text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.previewStale ? <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Ver a prévia de novo</Button> : null}
          </div>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={preview.items.length === 0 || problem?.previewStale === true || confirm.isPending} aria-busy={confirm.isPending} onClick={() => void submit()}>
          {confirm.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Importar produtos
        </Button>
      </DialogFooter>
    </>
  );
}
