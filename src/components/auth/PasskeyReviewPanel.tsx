import { useEffect, useRef, useState } from "react";
import { Fingerprint } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import type { PasskeyReview } from "@/services/auth/auth-api-client";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { PASSKEY_UNSUPPORTED, passkeyErrorMessage, passkeySupported, serverCodeOf } from "@/services/auth/passkey-errors";

/**
 * Logo depois de redefinir a senha: as chaves de acesso estão suspensas. A pessoa reativa, com o próprio aparelho, só as que
 * reconhece; as outras não voltam a funcionar: o servidor as remove ou, para quem precisa de proteção, mantém suspensas. Quem sai antes encontra as mesmas chaves, suspensas, em Segurança.
 */
export function PasskeyReviewPanel({ review, onDone }: { review: PasskeyReview; onDone: () => void }) {
  const [items, setItems] = useState(review.passkeys);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const introRef = useRef<HTMLParagraphElement>(null);
  // Tela sem empresa: vale o padrão do produto.
  const companyZone = useCompanyZone();
  const supported = passkeySupported();
  const left = items.filter((item) => item.suspended !== false).length;

  // O formulário sumiu da tela: quem usa leitor de tela precisa saber o que apareceu no lugar.
  useEffect(() => introRef.current?.focus(), []);

  async function run(action: () => Promise<void>, fallback: string) {
    setNotice(null);
    setBusy(true);
    try {
      await action();
    } catch (error) {
      if (serverCodeOf(error) === "PASSKEY_REVIEW_EXPIRED") setExpired(true);
      setNotice(passkeyErrorMessage(error, fallback));
    } finally {
      setBusy(false);
    }
  }

  const reactivate = (id: string) => run(async () => {
    const saved = await PasskeyApiClient.reviewReactivate(review.ticket, id);
    setItems((current) => current.map((item) => (item.id === saved.id ? { ...saved, suspended: false } : item)));
  }, "Não foi possível reativar a chave de acesso. Tente de novo.");

  const finish = () => run(async () => {
    const { kept } = await PasskeyApiClient.reviewFinish(review.ticket);
    if (kept > 0) toast.info("Suas chaves continuam suspensas. Para entrar, reative uma com o aparelho dela ou use um código de recuperação.");
    onDone();
  }, "Não foi possível concluir a revisão. Tente de novo.");

  return (
    <div className="mt-3 space-y-4">
      <p ref={introRef} tabIndex={-1} className="text-sm outline-none">
        Senha redefinida. Por segurança, suas chaves de acesso foram suspensas. Reative só as que você reconhece: o navegador vai pedir o aparelho de cada uma. As outras não voltam a funcionar.
      </p>
      <ul aria-label="Chaves de acesso suspensas" className="divide-y rounded-md border">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-3 p-3">
            <Fingerprint className="h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 basis-40">
              <p className="break-words text-sm font-medium">{item.name}</p>
              <p className="text-xs text-muted-foreground">
                {item.deviceType === "multiDevice" ? "Sincronizada" : "Só em um aparelho"} · Criada em {formatInstant(item.createdAt, companyZone, "data")}
                {" · "}{item.lastUsedAt ? `Último uso em ${formatInstant(item.lastUsedAt, companyZone)}` : "Ainda não usada"}
              </p>
            </div>
            {item.suspended === false
              ? <Badge variant="secondary">Reativada</Badge>
              : <Button type="button" size="sm" variant="outline" disabled={busy || expired || !supported} aria-label={`Reativar ${item.name}`} onClick={() => void reactivate(item.id)}>É minha, reativar</Button>}
          </li>
        ))}
      </ul>
      {!supported ? <p className="text-sm text-muted-foreground">{PASSKEY_UNSUPPORTED} Você pode decidir depois, em Configurações, Segurança, no aparelho de cada chave.</p> : null}
      {notice ? <Alert variant="destructive"><AlertDescription>{notice}</AlertDescription></Alert> : null}
      {expired ? null : (
        <Button type="button" className="w-full" disabled={busy} onClick={() => void finish()}>
          {left === 0 ? "Concluir" : left === 1 ? "Concluir sem a chave que sobrou" : `Concluir sem as ${left} que sobraram`}
        </Button>
      )}
      <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={onDone}>
        {expired ? "Entrar" : "Decidir depois"}
      </Button>
    </div>
  );
}
