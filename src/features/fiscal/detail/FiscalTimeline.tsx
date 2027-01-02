import { Link } from "react-router";

import type { InstantZone } from "@/lib/instante";
import { useCompanyZone } from "@/contexts/company-zone";
import { cn } from "@/lib/utils";

import { brl } from "../format";
import { fiscalDocumentPath } from "../paths";
import { STATUS_PRESENTATION } from "../status-presentation";

import type { FiscalDelivery, FiscalTimelineEvent } from "./api";
import type { RelatedReturn } from "./returns-api";
import { DELIVERY_KIND_LABEL, DELIVERY_OUTCOME_LABEL, RESULT_LABEL, RESULT_TONE, dateTimeBr, eventTitle } from "./labels";

const TONE_CLASS = {
  ok: "border-success/40 bg-success/10",
  wait: "border-warning/40 bg-warning/10",
  bad: "border-danger/40 bg-danger/10",
  neutral: "border-border bg-muted",
} as const;

interface Entry {
  key: string;
  at: string;
  title: string;
  /** Texto do resultado, sempre escrito (a cor sozinha não basta). */
  result: string;
  tone: keyof typeof TONE_CLASS;
  who: string;
  details: string[];
  /** F4-E4: a nota de devolução/complementar ligada a esta entrada. */
  link?: { href: string; label: string };
}

function fromEvent(event: FiscalTimelineEvent): Entry {
  const status = event.statusAfter && event.statusAfter !== event.statusBefore ? STATUS_PRESENTATION[event.statusAfter].label : null;
  const message = event.message ?? (event.errorCode ? `Código ${event.errorCode}` : null);
  return {
    key: `evento-${event.id}`,
    at: event.occurredAt,
    title: eventTitle(event.kind, event.sequence),
    result: RESULT_LABEL[event.result],
    tone: RESULT_TONE[event.result],
    who: event.actorKind === "pessoa" ? (event.actorName ?? "Uma pessoa da empresa") : event.kind === "consulta" ? "O sistema (consulta automática)" : "O sistema",
    details: [
      ...(status ? [`Situação: ${status}`] : []),
      ...(event.protocol ? [`Protocolo ${event.protocol}`] : []),
      ...(message ? [message] : []),
    ],
  };
}

function fromDelivery(delivery: FiscalDelivery): Entry {
  return {
    key: `envio-${delivery.id}`,
    at: delivery.createdAt,
    title: `E-mail ${DELIVERY_KIND_LABEL[delivery.recipientKind]}`,
    result: DELIVERY_OUTCOME_LABEL[delivery.outcome],
    tone: delivery.outcome === "enviado" ? "ok" : delivery.outcome === "incerto" ? "wait" : "bad",
    who: delivery.trigger === "automatico" ? "Envio automático" : (delivery.actorName ?? "Uma pessoa da empresa"),
    details: [`Para ${delivery.recipient}`],
  };
}

/** F4-E4: situação da nota de devolução/complementar → tom da etiqueta (o texto vem de STATUS_PRESENTATION). */
const FINAL_BAD: readonly string[] = ["rejeitada", "denegada", "erro_envio", "cancelada"];

function fromReturn(item: RelatedReturn): Entry {
  const doc = item.document;
  const number = doc?.number ? ` — NF-e nº ${doc.number}` : "";
  const isReturn = item.kind === "devolucao";
  return {
    key: `devolucao-${item.requestId}`,
    at: item.createdAt,
    title: `${isReturn ? "Devolução" : "Nota complementar"}${number}`,
    result: doc ? STATUS_PRESENTATION[doc.status].label : item.held?.undone ? "Desfeita" : item.held ? "Guardada, esperando a nota" : "Pedido registrado",
    tone: !doc ? (item.held?.waiting ? "wait" : "neutral") : doc.status === "autorizada" ? "ok" : FINAL_BAD.includes(doc.status) ? "bad" : "wait",
    who: "Uma pessoa da empresa",
    details: [
      ...(doc ? [`Valor ${brl(doc.totals.documentCents)}`] : item.held ? [`Valor ${brl(item.held.amountCents)}`] : []),
      ...(item.held?.undone ? [`Motivo: ${item.held.undone.reason}`] : []),
      ...(isReturn ? [`Itens devolvidos: ${item.lines.map((line) => line.quantity).join(" + ")} (${item.lines.length} item(ns))`] : []),
      ...(item.complement ? [`Motivo: ${item.complement.reason}`] : []),
    ],
    ...(doc ? { link: { href: fiscalDocumentPath(doc.id), label: isReturn ? "Abrir a nota de devolução" : "Abrir a nota complementar" } } : {}),
  };
}

/**
 * F4-I2 — linha do tempo da nota: emissão, consultas, cartas de correção (com a sequência), cancelamento, devoluções e os
 * envios por e-mail, na ordem em que aconteceram, com quem fez e quando. O nome de quem fez vem do servidor (só o nome de
 * exibição; pessoa sem nome aparece como "uma pessoa da empresa"). Protocolo só aparece quando o evento tem um.
 */
export function FiscalTimeline({ events, deliveries, returns = [], timeZone }: {
  events: readonly FiscalTimelineEvent[];
  deliveries: readonly FiscalDelivery[];
  /** F4-E4: devoluções e complementares desta nota (cada uma é uma NF-e própria, com link). */
  returns?: readonly RelatedReturn[];
  /** Fuso do estabelecimento da nota; sem ele, o da empresa. */
  timeZone?: InstantZone;
}) {
  const companyZone = useCompanyZone();
  const entries = [...events.map(fromEvent), ...deliveries.map(fromDelivery), ...returns.map(fromReturn)].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <section aria-labelledby="linha-do-tempo-titulo" className="space-y-3">
      <h2 id="linha-do-tempo-titulo" className="text-lg font-semibold">Linha do tempo</h2>
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum evento registrado ainda.</p>
      ) : (
        <ol aria-label="Linha do tempo" className="space-y-2">
          {entries.map((entry) => (
            <li key={entry.key} className="space-y-1 rounded-md border border-border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h3 className="font-medium">{entry.title}</h3>
                <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium text-foreground", TONE_CLASS[entry.tone])}>{entry.result}</span>
              </div>
              <p className="text-xs text-muted-foreground">{dateTimeBr(entry.at, timeZone === undefined ? companyZone : timeZone)} · {entry.who}</p>
              {entry.details.map((line) => <p key={line} className="break-words text-xs text-muted-foreground">{line}</p>)}
              {entry.link ? <Link to={entry.link.href} className="text-xs font-medium underline underline-offset-4">{entry.link.label}</Link> : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
