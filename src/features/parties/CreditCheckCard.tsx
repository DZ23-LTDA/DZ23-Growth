import { NOT_CONNECTED } from "@/lib/integration-texts";
import { KeyRound, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { serverCodeOf, type CreditCheck, type CreditCheckResult, type Party, type PartyCreditStatus } from "./api";
import { CREDIT_STATUS_LABELS, RECOMMENDATION_LABELS, formatCents, formatDateBR } from "./format";
import { useCreditChecks, useRequestCreditCheck } from "./hooks";

export interface CreditCheckCardProps {
  party: Party;
  /** Do resumo (F2-C8); `null` = pessoa anonimizada. */
  creditStatus: PartyCreditStatus | null;
  anonymized: boolean;
}

type Outcome =
  | { kind: "done"; result: CreditCheckResult }
  | { kind: "waiting_credential" }
  | { kind: "error"; message: string };

const STATUS_TONE: Record<PartyCreditStatus, string> = {
  sem_consulta: "border-border bg-muted text-foreground",
  ok: "border-transparent bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  atencao: "border-transparent bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  bloqueado: "border-transparent bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100",
};

/** Mensagem do servidor (já em português com a próxima ação) ou uma genérica. */
function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "network" || error.code === "timeout") return "Sem resposta do servidor. Confira a internet e tente de novo.";
    if (error.httpStatus === 403) return "Seu perfil não permite consultar crédito. Peça a quem administra a empresa.";
    return error.message;
  }
  return "Não foi possível consultar agora. Tente de novo em instantes.";
}

function CheckLine({ check }: { check: CreditCheck }) {
  const companyZone = useCompanyZone();
  return (
    <li className="rounded-md border border-border p-3 text-sm">
      <p className="font-medium text-foreground">
        {formatDateBR(check.checkedAt, companyZone)} · {RECOMMENDATION_LABELS[check.recommendation]}
        {check.score !== null ? ` · pontuação ${check.score}` : ""}
      </p>
      <p className="text-muted-foreground">
        {check.negativeRecords.count === 0
          ? "Sem negativações"
          : `${check.negativeRecords.count} negativação(ões) · ${formatCents(check.negativeRecords.totalCents)}`}
        {" · "}
        {check.protests.count === 0
          ? "sem protestos"
          : `${check.protests.count} protesto(s) · ${formatCents(check.protests.totalCents)}`}
      </p>
    </li>
  );
}

/**
 * F2-G1 — aba Crédito da ficha (consome F2-B5). A consulta é paga: o botão abre a confirmação do
 * custo e só então envia `confirmCost: true`. Sem `credit_checks.view` aparece só a situação
 * resumida (que é da própria pessoa). Pessoa anonimizada (LGPD) não tem dado de crédito.
 */
