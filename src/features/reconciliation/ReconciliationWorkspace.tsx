import { FileText, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";

import { isForbiddenError, isUnavailable } from "./api";
import { formatDateTimeBr } from "./format";
import { useBankAccountOptions, useStatementPdfs } from "./hooks";
import { NativeSelect } from "./fields";
import { ReconciliationList } from "./ReconciliationList";
import { ReconciliationSummary } from "./ReconciliationSummary";
import { RulesPanel } from "./RulesPanel";
import { StatementPdfReview } from "./StatementPdfReview";
import { StatementUpload } from "./StatementUpload";

const NO_BANK_ACCOUNTS = <ScreenState kind="forbidden" title="Sem acesso às contas bancárias" description="Para conciliar é preciso ver as contas bancárias. Peça acesso a quem administra a empresa para liberar “Contas bancárias: ver”." />;

const TABS = ["conciliar", "conciliadas", "ignoradas", "regras"] as const;
type TabId = (typeof TABS)[number];

function isTab(value: string | null): value is TabId {
  return value !== null && (TABS as readonly string[]).includes(value);
}

function DraftsBanner({ bankAccountId, onOpen }: { bankAccountId: string; onOpen: (batchId: string) => void }) {
  const companyZone = useCompanyZone();
  const drafts = useStatementPdfs(bankAccountId);
  const open = (drafts.data ?? []).filter((batch) => batch.status === "extraido");
  if (open.length === 0) return null;
  return (
    <section aria-label="Extratos em PDF para conferir" className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <p className="flex items-center gap-2 text-sm font-medium text-foreground">
        <FileText className="size-4" aria-hidden="true" />
        Você tem {open.length} {open.length === 1 ? "extrato em PDF" : "extratos em PDF"} para conferir
      </p>
      <ul className="space-y-2">
        {open.map((batch) => (
          <li key={batch.batchId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-words text-muted-foreground">{batch.fileLabel} · lido em {formatDateTimeBr(batch.createdAt, companyZone)} · {batch.flaggedLines} {batch.flaggedLines === 1 ? "linha marcada" : "linhas marcadas"}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpen(batch.batchId)}>Conferir</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Tela inteira da conciliação: escolha da conta, "Importar extrato", resumo (banco × DZ23 × diferença) e as abas "A conciliar",
 * "Conciliadas", "Ignoradas" e "Regras". O PDF lido abre a conferência no lugar das abas.
 */
export function ReconciliationWorkspace() {
  const { can, status: accessStatus } = useAccess();
  const accounts = useBankAccountOptions();
  const [params, setParams] = useSearchParams();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [reviewBatch, setReviewBatch] = useState<string | null>(null);
  const tabParam = params.get("aba");
  const tab: TabId = isTab(tabParam) ? tabParam : "conciliar";
  const list = accounts.data ?? [];
  const accountParam = params.get("conta");
  const account = list.find((item) => item.id === accountParam) ?? list[0];

  useEffect(() => {
    // A conta escolhida vai para o endereço (recarregar ou mandar o link abre a mesma conta e a mesma aba).
    if (account && accountParam !== account.id) {
      setParams((current) => { const next = new URLSearchParams(current); next.set("conta", account.id); return next; }, { replace: true });
    }
  }, [account, accountParam, setParams]);

  function update(key: "conta" | "aba", value: string) {
    setParams((current) => { const next = new URLSearchParams(current); next.set(key, value); return next; }, { replace: true });
  }

  // Sem o acesso o pedido nem sai (FIX-J2): o motivo vem antes do "Carregando".
  if (accessStatus !== "loading" && !can("bank_accounts")) return NO_BANK_ACCOUNTS;
  if (accounts.isPending) {
    return <div role="status" aria-busy="true" className="space-y-3"><span className="sr-only">Carregando as contas…</span><Skeleton className="h-10 w-72" /><Skeleton className="h-24" /><Skeleton className="h-40" /></div>;
  }
  if (accounts.isError) {
    if (isForbiddenError(accounts.error)) {
      return NO_BANK_ACCOUNTS;
    }
    return (
      <ScreenState
        kind="error"
        title={isUnavailable(accounts.error) ? "Indisponível no momento" : "Não foi possível carregar as contas"}
        action={{ label: "Tentar de novo", onClick: () => void accounts.refetch() }}
      />
    );
  }
  if (!account) {
    return (
      <ScreenState
        kind="empty"
        title="Cadastre uma conta bancária primeiro"
        description="A conciliação compara o extrato com uma conta do DZ23. Cadastre a conta do banco e volte aqui para importar o extrato."
        action={{ label: "Ir para Bancos", to: "/dashboard/bancos" }}
      />
    );
  }

  if (reviewBatch) {
    return (
      <StatementPdfReview
        bankAccountId={account.id}
        bankAccountName={account.name}
        batchId={reviewBatch}
        onClose={() => setReviewBatch(null)}
        onImported={() => { setReviewBatch(null); update("aba", "conciliar"); }}
      />
    );
  }

  const canImport = can("reconciliation", "create");

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <Field label="Conta" className="w-full sm:max-w-xs">
          <NativeSelect value={account.id} onChange={(event) => update("conta", event.target.value)}>
            {list.map((item) => (<option key={item.id} value={item.id}>{item.name}</option>))}
          </NativeSelect>
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          {canImport ? <Button type="button" onClick={() => setUploadOpen(true)}><Upload aria-hidden="true" />Importar extrato</Button> : null}
          <Button asChild variant="outline"><Link to="/dashboard/bancos">Contas e conexão do banco</Link></Button>
        </div>
      </div>

      <DraftsBanner bankAccountId={account.id} onOpen={setReviewBatch} />
      <ReconciliationSummary bankAccountId={account.id} />

      <Tabs value={tab} onValueChange={(value) => update("aba", value)} className="space-y-4">
        <TabsList aria-label="Situação das linhas do extrato">
          <TabsTrigger value="conciliar">A conciliar</TabsTrigger>
          <TabsTrigger value="conciliadas">Conciliadas</TabsTrigger>
          <TabsTrigger value="ignoradas">Ignoradas</TabsTrigger>
          <TabsTrigger value="regras">Regras</TabsTrigger>
        </TabsList>
        <TabsContent value="conciliar">
          <ReconciliationList key={`${account.id}-pendente`} bankAccountId={account.id} status="pendente" accounts={list} {...(canImport ? { onImport: () => setUploadOpen(true) } : {})} />
        </TabsContent>
        <TabsContent value="conciliadas">
          <ReconciliationList key={`${account.id}-conciliada`} bankAccountId={account.id} status="conciliada" accounts={list} />
        </TabsContent>
        <TabsContent value="ignoradas">
          <ReconciliationList key={`${account.id}-ignorada`} bankAccountId={account.id} status="ignorada" accounts={list} />
        </TabsContent>
        <TabsContent value="regras">
          <RulesPanel accounts={list} />
        </TabsContent>
      </Tabs>

      {canImport ? (
        <StatementUpload
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          bankAccountId={account.id}
          bankAccountName={account.name}
          onImported={() => update("aba", "conciliar")}
          onPdfDraft={setReviewBatch}
        />
      ) : null}
    </div>
  );
}
