import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/features/catalog/fields";

import { fiscalErrorInfo } from "../api";
import { modelLabel } from "../tabs";
import { useMarkSaleWithoutNote, useUndoSaleNoteMark } from "./hooks";
import { MARK_KIND_LABELS } from "./texts";

import type { SaleNoteHere, SaleNoteMarkKind, YearEndSale } from "./api";

const REASON_MIN = 5;
const REASON_MAX = 500;

export interface SaleNoteMarkDialogProps {
  /** Venda já marcada: o diálogo desfaz a marcação; senão, marca. */
  sale: Pick<YearEndSale, "saleId" | "number" | "inSales"> & { mark?: { id: string } };
  onClose: () => void;
}

/**
 * PEND-226 — a venda que não vai ter nota pelo DZ23. Marcar só tira a venda do aviso, com motivo; a tela diz isso e manda confirmar com
 * o contador. O servidor confere a chave, a permissão e se a venda já foi marcada por outra pessoa.
 */
export function SaleNoteMarkDialog({ sale, onClose }: SaleNoteMarkDialogProps) {
  const mark = useMarkSaleWithoutNote();
  const undo = useUndoSaleNoteMark();
  const undoing = sale.mark;
  const [kind, setKind] = useState<SaleNoteMarkKind | "">("");
  const [reason, setReason] = useState("");
  const [documentNumber, setDocumentNumber] = useState("");
  const [accessKey, setAccessKey] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [notesHere, setNotesHere] = useState<SaleNoteHere[]>([]);
  const busyRef = useRef(false);
  const pending = mark.isPending || undo.isPending;
  const missing = !undoing && kind === "" ? "Escolha por que a venda não vai ter nota pelo DZ23." : reason.trim().length < REASON_MIN ? `Escreva o motivo (pelo menos ${REASON_MIN} letras).` : null;

  const confirm = async () => {
    if (busyRef.current) return;
    if (missing) {
      setProblem(missing);
      return;
    }
    busyRef.current = true;
    setProblem(null);
    try {
      if (undoing) await undo.mutateAsync({ id: undoing.id, reason: reason.trim() });
      else if (kind !== "") {
        const note = kind === "outro_sistema" ? { ...(documentNumber.trim() ? { documentNumber: documentNumber.trim() } : {}), ...(accessKey.trim() ? { accessKey: accessKey.trim() } : {}) } : {};
        const found = await mark.mutateAsync({ source: sale.inSales === false ? "caixa" : "vendas", saleId: sale.saleId, kind, reason: reason.trim(), ...note });
        if (found.length > 0) {
          setNotesHere(found);
          return;
        }
      }
      onClose();
    } catch (error) {
      setProblem(fiscalErrorInfo(error).message);
    } finally {
      busyRef.current = false;
    }
  };

  if (notesHere.length > 0) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{`Venda ${sale.number} marcada, mas ela já tem nota no DZ23`}</DialogTitle>
            <DialogDescription>
              {`Nota no DZ23: ${notesHere.map((note) => `${modelLabel(note.type)} ${note.number ?? "ainda sem número"}`).join(", ")}. Confira se a outra nota é da mesma parte da venda. Se for, são duas notas da mesma venda: fale com o contador e cancele uma delas.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter><Button type="button" onClick={onClose}>Entendi</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{undoing ? `Desfazer a marcação da venda ${sale.number}` : `A venda ${sale.number} não vai ter nota pelo DZ23`}</DialogTitle>
          <DialogDescription>
            {undoing
              ? "A venda volta para o aviso enquanto estiver sem nota. A marcação fica guardada no histórico."
              : "A venda sai do aviso e fica na lista das marcadas, com o seu nome e o motivo. Isso não emite nem cancela nota e não muda imposto. Na dúvida, confirme com o contador antes."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {undoing ? null : (
            <Field label="Por que não vai ter nota">
              <NativeSelect value={kind} onChange={(event) => setKind(event.target.value as SaleNoteMarkKind | "")}>
                <option value="">Escolha…</option>
                {(Object.keys(MARK_KIND_LABELS) as SaleNoteMarkKind[]).map((item) => <option key={item} value={item}>{MARK_KIND_LABELS[item]}</option>)}
              </NativeSelect>
            </Field>
          )}
          {kind === "outro_sistema" ? (
            <>
              <Field label="Número da nota (opcional)"><Input value={documentNumber} maxLength={60} onChange={(event) => setDocumentNumber(event.target.value)} /></Field>
              <Field label="Chave de acesso (opcional)"><Input value={accessKey} maxLength={80} autoComplete="off" onChange={(event) => setAccessKey(event.target.value)} /></Field>
            </>
          ) : null}
          <Field label="Motivo"><Textarea value={reason} rows={3} maxLength={REASON_MAX} onChange={(event) => setReason(event.target.value)} /></Field>
          {problem ? <p role="alert" className="text-destructive">{problem}</p> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={pending} aria-busy={pending} onClick={() => void confirm()}>
            {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {undoing ? "Desfazer a marcação" : "Marcar a venda"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}