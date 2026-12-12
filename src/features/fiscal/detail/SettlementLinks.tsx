import { Link } from "react-router";

import { Button } from "@/components/ui/button";

import { brl, dateBr } from "../format";

import { WITHHOLDING_KINDS, settlementErrorInfo, type SettlementLinkView, type SettlementReason, type SettlementState, type WithholdingKind } from "./settlement-api";
import { useSettlementLinks } from "./settlement-hooks";

const WITHHOLDING_LABELS: Record<WithholdingKind, string> = {
  iss: "ISS retido",
  irrf: "IRRF retido",
  pis_retido: "PIS retido",
  cofins_retido: "COFINS retido",
  csll: "CSLL retido",
  inss: "INSS retido",
};

const STATE_LABELS: Record<SettlementState, string> = { conferido: "Conferido", divergente: "Divergente", pendente: "Pendente" };
const STATE_CLASSES: Record<SettlementState, string> = {
  conferido: "bg-success/10 text-success",
  divergente: "bg-danger/10 text-danger",
  pendente: "bg-warning/10 text-warning",
};

const REASON_LABELS: Record<SettlementReason, string> = {
  desconto_concedido: "Desconto concedido no recebimento",
  pago_a_mais: "O cliente pagou a mais",
  nota_cancelada: "A nota foi cancelada",
  retencao_pendente: "Retenção pendente de conferência",
  titulo_renegociado: "O título foi renegociado",
  titulo_cancelado: "O título foi cancelado",
  nota_devolvida: "A nota foi devolvida",
};

const titleLink = (documentId: string): string => `/dashboard/financeiro?aba=receber&registro=${encodeURIComponent(documentId)}`;

/**
 * F4-I4 (F4-H4) — bloco "Recebimento" do detalhe da nota emitida: o que o financeiro recebeu contra a nota. Mostra o bruto, o retido por
 * tributo, o líquido esperado, o recebido e a diferença (todos do servidor) e a situação (conferido, divergente ou pendente) com o
 * motivo. Perfil "só os seus" (403) não vê o bloco; versão de contrato desconhecida mostra um aviso claro e nenhum valor.
 */
export function SettlementLinks({ documentId }: { documentId: string }) {
  const query = useSettlementLinks(documentId, true);

  if (query.isError) {
    const info = settlementErrorInfo(query.error);
    if (info.hidden) return null;
    return (
      <section aria-label="Recebimento" className="space-y-3">
        <h2 className="text-lg font-semibold">Recebimento</h2>
        {info.unsupportedVersion ? (
          <div role="alert" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <p className="font-medium">Recebimento indisponível</p>
            <p>A versão do vínculo com o financeiro não é reconhecida por esta tela. Avise o suporte: nada foi alterado nos seus dados.</p>
          </div>
        ) : (
          <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
            <p className="font-medium text-danger">{info.message}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Recebimento" className="space-y-3">
      <h2 className="text-lg font-semibold">Recebimento</h2>
      {query.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando o recebimento…</p> : null}
      {query.isSuccess && query.data.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum título do financeiro está ligado a esta nota ainda.</p> : null}
      {query.isSuccess ? query.data.map((link, index) => <LinkCard key={link.financeDocumentId ?? `sem-titulo-${index}`} link={link} label={query.data.length > 1 ? `Valores do recebimento ${index + 1}` : "Valores do recebimento"} />) : null}
    </section>
  );
}

function LinkCard({ link, label }: { link: SettlementLinkView; label: string }) {
  const retained = WITHHOLDING_KINDS.filter((kind) => (link.withheld[kind] ?? 0) > 0);
  // O aviso de retenção já diz o motivo: não repete a mesma frase como "motivo".
  const reason = link.reason && !(link.reason === "retencao_pendente" && link.withholdingPending) ? REASON_LABELS[link.reason] : null;
  return (
    <div className="space-y-3 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATE_CLASSES[link.state]}`}>{STATE_LABELS[link.state]}</span>
        {link.settledOn ? <span className="text-muted-foreground">{`Recebido em ${dateBr(link.settledOn)}`}</span> : <span className="text-muted-foreground">Ainda sem recebimento.</span>}
      </div>
      <div role="group" aria-label={label}>
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 tabular-nums">
          <dt>Valor bruto</dt>
          <dd className="text-right">{brl(link.grossCents)}</dd>
          {retained.map((kind) => (
            <RetainedRow key={kind} label={WITHHOLDING_LABELS[kind]} cents={link.withheld[kind] ?? 0} />
          ))}
          <dt className="font-medium">Líquido esperado</dt>
          <dd className="text-right font-medium">{brl(link.expectedNetCents)}</dd>
          <dt>Recebido</dt>
          <dd className="text-right">{brl(link.settledCents)}</dd>
          {link.discountCents > 0 ? (
            <>
              <dt>Desconto concedido</dt>
              <dd className="text-right">{brl(link.discountCents)}</dd>
            </>
          ) : null}
          <dt className="font-medium">Diferença</dt>
          <dd className="text-right font-medium">{brl(link.differenceCents)}</dd>
        </dl>
      </div>
      {reason ? <p>{`Motivo: ${reason}`}</p> : null}
      {link.withholdingPending ? (
        <p role="note" className="rounded-md border border-warning/40 bg-warning/10 p-3">Retenção pendente de conferência: o imposto retido ainda precisa ser conferido antes de fechar este recebimento.</p>
      ) : null}
      {link.financeDocumentId ? (
        <Link to={titleLink(link.financeDocumentId)} className="inline-flex font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Ver o título no financeiro</Link>
      ) : (
        <p className="text-muted-foreground">Esta nota ainda não tem título no financeiro.</p>
      )}
    </div>
  );
}

function RetainedRow({ label, cents }: { label: string; cents: number }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right">{brl(cents)}</dd>
    </>
  );
}
