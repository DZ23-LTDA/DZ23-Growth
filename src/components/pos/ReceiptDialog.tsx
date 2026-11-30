import { useState } from "react";
import { toast } from "sonner";
import { Copy, Download, Mail, Printer, MessageCircle, Receipt } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { Sale } from "@/services/pos.service";
import { buildReceiptText } from "./receiptText";

interface Props {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  sale: Sale | null;
  customer: string;
  company: string;
  onIssueFiscal?: (sale: Sale) => void;
}

export function ReceiptDialog({ open, onOpenChange, sale, customer, company, onIssueFiscal }: Props) {
  const [copied, setCopied] = useState(false);
  if (!sale) return null;
  const text = buildReceiptText(sale, customer, company);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    toast.success("Comprovante copiado");
    setTimeout(() => setCopied(false), 1500);
  };
  const handleDownload = () => {
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `comprovante-${sale.id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success("Comprovante baixado");
  };
  const handlePrint = () => {
    const w = window.open("", "_blank");
    if (!w) return;
    const pre = w.document.createElement("pre");
    pre.style.fontFamily = "monospace";
    pre.textContent = text;
    w.document.body.replaceChildren(pre);
    w.print();
    w.close();
  };
  const handleWhatsApp = () => {
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
  };
  const handleEmail = () => {
    const subject = `Cupom não fiscal - venda ${sale.id}`;
    window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center justify-between gap-2">
            Cupom não fiscal #{sale.id}
            <span className="flex gap-2">
              <Badge variant="outline">NÃO FISCAL</Badge>
              {sale.status === "cancelada" && <Badge variant="destructive">CANCELADA</Badge>}
            </span>
          </DialogTitle>
        </DialogHeader>
        <p className="text-xs text-muted-foreground">
          Comprovante comercial da venda. Não substitui NFC-e, NF-e ou NFS-e.
        </p>
        <pre className="max-h-80 overflow-auto rounded border bg-muted/40 p-3 font-mono text-xs">
{text}
        </pre>
        <DialogFooter className="flex-wrap gap-2 sm:justify-start">
          <Button size="sm" variant="outline" onClick={handleCopy}>
            <Copy className="mr-1 h-3.5 w-3.5" /> {copied ? "Copiado" : "Copiar"}
          </Button>
          <Button size="sm" variant="outline" onClick={handlePrint}>
            <Printer className="mr-1 h-3.5 w-3.5" /> Reimprimir
          </Button>
          <Button size="sm" variant="outline" onClick={handleDownload}>
            <Download className="mr-1 h-3.5 w-3.5" /> TXT
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={handleWhatsApp}
          >
            <MessageCircle className="mr-1 h-3.5 w-3.5" /> WhatsApp
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={handleEmail}
          >
            <Mail className="mr-1 h-3.5 w-3.5" /> E-mail
          </Button>
          {onIssueFiscal && sale.status === "concluida" && (
            <Button size="sm" onClick={() => onIssueFiscal(sale)}>
              <Receipt className="mr-1 h-3.5 w-3.5" /> Emitir nota fiscal (opcional)
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
