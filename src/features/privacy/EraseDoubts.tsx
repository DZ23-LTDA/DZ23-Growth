import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompanyZone } from "@/contexts/company-zone";
import { FieldError } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";

import { isUnreadablePhone, readPhones } from "../../../backend/shared/src/phone-numbers";

import { doubtsText, privacyErrorMessage, type EraseDoubt, type EraseDoubtDecision, type SubjectRequest } from "./api";
import { useDecideEraseDoubt, useEraseDoubts } from "./hooks";

const REASONS: Record<EraseDoubt["reason"], string> = {
  outro_cadastro: "O número ou a conversa também está em outro cadastro.",
  numero_parecido: "O número é parecido com o do cadastro (falta o DDD ou há dígitos a mais) ou já mudou de dono: pode ser de outra pessoa.",
  numero_digitado: "O número ou o e-mail foi só digitado no chat do site ou informado por uma integração.",
  numero_informado: "Conversa do número que você informou.",
  guarda: "Outra pessoa desta conversa tem ou teve processo aberto.",
  telefone_ilegivel: "O telefone do cadastro está incompleto, sem o código do país ou escrito de um jeito que o sistema não entende. As conversas dele não foram procuradas.",
  sem_empresa: "Registro antigo da Sofia, sem a empresa marcada: pode ser de outra empresa do grupo.",
};
const CHANNELS: Record<string, string> = { web_chat: "chat do site", meta_whatsapp: "WhatsApp", evolution: "WhatsApp", public_api: "integração" };
const phoneLabel = (phone: string): string => {
  const match = /^55([1-9]{2})(\d{4,5})(\d{4})$/u.exec(phone);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone;
};
const titleOf = (item: EraseDoubt): string => (item.kind === "telefone" ? `Telefone ${item.phone ?? "ilegível"}`
  : item.kind === "registro" ? `${item.count} ${item.count === 1 ? "registro" : "registros"} da Sofia`
    : `Conversa com ${item.name ?? "pessoa sem nome"}${item.phone ? `, ${phoneLabel(item.phone)}` : ""}`);

/**
 * SEG-13 — o que pode ser do titular, mas o sistema não tem certeza: cada item é apagado ou mantido por quem trata os pedidos, e o pedido
 * só termina quando a lista acaba. Quem não decide vê só que falta decidir (o servidor confere de novo).
 */
