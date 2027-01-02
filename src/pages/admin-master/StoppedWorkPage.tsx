import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCompanyZone } from "@/contexts/company-zone";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { usePageTitle } from "@/hooks/usePageTitle";
import { ApiError } from "@/lib/http/ApiError";
import { formatInstant, type InstantZone } from "@/lib/instante";
import type { PlatformStoppedItem, PlatformStoppedQueue, PlatformStoppedQueueName, PlatformStoppedRetry } from "@/types/platform-admin";

const QUERY_KEY = ["admin-master", "stopped"];
const PAGE_SIZE = 20;
const repo = getPlatformAdminRepository();

/** Nome da fila e o que fazer. Fila que não repete diz por quê. */
const QUEUES: Record<PlatformStoppedQueueName, { title: string; help: string }> = {
  avisos_da_stripe: { title: "Avisos da Stripe", help: "Repetir lê o aviso de novo na Stripe e conclui uma vez só. A Stripe guarda o aviso por 30 dias. Se for de outro produto, não há o que fazer. Pagamento sem acesso fica na Visão geral." },
  notas_em_duvida: { title: "Notas em dúvida", help: "Não sabemos se a autoridade recebeu a nota. Repetir pergunta de novo; nunca envia a nota outra vez." },
  arquivos_fiscais: { title: "Arquivos de notas", help: "O arquivo da nota não chegou depois de várias tentativas. Repetir busca de novo." },
  devolucoes_de_cota: { title: "Devoluções de cota de notas", help: "A nota não saiu e a cota ainda não voltou para a empresa. Repetir devolve uma vez só." },
  relatorios: { title: "Relatórios", help: "O relatório pedido pela empresa falhou. Repetir gera o mesmo pedido." },
  apagamentos: { title: "Pedidos para apagar dados", help: "Parte dos dados ainda não foi apagada. Repetir continua de onde parou." },
  assinaturas_desconhecidas: { title: "Assinaturas que a Stripe não conhece", help: "Não se repete aqui: a Stripe diz que esta assinatura não existe. O código do item é o dela: confira no painel da Stripe se foi apagada ou se é de outra conta. As outras assinaturas da empresa seguem normais. Sai daqui 30 dias depois da última conferência sem resposta." },
  avisos_de_pagamento: { title: "Avisos de pagamento das empresas", help: "Não se repete aqui: o sistema pergunta ao provedor de tempos em tempos, e o provedor reenvia o aviso." },
  pacotes_fiscais: { title: "Pacotes de notas para o contador", help: "Não se repete aqui: o registro é final. A empresa pede outro pacote." },
  vendas_do_caixa: { title: "Vendas do caixa", help: "Não se repete aqui: o caixa tenta de novo na próxima venda e no fechamento." },
  mensagens: { title: "Mensagens do atendimento", help: "Não se repete aqui: a mensagem pode ter saído. A empresa reenvia pela conversa." },
  cobrancas: { title: "Mensagens de cobrança", help: "Não se repete aqui: a mensagem pode ter saído. A empresa decide pela tela de cobranças." },
  emails: { title: "E-mails", help: "Não se repete aqui: o e-mail pode ter saído, e repetir mandaria dois." },
  redefinicoes_de_senha: { title: "Links de senha e códigos", help: "Não se repete aqui: o link venceu. A pessoa pede outro." },
};

/** O que a repetição deu, em palavras. Código sem frase aparece como código. */
const OUTCOMES: Record<string, string> = {
  requeued: "voltou para a fila",
  requested: "foi pedida e ainda não terminou; se continuar aqui, repita",
  processed: "concluído",
  STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION: "a Stripe não ligou este pagamento a uma assinatura do DZ23",
  STRIPE_EVENT_NOT_AVAILABLE: "a Stripe não tem mais este aviso",
  STRIPE_EVENT_OTHER_VERSION: "o aviso é de uma versão antiga; reenvie pelo painel da Stripe",
  STRIPE_EVENT_MISMATCH: "a Stripe respondeu com outro aviso",
  STRIPE_EVENT_READ_FAILED: "a Stripe não respondeu; tente daqui a pouco",
  STRIPE_EVENT_READER_UNAVAILABLE: "a ligação com a Stripe não está configurada no servidor",
  STRIPE_WEBHOOK_EVENT_IN_PROGRESS: "já está sendo processado",
  PLATFORM_STOPPED_WORK_NOT_FOUND: "este item não está mais parado",
};
const outcomeText = (code: string) => OUTCOMES[code] ?? `não concluiu (código ${code})`;