export function CreditCheckCard({ party, creditStatus, anonymized }: CreditCheckCardProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canView = can("credit_checks", "view");
  const canCreate = can("credit_checks", "create");
  const history = useCreditChecks(party.id, canView && !anonymized);
  const request = useRequestCreditCheck(party.id);
  const keeper = useMemo(() => createIdempotencyKeeper("credito"), []);
  const [confirm, setConfirm] = useState<{ force: boolean } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  if (anonymized) {
    return (
      <section aria-labelledby="credito-titulo" className="space-y-2">
        <h3 id="credito-titulo" className="text-base font-semibold text-foreground">Crédito</h3>
        <p className="text-sm text-muted-foreground">
          Cadastro anonimizado (LGPD): não há dados de crédito para mostrar nem consulta possível.
        </p>
      </section>
    );
  }

  const status: PartyCreditStatus = creditStatus ?? party.creditStatus;
  const hasDocument = Boolean(party.document);

  function run(force: boolean) {
    setOutcome(null);
    const idempotencyKey = keeper.keyFor(`${party.id}:${force ? "nova" : "normal"}`);
    request.mutate(
      { idempotencyKey, ...(force ? { force: true } : {}) },
      {
        onSuccess: (result) => {
          keeper.reset();
          setOutcome({ kind: "done", result });
        },
        onError: (error) => {
          if (serverCodeOf(error) === "CREDIT_PROVIDER_NOT_CONFIGURED") setOutcome({ kind: "waiting_credential" });
          else setOutcome({ kind: "error", message: errorMessage(error) });
        },
      },
    );
  }

  return (
    <section aria-labelledby="credito-titulo" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="credito-titulo" className="text-base font-semibold text-foreground">Crédito</h3>
        <span className="text-sm text-muted-foreground">
          Situação:{" "}
          <Badge variant="outline" className={STATUS_TONE[status]}>{CREDIT_STATUS_LABELS[status]}</Badge>
        </span>
      </div>
      {party.creditLimitCents !== null ? (
        <p className="text-sm text-foreground">Limite de crédito: {formatCents(party.creditLimitCents)}</p>
      ) : null}

      {canCreate ? (
        <div className="space-y-2">
          <Button type="button" onClick={() => setConfirm({ force: false })} disabled={!hasDocument || request.isPending}>
            <ShieldCheck className="mr-1.5 size-4" aria-hidden="true" />
            {request.isPending ? "Consultando…" : "Consultar crédito"}
          </Button>
          {!hasDocument ? (
            <p className="text-sm text-muted-foreground">Cadastre o CPF ou CNPJ para consultar o crédito.</p>
          ) : null}
        </div>
      ) : null}

      <div aria-live="polite">
        {outcome?.kind === "done" && !outcome.result.reused ? (
          <p role="status" className="rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            Consulta feita em {formatDateBR(outcome.result.check.checkedAt, companyZone)}: {RECOMMENDATION_LABELS[outcome.result.check.recommendation].toLowerCase()}.
          </p>
        ) : null}
        {outcome?.kind === "done" && outcome.result.reused ? (
          <div role="status" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            <p>
              Usamos a consulta de {formatDateBR(outcome.result.check.checkedAt, companyZone)}, feita há menos de 30 dias: nada foi cobrado.
            </p>
            {canCreate ? (
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirm({ force: true })}>
                Consultar de novo (nova cobrança)
              </Button>
            ) : null}
          </div>
        ) : null}
        {outcome?.kind === "waiting_credential" ? (
          <div role="status" className="flex gap-3 rounded-md border border-border bg-muted p-3 text-sm">
            <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-medium text-foreground">{NOT_CONNECTED}</p>
              <p className="text-muted-foreground">
                Falta a credencial do provedor para consultar o crédito. Quem administra a empresa conecta em
                Configurações › Integrações. Nada foi cobrado.
              </p>
            </div>
          </div>
        ) : null}
        {outcome?.kind === "error" ? (
          <p role="alert" className="rounded-md border border-destructive/40 p-3 text-sm text-destructive">{outcome.message}</p>
        ) : null}
      </div>

      {canView ? (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold text-foreground">Consultas anteriores</h4>
          {history.isPending ? <p className="text-sm text-muted-foreground">Carregando as consultas…</p> : null}
          {history.isError ? (
            <p role="alert" className="text-sm text-destructive">
              Não foi possível carregar as consultas.{" "}
              <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => void history.refetch()}>
                Tentar de novo
              </Button>
            </p>
          ) : null}
          {history.isSuccess && history.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma consulta feita ainda.</p>
          ) : null}
          {history.isSuccess && history.data.length > 0 ? (
            <ul aria-label="Consultas de crédito anteriores" className="space-y-2">
              {history.data.map((check) => <CheckLine key={check.id} check={check} />)}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Seu perfil mostra só a situação. O histórico de consultas exige a permissão de ver consultas de crédito.
        </p>
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Consultar crédito agora?</AlertDialogTitle>
            <AlertDialogDescription>
              É uma consulta paga ao provedor de crédito, cobrada da empresa.
              {confirm?.force
                ? " Você pediu uma consulta nova: ela é cobrada mesmo havendo uma de menos de 30 dias."
                : " Se houver uma consulta de menos de 30 dias, ela é reaproveitada sem nova cobrança."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const force = confirm?.force === true;
                setConfirm(null);
                run(force);
              }}
            >
              Confirmar e consultar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
