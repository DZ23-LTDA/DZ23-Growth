import { useState } from "react";
import { toast } from "sonner";
import { MessageCircle } from "lucide-react";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { useWhatsAppChannelPreferenceStore } from "@/stores/whatsappChannelPreferenceStore";

/**
 * Mask "+55 (xx) xxxxx-xxxx" while typing.
 * Accepts only digits — returns the masked string.
 */
function maskBR(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 13); // 55 + 11 = 13
  let rest = digits;
  if (rest.startsWith("55")) rest = rest.slice(2);
  const ddd = rest.slice(0, 2);
  const part1 = rest.slice(2, 7);
  const part2 = rest.slice(7, 11);
  let out = "+55";
  if (ddd) out += ` (${ddd}`;
  if (ddd.length === 2) out += ")";
  if (part1) out += ` ${part1}`;
  if (part2) out += `-${part2}`;
  return out;
}

/** Valid BR mobile: +55 (DD) 9xxxx-xxxx → 13 digits total */
function isValidBR(masked: string): boolean {
  const digits = masked.replace(/\D/g, "");
  if (digits.length !== 13) return false;
  if (!digits.startsWith("55")) return false;
  const ddd = digits.slice(2, 4);
  if (parseInt(ddd, 10) < 11) return false;
  // Mobile must start with 9 after DDD
  if (digits[4] !== "9") return false;
  return true;
}

interface Props {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onCreated?: (conversationId: string) => void;
}

export function NewConversationDialog({ open, onOpenChange, onCreated }: Props) {
  const startConversation = useWhatsappStore((s) => s.startConversation);
  const storeError = useWhatsappStore((s) => s.error);
  const preferredProvider = useWhatsAppChannelPreferenceStore((s) => s.provider);
  const [phone, setPhone] = useState("+55");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const valid = isValidBR(phone);

  const submit = async () => {
    if (!valid) {
      toast.error("Número inválido", { description: "Use o formato +55 (DD) 9xxxx-xxxx." });
      return;
    }
    setSubmitting(true);
    const id = await startConversation(phone, name, preferredProvider ?? undefined);
    setSubmitting(false);
    if (!id) {
      toast.error(useWhatsappStore.getState().error ?? storeError ?? "Não foi possível iniciar a conversa.");
      return;
    }
    toast.success("Conversa iniciada", { description: phone });
    setPhone("+55");
    setName("");
    onOpenChange(false);
    onCreated?.(id);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageCircle className="h-4 w-4 text-primary" /> Nova conversa
          </DialogTitle>
          <DialogDescription>
            Inicie uma conversa com qualquer número — não precisa estar nos seus contatos.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="wa-phone" className="text-xs text-muted-foreground">
              Número (Brasil)
            </Label>
            <Input
              id="wa-phone"
              inputMode="tel"
              autoComplete="off"
              placeholder="+55 (11) 99999-9999"
              value={phone}
              onChange={(e) => setPhone(maskBR(e.target.value))}
              aria-invalid={phone.length > 4 && !valid}
            />
            <p className="text-[11px] text-muted-foreground">
              Formato esperado: <span className="font-mono">+55 (DD) 9xxxx-xxxx</span>
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-name" className="text-xs text-muted-foreground">
              Nome (opcional)
            </Label>
            <Input
              id="wa-name"
              placeholder="Ex.: João da Silva"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button onClick={submit} disabled={!valid || submitting}>
            {submitting ? "Iniciando..." : "Iniciar conversa"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
