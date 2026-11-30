import { useNavigate } from "react-router";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Receipt, X } from "lucide-react";
import type { Sale } from "@/stores/posStore";

interface Props {
  sale: Sale | null;
  customerName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function FiscalIssueDialog({ sale, customerName, open, onOpenChange }: Props) {
  const navigate = useNavigate();

  if (!sale) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Emissão fiscal</DialogTitle>
          <DialogDescription>
            A emissão é concluída no módulo Fiscal, que valida cadastro, NCM, CFOP, tributação e conexão Focus NFe antes do envio.
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-md bg-muted/40 p-3 text-sm">
          <p><b>Venda:</b> {sale.id}</p>
          <p><b>Cliente:</b> {customerName}</p>
          <p><b>Total:</b> R$ {sale.total.toFixed(2)}</p>
        </div>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <X className="mr-2 h-4 w-4" /> Não emitir agora
          </Button>
          <Button onClick={() => { onOpenChange(false); void navigate("/fiscal"); }}>
            <Receipt className="mr-2 h-4 w-4" /> Abrir emissão fiscal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
