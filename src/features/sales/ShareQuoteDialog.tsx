import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Check, Copy, Link2, Loader2, Mail, MessageCircle, X } from "lucide-react";
import { useId, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { keepOpenForWindowAbove } from "@/components/ui/window-above";
import { useReturnFocus } from "@/components/ui/window-focus";
import { DialogOverlay } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useCompanyZone } from "@/contexts/company-zone";
import { makeIdempotencyKey } from "@/lib/idempotency";
import { formatInstant } from "@/lib/instante";

import type { SalesDocument } from "../../../backend/shared/src/sales";
import { salesErrorInfo, type QuoteShareLink } from "./api";
import { useRevokeQuoteShare, useSendQuoteEmail, useShareQuote } from "./hooks";
import { brl } from "./sales-form.schema";

export interface ShareQuoteDialogProps {
  document: Pick<SalesDocument, "id" | "number" | "totals" | "validUntil">;
  partyName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/** Texto do WhatsApp: sem nome nem documento do cliente (o endereço do wa.me leva o texto). */
function whatsappHref(doc: ShareQuoteDialogProps["document"], url: string): string {
  const text = `Olá! Segue o Orçamento nº ${doc.number} (${brl(doc.totals.totalCents)}). Para ver e aprovar: ${url}`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

/**
 * F2-G5 — "Enviar" do orçamento (C9): gera o link de aprovação (o servidor revoga o anterior e passa
 * o rascunho para "enviado"), copia, abre o WhatsApp (`wa.me`) com o texto e o link, ou envia por
 * e-mail. Sem e-mail configurado (503) ou no limite de envios (429), a mensagem do servidor fica na
 * tela e o link continua disponível para copiar. "Revogar link" tira o acesso de quem tinha o link.
 *
 * A página pública e o PDF são da G9: aqui só o link que a C9 devolve.
 */
export function ShareQuoteDialog({ document: doc, partyName, open, onOpenChange }: ShareQuoteDialogProps) {
  const baseId = useId();
  const returnFocus = useReturnFocus();
  const companyZone = useCompanyZone();
  const share = useShareQuote();
  const revoke = useRevokeQuoteShare();
  const sendEmail = useSendQuoteEmail();
  const [link, setLink] = useState<QuoteShareLink | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [copied, setCopied] = useState(false);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const emailKey = useRef<{ fingerprint: string; key: string } | null>(null);

  const generate = async () => {
    setProblem(null);
    setRevoked(false);
    setCopied(false);
    try {
      setLink(await share.mutateAsync(doc.id));
    } catch (error) {
      setProblem(salesErrorInfo(error).message);
    }
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      setProblem("Não foi possível copiar sozinho. Selecione o link no campo e copie.");
    }
  };

  const doRevoke = async () => {
    setProblem(null);
    try {
      await revoke.mutateAsync(doc.id);
      setLink(null);
      setRevoked(true);
      setSentTo(null);
    } catch (error) {
      setProblem(salesErrorInfo(error).message);
    }
  };

  const send = async () => {
    if (!link) return;
    setProblem(null);
    setSentTo(null);
    const to = email.trim();
    if (!EMAIL.test(to)) {
      setEmailError("Informe um e-mail válido, como nome@empresa.com.br.");
      return;
    }
    setEmailError(null);
    // Mesmo destinatário e mesmo link: mesma chave (repetir depois de perder a resposta não envia duas vezes).
    const fingerprint = `${to}|${link.url}`;
    if (!emailKey.current || emailKey.current.fingerprint !== fingerprint) emailKey.current = { fingerprint, key: makeIdempotencyKey("email-orcamento") };
    try {
      await sendEmail.mutateAsync({ id: doc.id, to, url: link.url, idempotencyKey: emailKey.current.key });
      setSentTo(to);
      emailKey.current = null;
    } catch (error) {
      setProblem(salesErrorInfo(error).message);
    }
  };

  const reset = (next: boolean) => {
    if (!next) {
      setProblem(null);
      setCopied(false);
      setEmailError(null);
      setSentTo(null);
    }
    onOpenChange(next);
  };

  const emailErrorId = `${baseId}-email-erro`;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={reset}>
      <DialogPrimitive.Portal>
        <DialogOverlay />
        <DialogPrimitive.Content
          {...returnFocus}
          onInteractOutside={keepOpenForWindowAbove}
          aria-describedby={`${baseId}-descricao`}
          className="fixed left-1/2 top-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-5 shadow-lg"
        >
          <div className="flex items-start justify-between gap-4">
            <DialogPrimitive.Title className="text-lg font-semibold">Enviar orçamento nº {doc.number}</DialogPrimitive.Title>
            <DialogPrimitive.Close className="inline-flex size-9 shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-2 focus-visible:outline-focus">
              <X className="size-4" aria-hidden="true" />
              <span className="sr-only">Fechar</span>
            </DialogPrimitive.Close>
          </div>
          <p id={`${baseId}-descricao`} className="text-sm text-muted-foreground">
            {partyName ? `${partyName} recebe` : "O cliente recebe"} um link para ver o orçamento de {brl(doc.totals.totalCents)} e aprovar ou recusar
            online. Um link novo desliga o anterior.
          </p>

          {problem ? (
            <div role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</div>
          ) : null}

          {!link ? (
            <div className="space-y-2">
              {revoked ? <p className="text-sm">Link revogado: quem tinha o endereço não abre mais o orçamento.</p> : null}
              <Button type="button" onClick={() => void generate()} disabled={share.isPending} aria-busy={share.isPending}>
                {share.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Link2 className="mr-2 size-4" aria-hidden="true" />}
                {revoked ? "Gerar link novo" : "Gerar link de aprovação"}
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Field label="Link do orçamento">
                  <Input readOnly value={link.url} onFocus={(event) => event.currentTarget.select()} />
                </Field>
                <p className="text-xs text-muted-foreground">Vale até {formatInstant(link.expiresAt, companyZone, "data", link.expiresAt)} (a validade do orçamento).</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => void copy()}>
                  {copied ? <Check className="mr-2 size-4" aria-hidden="true" /> : <Copy className="mr-2 size-4" aria-hidden="true" />}
                  Copiar link
                </Button>
                <Button asChild variant="outline">
                  <a href={whatsappHref(doc, link.url)} target="_blank" rel="noopener noreferrer">
                    <MessageCircle className="mr-2 size-4" aria-hidden="true" />
                    Enviar pelo WhatsApp
                    <span className="sr-only"> (abre em nova aba)</span>
                  </a>
                </Button>
              </div>
              <p aria-live="polite" className="text-sm text-success">{copied ? "Link copiado." : ""}</p>

              <form
                noValidate
                className="space-y-2 border-t border-border pt-4"
                aria-label="Enviar por e-mail"
                onSubmit={(event) => {
                  event.preventDefault();
                  void send();
                }}
              >
                <Field label="E-mail do cliente">
                  <Input
                    type="email"
                    autoComplete="email"
                    value={email}
                    aria-invalid={emailError ? true : undefined}
                    aria-describedby={emailError ? emailErrorId : undefined}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setEmailError(null);
                    }}
                  />
                </Field>
                {emailError ? <p id={emailErrorId} className="text-xs text-danger">{emailError}</p> : null}
                <Button type="submit" variant="outline" disabled={sendEmail.isPending} aria-busy={sendEmail.isPending}>
                  {sendEmail.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Mail className="mr-2 size-4" aria-hidden="true" />}
                  Enviar por e-mail
                </Button>
                <p aria-live="polite" className="text-sm text-success">{sentTo ? `E-mail enviado para ${sentTo}.` : ""}</p>
              </form>

              <div className="border-t border-border pt-3">
                <Button type="button" variant="ghost" size="sm" disabled={revoke.isPending} onClick={() => void doRevoke()}>Revogar link</Button>
              </div>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