/** Um lugar só para o que parou nas filas do sistema. Nenhum dado de cliente: só códigos, datas e a empresa. */
export function StoppedWorkPage() {
  usePageTitle("Admin Master - O que parou");
  const queues = useQuery({ queryKey: [...QUERY_KEY, "all"], queryFn: () => repo.listStoppedWork({ page: 1, pageSize: PAGE_SIZE }) });
  const stopped = queues.data?.filter((queue) => queue.total > 0) ?? [];
  const empty = queues.data?.filter((queue) => queue.total === 0) ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">O que parou</h1>
          <p className="text-sm text-muted-foreground">Tudo o que ficou sem terminar nas filas do sistema, do mais antigo para o mais novo.</p>
        </div>
        <Button variant="outline" className="min-h-11" disabled={queues.isFetching} onClick={() => void queues.refetch()}>
          <RefreshCw aria-hidden="true" className="mr-2 h-4 w-4" />Atualizar
        </Button>
      </div>
      {queues.isError ? (
        <Alert variant="destructive"><AlertDescription>Não foi possível carregar o que parou. Use Atualizar. Se continuar, fale com quem cuida do servidor.</AlertDescription></Alert>
      ) : null}
      {queues.isLoading ? <div role="status" aria-label="Carregando"><Skeleton className="h-40 w-full" /></div> : null}
      {queues.data && stopped.length === 0 ? <Alert><AlertDescription>Nada parado agora.</AlertDescription></Alert> : null}
      {stopped.map((queue) => <QueueCard key={queue.queue} first={queue} />)}
      {empty.length > 0 ? <p className="text-xs text-muted-foreground">Sem nada parado: {empty.map((queue) => QUEUES[queue.queue].title).join(", ")}.</p> : null}
    </div>
  );
}

function QueueCard({ first }: { first: PlatformStoppedQueue }) {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const other = useQuery({
    queryKey: [...QUERY_KEY, first.queue, page],
    queryFn: () => repo.listStoppedWork({ queue: first.queue, page, pageSize: PAGE_SIZE }),
    enabled: page > 1,
  });
  const queue = page === 1 ? first : other.data?.[0];
  const pages = Math.max(1, Math.ceil(first.total / PAGE_SIZE));
  const { title, help } = QUEUES[first.queue];

  async function retry(item: PlatformStoppedItem) {
    setRetrying(item.id);
    try {
      const result: PlatformStoppedRetry = await repo.retryStoppedWork(item.queue, item.id);
      const text = outcomeText(result.reason ?? result.status);
      setResults((current) => ({ ...current, [item.id]: text }));
      if (result.ok) toast.success(`Repetição: ${text}.`);
      else toast.message(`Tentamos de novo e continua parado: ${text}.`);
    } catch (error) {
      const text = outcomeText(String(ApiError.from(error).details?.serverCode ?? "SEM_RESPOSTA"));
      setResults((current) => ({ ...current, [item.id]: text }));
      toast.error(`A repetição não concluiu: ${text}.`);
    } finally {
      setRetrying(null);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title} ({first.total})</CardTitle>
        <CardDescription>{help}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {other.isError && page > 1 ? <Alert variant="destructive"><AlertDescription>Não foi possível carregar esta página. Volte e tente de novo.</AlertDescription></Alert> : null}
        <ul className="divide-y divide-border">
          {queue?.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <ItemFacts item={item} zone={zone} result={results[item.id]} />
              {first.retryable ? (
                <Button variant="outline" className="min-h-11" disabled={retrying !== null || item.waiting} aria-label={`Repetir ${title}, item ${item.id}`} onClick={() => void retry(item)}>
                  {retrying === item.id ? "Repetindo..." : item.waiting ? "Já está na vez" : "Repetir"}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        {pages > 1 ? (
          <nav aria-label={`Páginas de ${title}`} className="flex flex-wrap items-center gap-3">
            <Button variant="outline" className="min-h-11" disabled={page === 1} onClick={() => setPage(page - 1)}>Anterior</Button>
            <span className="text-sm">Página {page} de {pages}</span>
            <Button variant="outline" className="min-h-11" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima</Button>
          </nav>
        ) : null}
      </CardContent>
    </Card>
  );
}

function ItemFacts({ item, zone, result }: { item: PlatformStoppedItem; zone: InstantZone; result: string | undefined }) {
  return (
    <div className="min-w-0 text-sm">
      <p>Parado desde {formatInstant(item.stoppedAt, zone, "completo")}{item.attempts ? `, ${item.attempts} ${item.attempts === 1 ? "tentativa" : "tentativas"}` : ""}</p>
      <p className="break-all text-xs text-muted-foreground">
        Código do item: {item.id}{item.companyId ? ` · Empresa: ${item.companyId}` : ""}{item.reason ? ` · Motivo: ${item.reason}` : ""}
      </p>
      {result
        ? <p role="status" className="text-xs">Agora: {result}</p>
        : item.lastRetry
          ? <p className="text-xs text-muted-foreground">Última repetição em {formatInstant(item.lastRetry.at, zone, "completo")}: {outcomeText(item.lastRetry.outcome)}</p>
          : null}
    </div>
  );
}
