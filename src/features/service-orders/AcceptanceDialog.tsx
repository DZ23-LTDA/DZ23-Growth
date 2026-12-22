import { Loader2 } from "lucide-react";
import { useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serviceOrderErrorInfo, type ServiceOrder, type ServiceOrderErrorInfo } from "./api";
import { brl, qtyText } from "./format";
import { useAcceptServiceOrder, useAcceptancePreview } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { SignaturePad } from "./SignaturePad";

export interface AcceptanceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order: Pick<ServiceOrder, "id" | "number">;
}

type Mode = "traco" | "nome";

/**
 * F5-E5 — aceite do cliente. O resumo mostrado é o do servidor (`acceptance-preview`) e o aceite devolve o SHA-256 DELE: se a OS
 * mudar depois de mostrada, o servidor recusa (409) e a tela pede para mostrar o resumo de novo. O traço vai no `<canvas>`; quem
 * não pode desenhar escolhe "Digitar nome como aceite" (teclado), e o servidor marca o tipo do aceite. A chave de repetição nasce
 * com o conteúdo do pedido: clique duplo e rede que caiu não duplicam o aceite.
 */
export function AcceptanceDialog({ open, onOpenChange, order }: AcceptanceDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Aceite do cliente</DialogTitle>
          <DialogDescription>{`Mostre o resumo da ${order.number} ao cliente. Nada é gravado até você confirmar.`}</DialogDescription>
        </DialogHeader>
        <AcceptanceBody order={order} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function AcceptanceBody({ order, onClose }: { order: AcceptanceDialogProps["order"]; onClose: () => void }) {
  const [nonce, setNonce] = useState(0);
  const preview = useAcceptancePreview(order.id, nonce);
  const accept = useAcceptServiceOrder(order.id);
  const [keeper] = useState(() => createIdempotencyKeeper("aceite-os"));
  const [mode, setMode] = useState<Mode>("traco");
  const [name, setName] = useState("");
  const [signerDocument, setSignerDocument] = useState("");
  const [png, setPng] = useState<string | null>(null);
  const [problem, setProblem] = useState<ServiceOrderErrorInfo | null>(null);
  /** Nome que foi ENVIADO (a mensagem de sucesso usa este, não o campo). */
  const [doneName, setDoneName] = useState<string | null>(null);

  const data = preview.data;
  const sending = accept.isPending;
  const ready = data !== undefined && name.trim() !== "" && (mode === "nome" || png !== null) && !sending;

  const confirm = async () => {
    if (!data || !ready) return;
    setProblem(null);
    const signature = mode === "traco" && png ? png : null;
    const signerName = name.trim();
    try {
      await accept.mutateAsync({
        signerName,
        ...(signerDocument.trim() ? { signerDocument: signerDocument.trim() } : {}),
        ...(signature ? { signaturePngBase64: signature } : {}),
        contentSha256: data.contentSha256,
        // G-17: a impressão leva o CONTEÚDO do traço (dois traços do mesmo tamanho são pedidos diferentes); o keeper guarda só a chave.
        idempotencyKey: keeper.keyFor(`${data.contentSha256}|${signerName}|${signerDocument.trim()}|${signature ?? "nome"}`),
      });
      setDoneName(signerName);
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível registrar o aceite. Tente de novo."));
    }
  };

  if (doneName !== null) {
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{`Aceite registrado em nome de ${doneName}. A OS foi concluída.`}</p>
        <DialogFooter><Button type="button" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  return (
    <>
      <div className="space-y-4 text-sm">
        {preview.isPending ? <p role="status" className="text-muted-foreground">Buscando o resumo no servidor…</p> : null}
        {preview.isError ? (
          <ErrorNote>
            <p>{serviceOrderErrorInfo(preview.error).message}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => setNonce((value) => value + 1)}>Tentar de novo</Button>
          </ErrorNote>
        ) : null}
        {data ? (
          <div role="group" aria-label="Resumo mostrado ao cliente" className="space-y-2 rounded-md border border-border p-3">
            <p className="font-semibold">{data.content.number}</p>
            <p className="break-words">{data.content.reportedIssue}</p>
            {data.content.equipment ? <p className="break-words text-muted-foreground">{`${data.content.equipment.description}${data.content.equipment.serial ? ` · série ${data.content.equipment.serial}` : ""}`}</p> : null}
            {data.content.diagnosis ? <p className="break-words text-muted-foreground">{`Diagnóstico: ${data.content.diagnosis}`}</p> : null}
            <ul aria-label="Itens do resumo" className="divide-y divide-border">
              {data.content.items.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-3 py-1.5">
                  <span className="min-w-0 break-words">{`${item.description} × ${qtyText(item.qtyMilli)}`}</span>
                  <span className="shrink-0 tabular-nums">{brl(item.totalCents)}</span>
                </li>
              ))}
            </ul>
            <p className="flex justify-between gap-3 font-semibold"><span>Total</span><span className="tabular-nums">{brl(data.content.totalCents)}</span></p>
            <p className="text-xs text-muted-foreground">{`Código do resumo: ${data.contentSha256.slice(0, 8)}`}</p>
          </div>
        ) : null}

        {/* G-17: durante o envio nada muda (o pedido que saiu é o que a tela mostra). */}
        <fieldset className="space-y-2" disabled={sending}>
          <legend className="font-medium">Como o cliente aceita</legend>
          <label className="flex min-h-9 items-center gap-2">
            <input type="radio" name="aceite-modo" className="size-5 accent-primary" checked={mode === "traco"} onChange={() => setMode("traco")} />
            Assinar na tela
          </label>
          <label className="flex min-h-9 items-center gap-2">
            <input type="radio" name="aceite-modo" className="size-5 accent-primary" checked={mode === "nome"} onChange={() => setMode("nome")} />
            Digitar nome como aceite
          </label>
        </fieldset>

        <Field label="Nome de quem aceita">
          <Input value={name} maxLength={200} autoComplete="off" disabled={sending} onChange={(event) => setName(event.target.value)} />
        </Field>
        {/* CNPJ alfanumérico (a partir de 2026): teclado de texto, não numérico. */}
        <Field label="CPF ou CNPJ (opcional)">
          <Input value={signerDocument} maxLength={20} inputMode="text" autoCapitalize="characters" autoComplete="off" disabled={sending} onChange={(event) => setSignerDocument(event.target.value)} />
        </Field>

        {mode === "traco" ? (
          <div className="space-y-1">
            <SignaturePad onChange={setPng} disabled={sending} />
            {png === null ? <p className="text-xs text-muted-foreground">Faça o traço para confirmar, ou escolha digitar o nome como aceite.</p> : null}
          </div>
        ) : (
          <p className="rounded-md border border-border bg-muted/40 p-3">O aceite fica registrado como nome digitado, sem desenho da assinatura.</p>
        )}

        {problem ? (
          <ErrorNote>
            <p>{problem.message}</p>
            {problem.uncertain ? <p className="font-normal text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={() => { setProblem(null); setNonce((value) => value + 1); }}>Ver o resumo de novo</Button> : null}
          </ErrorNote>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={!ready} aria-busy={sending} onClick={() => void confirm()}>
          {sending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Confirmar aceite
        </Button>
      </DialogFooter>
    </>
  );
}