export function EraseDoubts({ request, canApprove, onChanged }: { request: SubjectRequest; canApprove: boolean; onChanged?: (request: SubjectRequest) => void }) {
  const zone = useCompanyZone();
  const titleId = useId();
  const titleRef = useRef<HTMLParagraphElement>(null);
  const waiting = request.pendingDoubts ?? 0;
  const doubts = useEraseDoubts(request.id, canApprove && waiting > 0);
  const decide = useDecideEraseDoubt();
  const [confirming, setConfirming] = useState<string | null>(null);
  if (waiting === 0) return null;
  const items = doubts.data ?? [];

  const send = (item: EraseDoubt, decision: EraseDoubtDecision, phone?: string) => {
    if (decide.isPending) return;
    decide.mutate({ requestId: request.id, doubtId: item.id, decision, ...(phone ? { phone } : {}) }, {
      onSuccess: ({ request: current, items: left }) => {
        setConfirming(null);
        if (current.status === "concluido") toast.success("Pedido concluído", { description: `A resposta do pedido ${request.protocol} já está pronta para enviar ao titular.` });
        else if (item.kind === "telefone" && decision === "apagar") toast.success("Busca feita", { description: left.length > 0 ? "Confira as conversas da lista." : "Nenhuma conversa desse número." });
        else toast.success(decision === "manter" ? "Mantido" : "Apagamento pedido", { description: left.length > 0 ? `Falta decidir ${left.length}.` : "Nada mais a decidir. O pedido termina sozinho." });
        onChanged?.(current);
        // O botão usado sai da tela: o foco vai para o título da lista.
        titleRef.current?.focus();
      },
      onError: (error) => {
        toast.error("Não foi possível gravar a decisão", { description: privacyErrorMessage(error, "Tente de novo em instantes.") });
        // Outra pessoa pode ter decidido antes, ou um processo foi aberto agora: mostra a lista de hoje.
        void doubts.refetch();
      },
    });
  };

  return (
    <div className="space-y-3 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
      <p id={titleId} ref={titleRef} tabIndex={-1} className="font-medium outline-none">{doubtsText(waiting)}</p>
      {!canApprove ? <p>Quem administra os pedidos de privacidade decide o que é da pessoa. Até lá, o pedido continua aberto.</p> : (
        <>
          <p>Pode ser de outra pessoa, por isso nada disto foi apagado. Decida um por um; o pedido só termina quando a lista acabar, e a decisão fica no histórico com o seu nome. A resposta ao titular diz quantos itens ficaram guardados.</p>
          {doubts.isPending ? <p>Carregando a lista…</p> : doubts.isError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <span>Não foi possível carregar a lista.</span>
              <Button type="button" size="sm" variant="outline" onClick={() => void doubts.refetch()}>Tentar de novo</Button>
            </div>
          ) : (
            <ul aria-labelledby={titleId} className="space-y-2">
              {items.map((item) => (
                <li key={item.id} className="space-y-2 rounded-md border border-border bg-background p-3">
                  <p className="break-words font-medium">{titleOf(item)}</p>
                  <p className="break-words text-muted-foreground">
                    {REASONS[item.reason]}
                    {item.kind === "conversa" ? ` ${item.count} ${item.count === 1 ? "mensagem" : "mensagens"}${item.channel ? ` pelo ${CHANNELS[item.channel] ?? item.channel}` : ""}${item.lastMessageAt ? `; a última em ${formatDateBR(item.lastMessageAt, zone)}` : ""}.` : ""}
                  </p>
                  {item.kind === "telefone" ? <PhoneDoubt item={item} pending={decide.isPending} onSend={send} /> : confirming === item.id ? (
                    <div className="space-y-2">
                      <p>Apagar? As mensagens, os arquivos e o que a Sofia guardou saem para sempre.</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" size="sm" variant="destructive" disabled={decide.isPending} aria-label={`Apagar para sempre: ${titleOf(item)}`} onClick={() => send(item, "apagar")}>{decide.isPending ? "Apagando…" : "Apagar para sempre"}</Button>
                        <Button type="button" size="sm" variant="outline" disabled={decide.isPending} onClick={() => setConfirming(null)}>Voltar</Button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {item.waiting ? <p>Há processo aberto de alguém desta conversa. Para apagar, encerre antes o processo.</p> : null}
                      <div className="flex flex-wrap gap-2">
                        {item.waiting ? null : <Button type="button" size="sm" variant="outline" disabled={decide.isPending} aria-label={`É desta pessoa, apagar: ${titleOf(item)}`} onClick={() => setConfirming(item.id)}>É desta pessoa, apagar</Button>}
                        <Button type="button" size="sm" variant="outline" disabled={decide.isPending} aria-label={`Não é, manter: ${titleOf(item)}`} onClick={() => send(item, "manter")}>Não é, manter</Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** Referência fixa: o foco vai para o trecho só quando ele aparece. */
const focusOnMount = (node: HTMLElement | null): void => { node?.focus(); };

function PhoneDoubt({ item, pending, onSend }: { item: EraseDoubt; pending: boolean; onSend: (item: EraseDoubt, decision: EraseDoubtDecision, phone?: string) => void }) {
  const fieldId = useId();
  const errorId = `${fieldId}-erro`;
  const fieldRef = useRef<HTMLInputElement>(null);
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | undefined>();
  /** Nulo até alguém pedir para seguir sem o número. */
  const [skipping, setSkipping] = useState<boolean | null>(null);
  const search = () => {
    const keys = readPhones(phone);
    if (keys.length === 0 || keys.some((key) => isUnreadablePhone(key) || key.length <= 9)) { setError("Escreva o número inteiro, com DDD. Se for de outro país, comece com + e o código do país."); fieldRef.current?.focus(); return; }
    onSend(item, "apagar", phone.trim());
  };
  return (
    <form className="space-y-2" aria-label={`Corrigir ${titleOf(item)}`} noValidate onSubmit={(event) => { event.preventDefault(); search(); }}>
      <Field label="Número certo, com DDD" id={fieldId}>
        <Input ref={fieldRef} aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} value={phone} inputMode="tel" maxLength={40} autoComplete="off" onChange={(event) => { setPhone(event.target.value); if (error) setError(undefined); }} />
      </Field>
      <FieldError id={errorId} message={error} />
      {skipping ? (
        <div className="space-y-2">
          <p ref={focusOnMount} tabIndex={-1} className="outline-none">As conversas do telefone {item.phone ?? "ilegível"} não serão procuradas: se existirem, continuam na Caixa de entrada e na memória da Sofia. A resposta ao titular vai dizer isso.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={pending} aria-label={`Seguir sem procurar: ${titleOf(item)}`} onClick={() => onSend(item, "manter")}>Seguir sem procurar</Button>
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setSkipping(false)}>Voltar</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" variant="outline" disabled={pending}>{pending ? "Procurando…" : "Procurar as conversas"}</Button>
          <Button ref={skipping === false ? focusOnMount : undefined} type="button" size="sm" variant="outline" disabled={pending} aria-label={`Não sei o número, seguir sem ele: ${titleOf(item)}`} onClick={() => setSkipping(true)}>Não sei o número, seguir sem ele</Button>
        </div>
      )}
    </form>
  );
}
