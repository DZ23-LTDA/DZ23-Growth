import { useRef, useState, type ReactNode } from "react";
import { Copy, Download, Mail, MessageCircle, Printer } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { posErrorInfo, RECEIPT_PAPERS, type ReceiptPaper as Paper } from "@/features/pos/api";
import { useReceipt, useRegisterReceiptPrint, type ReceiptSource } from "@/features/pos/hooks";

import { printReceipt } from "./print-receipt";
import { RECEIPT_CSS } from "./receipt-css";
import { ReceiptPaper } from "./ReceiptPaper";
import { buildReceiptText, saleNumber } from "./receiptText";

const PAPER_LABEL: Record<Paper, string> = { "80mm": "Bobina 80 mm", "58mm": "Bobina 58 mm", a4: "Folha comum (A4)" };
const PAPER_KEY = "dz23-pdv:papel-do-comprovante";

function savedPaper(): Paper {
  try {
    const value = window.localStorage.getItem(PAPER_KEY);
    return RECEIPT_PAPERS.find((paper) => paper === value) ?? "80mm";
  } catch {
    return "80mm";
  }
}

export interface ReceiptDialogProps {
  source: ReceiptSource;
  onClose: () => void;
  /** F4-I3: ação de emitir a NFC-e (botão com prévia do servidor); só aparece com a venda concluída. */
  fiscalAction?: ReactNode;
}

/**
 * Comprovante da venda (FIX-F6-FINAL, R-F6-45): ver, imprimir em bobina de 80 ou 58 mm ou em folha comum, copiar e mandar. Não é documento
 * fiscal. Antes de imprimir, a via é registrada: o servidor grava a trilha e diz se é a segunda via; sem registro, não imprime.
 */
export function ReceiptDialog({ source, onClose, fiscalAction }: ReceiptDialogProps) {
  const query = useReceipt(source);
  const register = useRegisterReceiptPrint(source);
  const [paper, setPaper] = useState<Paper>(savedPaper);
  const [copy, setCopy] = useState(0);
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A mesma impressão, enquanto não der certo: tentar de novo não vira segunda via. */
  const printId = useRef<string | null>(null);
  const receipt = query.data ?? null;
  const prints = receipt?.prints ?? 0;
  const shownCopy = Math.max(copy, prints >= 2 ? prints : 0);

  const choosePaper = (value: Paper) => {
    setPaper(value);
    try { window.localStorage.setItem(PAPER_KEY, value); } catch { /* sem armazenamento: a escolha vale só agora */ }
  };

  const print = async () => {
    if (printing || !receipt) return;
    setPrinting(true);
    setError(null);
    printId.current ??= globalThis.crypto.randomUUID();
    try {
      const result = await register(printId.current, paper);
      printId.current = null;
      setCopy(result.copy);
      await printReceipt({ receipt: result.receipt ?? receipt, copy: result.copy, paper });
    } catch (failure) {
      setError(posErrorInfo(failure).message);
    } finally {
      setPrinting(false);
    }
  };

  const text = () => (receipt ? buildReceiptText(receipt, prints) : "");
  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(text());
      toast.success("Comprovante copiado");
    } catch {
      toast.error("Este navegador não deixou copiar. Baixe o TXT.");
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text()], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `comprovante-${saleNumber(receipt!.saleId)}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[92dvh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Comprovante da venda</DialogTitle>
          <DialogDescription>Para o cliente conferir a compra. Não é documento fiscal e não substitui a nota.</DialogDescription>
        </DialogHeader>
        {query.isLoading ? <p role="status" className="text-sm">Carregando o comprovante…</p> : null}
        {query.isError ? (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{posErrorInfo(query.error).message}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
          </div>
        ) : null}
        {query.isSuccess && !receipt ? <p role="alert" className="text-sm">Esta venda não está mais guardada neste aparelho: abra o comprovante pela aba Vendas.</p> : null}
        {receipt ? (
          <>
            <fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
              <legend className="mb-1 font-medium">Papel</legend>
              {RECEIPT_PAPERS.map((value) => (
                <label key={value} className="flex min-h-11 items-center gap-2 sm:min-h-0">
                  <input type="radio" name="papel-do-comprovante" value={value} checked={paper === value} onChange={() => choosePaper(value)} />
                  {PAPER_LABEL[value]}
                </label>
              ))}
            </fieldset>
            <style>{RECEIPT_CSS}</style>
            <div className="max-h-[50dvh] overflow-auto rounded border bg-white p-3" tabIndex={0} role="region" aria-label="Como o comprovante vai sair">
              <ReceiptPaper receipt={receipt} copy={shownCopy} paper={paper} />
            </div>
            {receipt.clientHidden ? <p className="text-xs text-muted-foreground">Seu perfil não vê clientes: o nome não sai no comprovante.</p> : null}
            {prints > 0 ? <p className="text-xs text-muted-foreground">{`Já impresso ${prints === 1 ? "1 vez" : `${prints} vezes`}. A próxima impressão sai como segunda via e fica registrada.`}</p> : null}
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <DialogFooter className="flex-wrap gap-2 sm:justify-start sm:space-x-0">
              <Button type="button" className="h-11" disabled={printing} aria-busy={printing} onClick={() => void print()}>
                <Printer className="mr-1 h-4 w-4" aria-hidden="true" /> {prints > 0 ? "Imprimir segunda via" : "Imprimir"}
              </Button>
              <Button type="button" className="h-11" variant="outline" onClick={() => void copyText()}><Copy className="mr-1 h-4 w-4" aria-hidden="true" /> Copiar</Button>
              <Button type="button" className="h-11" variant="outline" onClick={download}><Download className="mr-1 h-4 w-4" aria-hidden="true" /> Baixar TXT</Button>
              <Button type="button" className="h-11" variant="outline" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(text())}`, "_blank", "noopener,noreferrer")}>
                <MessageCircle className="mr-1 h-4 w-4" aria-hidden="true" /> WhatsApp
              </Button>
              <Button type="button" className="h-11" variant="outline" onClick={() => { window.location.href = `mailto:?subject=${encodeURIComponent(`Comprovante da venda ${saleNumber(receipt.saleId)}`)}&body=${encodeURIComponent(text())}`; }}>
                <Mail className="mr-1 h-4 w-4" aria-hidden="true" /> E-mail
              </Button>
              {fiscalAction && receipt.status === "concluida" ? <div className="w-full">{fiscalAction}</div> : null}
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
