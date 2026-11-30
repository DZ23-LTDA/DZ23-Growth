import { useState, useEffect } from "react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { runtime } from "@/config/runtime";
import { useOperators } from "@/services/hooks/usePosAdvanced";
import { posAdvancedService } from "@/services/posAdvanced.service";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  requireRole?: "operador" | "supervisor" | "gerente";
  onConfirm: (operator: string) => void;
}

export function PermissionConfirmDialog({
  open, onOpenChange, title, description, requireRole = "supervisor", onConfirm,
}: Props) {
  const operators = useOperators();
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const backendRequired = runtime.USE_REST_API;

  useEffect(() => { if (open) { setPin(""); setError(""); } }, [open]);

  const submit = async () => {
    if (backendRequired) {
      const result = await posAdvancedService.verifyOperator(pin);
      const op = result.operator;
      if (!result.valid || !op) { setError("PIN inválido"); return; }
      const rankOrder = { operador: 1, supervisor: 2, gerente: 3 };
      if (rankOrder[op.role] < rankOrder[requireRole]) { setError(`Necessário ${requireRole}`); return; }
      onConfirm(op.name); onOpenChange(false); return;
    }
    const rankOrder = { operador: 1, supervisor: 2, gerente: 3 };
    const op = operators.find((o) => o.pin === pin);
    if (!op) { setError("PIN inválido"); return; }
    if (rankOrder[op.role] < rankOrder[requireRole]) {
      setError(`Necessário ${requireRole}`);
      return;
    }
    onConfirm(op.name);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="permissionconfirmdialog-campo-1">PIN do {requireRole}</Label>
          <Input id="permissionconfirmdialog-campo-1" type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} autoFocus />
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button onClick={() => void submit()}>Autorizar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
