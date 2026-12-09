import { CreditCard, Mail, MessageCircle } from "lucide-react";

import { buttonVariants } from "@/components/ui/button.variants";
import { cn } from "@/lib/utils";

import type { ChargeView } from "./api";
import { CopyField } from "./CopyField";
import { KIND_LABEL, mailHref, shareText, whatsappHref } from "./format";
import { PixQrCode } from "./PixQrCode";
import { safeCheckoutUrl } from "./safe-url";
import { toastNotify } from "./toast-notify";

export interface ChargeShareProps {
  charge: Pick<ChargeView, "kind" | "payer" | "description" | "amountCents" | "dueDate" | "publicUrl" | "pixCopiaECola" | "linhaDigitavel" | "checkoutUrl">;
}

/**
 * F3-I4 — o que a pessoa da empresa copia ou manda ao cliente: linha digitável, Pix copia e cola, QR, link da
 * página de pagamento e os atalhos "Enviar por e-mail" / "Abrir no WhatsApp". Os dois atalhos só abrem o
 * programa do aparelho com o texto pronto (primeiro nome, valor, vencimento e link): o DZ23 não envia nada
 * por trás e não coloca CPF, CNPJ nem endereço na mensagem.
 */
export function ChargeShare({ charge }: ChargeShareProps) {
  const text = shareText(charge);
  const linkClass = cn(buttonVariants({ variant: "outline" }), "justify-center");
  return (
    <div className="space-y-4">
      {charge.pixCopiaECola ? (
        <div className="flex justify-center rounded-md bg-muted/40 p-3">
          <PixQrCode value={charge.pixCopiaECola} />
        </div>
      ) : null}
      {charge.pixCopiaECola ? <CopyField notify={toastNotify} label="Pix copia e cola" value={charge.pixCopiaECola} copyName="Copiar Pix copia e cola" copiedMessage="Pix copia e cola copiado." rows={4} /> : null}
      {charge.linhaDigitavel ? <CopyField notify={toastNotify} label="Linha digitável" value={charge.linhaDigitavel} copyName="Copiar linha digitável" copiedMessage="Linha digitável copiada." rows={2} /> : null}
      {safeCheckoutUrl(charge.checkoutUrl) ? (
        <a href={safeCheckoutUrl(charge.checkoutUrl) ?? undefined} target="_blank" rel="noopener noreferrer" className={linkClass}>
          <CreditCard aria-hidden="true" />
          Abrir o pagamento no cartão
        </a>
      ) : null}
      <CopyField notify={toastNotify} label="Link da página de pagamento" value={charge.publicUrl} copyName="Copiar link da página de pagamento" copiedMessage="Link copiado." rows={2} />
      <div className="flex flex-col gap-2 sm:flex-row">
        <a href={mailHref(`Cobrança: ${charge.description}`, text)} className={cn(linkClass, "sm:flex-1")}>
          <Mail aria-hidden="true" />
          Enviar por e-mail
        </a>
        <a href={whatsappHref(text)} target="_blank" rel="noopener noreferrer" className={cn(linkClass, "sm:flex-1")}>
          <MessageCircle aria-hidden="true" />
          Abrir no WhatsApp
        </a>
      </div>
      <p className="text-xs text-muted-foreground">{KIND_LABEL[charge.kind]}: o cliente abre o link sem precisar de conta. A mensagem leva só o primeiro nome, o valor, o vencimento e o link.</p>
    </div>
  );
}
