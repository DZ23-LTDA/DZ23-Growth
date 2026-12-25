import { ArrowRight, BarChart3 } from "lucide-react";
import { useId, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { ApiError } from "@/lib/http/ApiError";

import type { ReportLibraryItem } from "./api";
import { useReportLibrary } from "./hooks";
import { ReportViewerWithViews } from "./SaveViewPanel";

/** Telas que já existem e mostram o relatório (sem duplicar): DRE e Fluxo no Financeiro, vendas do caixa no Caixa. */
const FINANCE_PAGE = "/dashboard/fluxo-e-dre";
const CASH_REPORT_PATH = "/dashboard/caixa?aba=avancado";
const OPEN_ELSEWHERE: Readonly<Record<string, string>> = {
  dre_gerencial: `${FINANCE_PAGE}?aba=dre`,
  fluxo_caixa: `${FINANCE_PAGE}?aba=fluxo`,
};

const DESCRIPTIONS: Readonly<Record<string, string>> = {
  dre_gerencial: "Receitas, custos e despesas por mês, com a conferência do razão.",
  fluxo_caixa: "O que entrou, o que saiu e o que ainda vai acontecer, por dia ou por mês.",
  indicadores: "Prazos médios, margem e outros indicadores, cada um com a sua definição.",
  vendas: "Vendas confirmadas e do caixa, por canal, dia, vendedor, cliente ou item.",
  compras: "Entradas de mercadoria por fornecedor, produto ou mês.",
  estoque: "Posição de estoque por depósito, com giro e itens parados.",
  movimentacoes_estoque: "Entradas, saídas e ajustes de estoque no período, com a quantidade de cada movimento.",
  cmv: "Custo das mercadorias vendidas por produto, origem ou mês.",
  contratos: "Contratos recorrentes: receita prevista e situação.",
  resumo_operacional: "Todos os números da Visão geral numa tabela só.",
  contas_do_periodo: "Contas a receber e a pagar do período, uma a uma, com a situação e o vencimento.",
  oportunidades: "Todas as oportunidades dos funis, com contato, valor e etapa.",
  tarefas: "Todas as tarefas, com responsável, prioridade, situação e prazo.",
  catalogo_itens: "Todos os produtos e serviços do catálogo, com preço e situação.",
  atendimentos: "Todas as conversas do atendimento, com prioridade, situação e responsável.",
  vendas_do_caixa: "Cada venda do caixa, com a quantidade de itens, o total e o vendedor.",
};

interface Domain { id: string; title: string; keys: readonly string[] }
const DOMAINS: readonly Domain[] = [
  { id: "financeiro", title: "Financeiro", keys: ["dre_gerencial", "fluxo_caixa", "contas_do_periodo"] },
  { id: "vendas", title: "Vendas", keys: ["vendas", "vendas_do_caixa", "oportunidades", "indicadores"] },
  { id: "compras", title: "Compras", keys: ["compras"] },
  { id: "estoque", title: "Estoque", keys: ["estoque", "movimentacoes_estoque"] },
  { id: "cmv", title: "CMV", keys: ["cmv"] },
  { id: "contratos", title: "Contratos", keys: ["contratos"] },
  { id: "dia-a-dia", title: "Dia a dia", keys: ["resumo_operacional", "tarefas", "catalogo_itens", "atendimentos"] },
];

function ReportCard({ item, href, onOpen }: { item: ReportLibraryItem; href?: string; onOpen: (key: string) => void }) {
  const description = DESCRIPTIONS[item.key];
  return (
    <li className="flex min-w-0 flex-col justify-between gap-3 rounded-lg border bg-card p-4">
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-semibold text-foreground"><BarChart3 aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />{item.title}</p>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      {href ? (
        <Button asChild variant="outline" className="h-11 w-full justify-between sm:w-auto">
          <Link to={href} aria-label={`Abrir ${item.title}`}>Abrir<ArrowRight aria-hidden="true" className="ml-2 h-4 w-4" /></Link>
        </Button>
      ) : (
        <Button type="button" variant="outline" className="h-11 w-full justify-between sm:w-auto" aria-label={`Abrir ${item.title}`} onClick={() => onOpen(item.key)}>
          Abrir<ArrowRight aria-hidden="true" className="ml-2 h-4 w-4" />
        </Button>
      )}
    </li>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-base font-semibold text-foreground">{title}</h2>
      <ul data-testid="biblioteca-grade" className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{children}</ul>
    </section>
  );
}

/**
 * Biblioteca de relatórios (REQ-F6-001): cartões por domínio, só com a lista que o SERVIDOR devolveu (módulo ligado na empresa +
 * acesso da fonte, DEC-63). A tela não decide por ramo nem por perfil: repete a lista. DRE e Fluxo abrem a tela do Financeiro que
 * já existe; o relatório do caixa abre o painel da aba Avançado do Caixa; os demais abrem o visualizador.
 */
export function ReportLibrary({ onOpen }: { onOpen: (key: string) => void }) {
  const library = useReportLibrary();
  const { can } = useAccess();
  const modules = useEffectiveModuleActiveMap();
  const cashReport = modules.pos === true && can("pos");

  if (library.isError) {
    const forbidden = library.error instanceof ApiError && library.error.httpStatus === 403;
    return forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a biblioteca de relatórios" description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void library.refetch() }} />;
  }
  if (!library.data) {
    return <div role="status" aria-busy="true" aria-label="Carregando a biblioteca" className="space-y-2"><span className="sr-only">Carregando…</span><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>;
  }

  const items = library.data;
  const known = new Set(DOMAINS.flatMap((domain) => domain.keys));
  const others = items.filter((item) => !known.has(item.key));
  const groups = DOMAINS.map((domain) => ({ domain, items: domain.keys.flatMap((key) => items.filter((item) => item.key === key)) }))
    .filter((group) => group.items.length > 0 || (group.domain.id === "vendas" && cashReport));

  if (groups.length === 0 && others.length === 0) {
    return <ScreenState kind="empty" headingLevel="h2" title="Nenhum relatório disponível para o seu perfil" description="Peça acesso a quem administra a empresa ou ligue o módulo do relatório que você precisa." />;
  }

  return (
    <div className="space-y-6">
      {groups.map(({ domain, items: groupItems }) => (
        <Group key={domain.id} title={domain.title}>
          {groupItems.map((item) => <ReportCard key={item.key} item={item} {...(OPEN_ELSEWHERE[item.key] ? { href: OPEN_ELSEWHERE[item.key] } : {})} onOpen={onOpen} />)}
          {domain.id === "vendas" && cashReport ? <ReportCard item={{ key: "caixa_vendas", title: "Vendas do caixa", module: "pos" }} href={CASH_REPORT_PATH} onOpen={onOpen} /> : null}
        </Group>
      ))}
      {others.length > 0 ? <Group title="Outros relatórios">{others.map((item) => <ReportCard key={item.key} item={item} onOpen={onOpen} />)}</Group> : null}
    </div>
  );
}

const REPORT_PARAM = "relatorio";

/** Aba "Biblioteca": a lista de cartões ou, com `?relatorio=<chave>` no endereço, o visualizador do relatório escolhido. */
export function ReportLibraryTab() {
  const [params, setParams] = useSearchParams();
  const selected = params.get(REPORT_PARAM);
  const open = (key: string | null) => setParams((current) => {
    const next = new URLSearchParams(current);
    if (key) next.set(REPORT_PARAM, key); else next.delete(REPORT_PARAM);
    return next;
  });
  return selected ? <ReportViewerWithViews key={selected} reportKey={selected} onBack={() => open(null)} /> : <ReportLibrary onOpen={open} />;
}
