import { useState } from "react";

import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { formatCents } from "@/features/banking/format";
import { formatFinanceDueDate } from "@/lib/date-fields";

import type { WhatsappConsentSituation } from "./api";
import { InlineError } from "./fields";
import { useManualCollection, useWhatsappConsent } from "./hooks";

const FIRST_ITEMS = 10;
const customersWord = (count: number) => (count === 1 ? "cliente" : "clientes");

/** O prazo que corre (quem já cobrava por WhatsApp) ou a regra que já vale. O servidor conta os dias; aqui só se mostra. */
function Deadline({ situation }: { situation: WhatsappConsentSituation }) {
  if (situation.mode === "transicao" && situation.deadline !== null && situation.daysLeft !== null) {
    return (
      <div className="rounded-md border border-warning/50 bg-warning/10 p-3">
        <p className="text-2xl font-semibold">{situation.daysLeft === 1 ? "Falta 1 dia" : `Faltam ${situation.daysLeft} dias`}</p>
        <p className="text-sm">Em {formatFinanceDueDate(situation.deadline)} a autorização do cliente passa a ser exigida.</p>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-border bg-muted/40 p-3">
      <p className="text-base font-semibold">Autorização exigida</p>
      <p className="text-sm">Só recebe cobrança por WhatsApp quem autorizou. E-mail e SMS da régua não mudam.</p>
    </div>
  );
}

function Count({ situation: { customers, withoutConsent } }: { situation: WhatsappConsentSituation }) {
  if (withoutConsent === 0) {
    return <p className="text-sm">{customers === 1 ? "O cliente com parcela em aberto tem autorização registrada." : `Os ${customers} clientes com parcela em aberto têm autorização registrada.`}</p>;
  }
  return (
    <p className="text-sm">
      <strong>{withoutConsent} de {customers}</strong> {customersWord(customers)} com parcela em aberto {withoutConsent === 1 ? "está" : "estão"} sem autorização registrada.
    </p>
  );
}

function NextSteps({ situation }: { situation: WhatsappConsentSituation }) {
  const { template, withoutConsent } = situation;
  const steps = [
    ...(withoutConsent > 0 ? ["Registre a autorização de quem já concordou em receber cobrança por WhatsApp, por contrato, ficha ou mensagem. Sem ela, a Meta pode bloquear o número da empresa."] : []),
    ...(template && !template.approved ? [`O modelo “${template.name}” não aparece como aprovado pela Meta. Confira o nome e o idioma na parte “WhatsApp” da régua, abaixo.`] : []),
    ...(withoutConsent === 0 ? [] : [situation.mode === "transicao" && situation.deadline !== null
      ? `Quem ficar sem autorização até ${formatFinanceDueDate(situation.deadline)} deixa de receber por WhatsApp e vai para “cobrar à mão”.`
      : "Quem está sem autorização não recebe por WhatsApp. Se nenhum outro canal alcançar o cliente, ele entra em “cobrar à mão”."]),
  ];
  if (steps.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 id="autorizacao-o-que-fazer" className="text-sm font-semibold">O que fazer</h4>
      <ul aria-labelledby="autorizacao-o-que-fazer" className="list-disc space-y-1 pl-5 text-sm">
        {steps.map((step) => <li key={step}>{step}</li>)}
      </ul>
    </div>
  );
}

/** Parcelas que o WhatsApp pulou por falta de autorização e nenhum outro canal alcançou. Só para quem vê cobranças. */
function ManualCollectionList() {
  const query = useManualCollection(true);
  const [all, setAll] = useState(false);
  const items = query.data?.items ?? [];
  return (
    <div className="space-y-1">
      <h4 id="cobrar-a-mao" className="text-sm font-semibold">Cobrar à mão</h4>
      {query.isError ? (
        <div className="flex flex-wrap items-center gap-3">
          <InlineError>Não foi possível ler a lista de cobrar à mão.</InlineError>
          <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
        </div>
      ) : !query.data ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando a lista…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ninguém para cobrar à mão agora.</p>
      ) : (
        <>
          <ul aria-labelledby="cobrar-a-mao" className="divide-y divide-border rounded-md border border-border text-sm">
            {(all ? items : items.slice(0, FIRST_ITEMS)).map((item) => (
              <li key={item.partyId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2">
                <span className="min-w-0 break-words font-medium">{item.partyName}</span>
                <span className="tabular-nums text-muted-foreground">{formatCents(item.openCents)} · vencimento mais antigo {formatFinanceDueDate(item.oldestDueDate)}</span>
              </li>
            ))}
          </ul>
          {!all && items.length > FIRST_ITEMS ? <Button type="button" size="sm" variant="outline" onClick={() => setAll(true)}>Mostrar os {items.length}</Button> : null}
        </>
      )}
    </div>
  );
}

/**
 * F7 (R-F7-48): autorização do cliente na cobrança por WhatsApp, na aba da régua. É para cá que o aviso do sino manda: quantos dias
 * faltam, quantos clientes estão sem autorização e o que fazer. Falha de leitura nunca vira "zero clientes".
 */
export function WhatsappConsentPanel() {
  const { can } = useAccess();
  const query = useWhatsappConsent();
  const situation = query.isPlaceholderData ? undefined : query.data;
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="autorizacao-whatsapp">
      <h3 id="autorizacao-whatsapp" className="text-base font-semibold">Autorização para cobrar por WhatsApp</h3>
      {situation && !query.isError ? <Deadline situation={situation} /> : null}
      {situation && !query.isError && situation.template === null ? (
        <p className="text-sm">A cobrança por WhatsApp está desligada: falta o nome do modelo aprovado na parte “WhatsApp” da régua, abaixo.</p>
      ) : null}
      <ScreenBody
        query={query}
        isEmpty={(data) => (data as WhatsappConsentSituation).customers === 0}
        empty={{ title: "Nenhum cliente para autorizar agora", description: "Não há cliente com telefone e parcela a receber em aberto." }}
        loadingTitle="Contando os clientes sem autorização…"
        errorTitle="Não foi possível ler as autorizações"
      >
        {situation ? <><Count situation={situation} /><NextSteps situation={situation} /></> : null}
      </ScreenBody>
      {can("charges", "view") ? <ManualCollectionList /> : null}
    </section>
  );
}