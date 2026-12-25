import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AlertCircle, ArrowRight, Bot, CheckCircle2, Clock3, FilterX, History, Lightbulb, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { Link } from "react-router";

import { EmptyState } from "@/components/common/EmptyState";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { usePageTitle } from "@/hooks/usePageTitle";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { operationalIntelligenceService, type NextBestAction, type TimelineEvent } from "@/services/operational-intelligence.service";

const actionLabel: Record<TimelineEvent["action"], string> = {
  created: "Criado", updated: "Atualizado", deleted: "Excluído", completed: "Concluído", failed: "Falhou", denied: "Negado", cancelled: "Cancelado", expired: "Expirado", pending_approval: "Aguardando aprovação", approved: "Aprovado", running: "Em execução",
  "document.upload_reserved": "Envio reservado", "document.upload_url_issued": "Envio liberado", "document.created": "Criado", "document.share_created": "Compartilhado", "document.share_revoked": "Compartilhamento revogado", "document.share_accessed": "Acessado",
  "envelope.created": "Envelope criado", "envelope.updated": "Envelope atualizado", "participant.added": "Signatário adicionado", "participant.removed": "Signatário removido", "envelope.activated": "Enviado para assinatura", "envelope.cancelled": "Cancelado", "participant.viewed": "Visualizado", "signature.completed": "Assinado", "signature.declined": "Recusado", "signature.denied": "Negado",
  "device.registered": "Cadastrado", "geofence.created": "Cerca criada", "event.ingested": "Evento recebido", "trip.recorded": "Viagem registrada", "command.requested": "Comando solicitado", "message.sent": "Enviada", "message.received": "Recebida",
  // F2-I2: vendas (C4) e funil (C7) na linha do tempo (F2-H6).
  "sales.created": "Venda criada", "sales.status_changed": "Situação da venda alterada",
  "opportunity.created": "Oportunidade criada", "opportunity.stage_changed": "Etapa da oportunidade alterada",
};
// F2-I2: clientes, produtos, negócios e contratos antigos saíram da linha do tempo; entram vendas e funil.
const resourceLabel: Record<string, string> = { sales: "Venda", opportunities: "Oportunidade", tasks: "Tarefa", finance: "Financeiro", documents: "Documento", signing: "Assinatura", conversations: "Conversas", whatsapp: "Mensagem", calendar: "Agenda", inventory: "Estoque", "sofia-actions": "Sofia" };
const directionLabel: Record<NonNullable<TimelineEvent["direction"]>, string> = { receber: "A receber", pagar: "A pagar" };
const timelineResources = Object.entries(resourceLabel).sort(([, left], [, right]) => left.localeCompare(right, "pt-BR"));
const priorityLabel: Record<NextBestAction["priority"], string> = { critical: "Crítica", high: "Alta", medium: "Média" };

export function OperationalIntelligencePage() {
  const companyZone = useCompanyZone();
  usePageTitle("Inteligência Operacional");
  const [resource, setResource] = useState("all");
  const [recordDraft, setRecordDraft] = useState("");
  const [recordId, setRecordId] = useState("");
  const timelineFilter = { ...(resource !== "all" ? { resource } : {}), ...(recordId ? { recordId } : {}) };
  const actionsQuery = useQuery({ queryKey: ["next-best-actions"], queryFn: () => operationalIntelligenceService.nextBestActions(), refetchInterval: 30_000 });
  const timelineQuery = useQuery({ queryKey: ["universal-timeline", resource, recordId], queryFn: () => operationalIntelligenceService.timeline(100, timelineFilter), refetchInterval: 30_000 });
  const failed = actionsQuery.error ?? timelineQuery.error;

  const refresh = () => { void actionsQuery.refetch(); void timelineQuery.refetch(); };
  return (
    <div className="space-y-6 p-4 md:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div><div className="flex items-center gap-2"><Lightbulb className="h-6 w-6 text-primary" /><h1 className="text-2xl font-semibold tracking-tight">Inteligência Operacional</h1></div><p className="mt-1 text-sm text-muted-foreground">Prioridades explicáveis e histórico unificado da empresa, calculados com dados reais.</p></div>
        <Button variant="outline" onClick={refresh} disabled={actionsQuery.isFetching || timelineQuery.isFetching}><RefreshCw className={`mr-2 h-4 w-4 ${actionsQuery.isFetching || timelineQuery.isFetching ? "animate-spin" : ""}`} />Atualizar</Button>
      </header>

      {failed ? <Alert variant="destructive"><AlertCircle className="h-4 w-4" /><AlertTitle>Inteligência indisponível</AlertTitle><AlertDescription>{friendlyMessage(failed)} Nenhuma recomendação será simulada.</AlertDescription></Alert> : null}

      <section aria-labelledby="next-best-action-title">
        <div className="mb-3 flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-primary" /><h2 id="next-best-action-title" className="text-lg font-semibold">Próxima melhor ação</h2></div>
        {!actionsQuery.isLoading && !failed && (actionsQuery.data?.length ?? 0) === 0 ? <EmptyState icon={CheckCircle2} title="Operação em dia" description="Não há pendências objetivas nos dados atuais." /> : <div className="grid gap-3 lg:grid-cols-2">{actionsQuery.data?.map((item) => <Card key={item.id}><CardHeader className="pb-2"><div className="flex items-start justify-between gap-3"><CardTitle className="text-base">{item.title}</CardTitle><Badge variant={item.priority === "critical" ? "destructive" : "secondary"}>{priorityLabel[item.priority]}</Badge></div></CardHeader><CardContent><p className="text-sm text-muted-foreground">{item.explanation}</p><div className="mt-4 flex items-center justify-between gap-3">{item.requiresApproval ? <span className="text-xs text-amber-700">Exige confirmação humana</span> : <span className="text-xs text-muted-foreground">Ação assistida</span>}<Button asChild size="sm"><Link to={item.href}>Resolver<ArrowRight className="ml-2 h-4 w-4" /></Link></Button></div></CardContent></Card>)}</div>}
      </section>

      <section aria-labelledby="timeline-title">
        <div className="mb-3 flex items-center gap-2"><History className="h-5 w-5 text-primary" /><h2 id="timeline-title" className="text-lg font-semibold">Linha do tempo universal</h2></div>
        <Card className="mb-3">
          <CardContent className="grid gap-3 p-4 md:grid-cols-[minmax(180px,0.7fr)_minmax(240px,1.3fr)_auto]">
            <Select value={resource} onValueChange={(value) => { setResource(value); setRecordDraft(""); setRecordId(""); }}>
              <SelectTrigger aria-label="Tipo de registro"><SelectValue placeholder="Todos os tipos" /></SelectTrigger>
              <SelectContent><SelectItem value="all">Todos os tipos</SelectItem>{timelineResources.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
            </Select>
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); setRecordId(recordDraft.trim()); }}>
              <Input aria-label="Identificador do registro" value={recordDraft} onChange={(event) => setRecordDraft(event.target.value)} placeholder={resource === "all" ? "ID do registro (opcional)" : `ID de ${resourceLabel[resource] ?? "registro"}`} maxLength={160} />
              <Button type="submit" variant="outline" disabled={recordDraft.trim() === recordId}><Search className="h-4 w-4" /><span className="sr-only">Filtrar linha do tempo</span></Button>
            </form>
            <Button type="button" variant="ghost" disabled={resource === "all" && !recordId && !recordDraft} onClick={() => { setResource("all"); setRecordDraft(""); setRecordId(""); }}><FilterX className="mr-2 h-4 w-4" />Limpar filtros</Button>
          </CardContent>
        </Card>
        <Card><CardContent className="max-h-[min(60vh,720px)] overflow-y-auto p-0">{!timelineQuery.isLoading && !failed && (timelineQuery.data?.length ?? 0) === 0 ? <div className="p-6"><EmptyState icon={History} title="Nenhuma atividade registrada" description={resource !== "all" || recordId ? "Nenhum evento corresponde aos filtros desta empresa." : "Novas ações dos módulos aparecerão aqui automaticamente."} /></div> : <ol className="divide-y">{timelineQuery.data?.map((event) => <li key={event.id} className="flex gap-3 p-4"><div className="mt-0.5 rounded-full bg-muted p-2">{event.source === "sofia" ? <Bot className="h-4 w-4" /> : <Clock3 className="h-4 w-4" />}</div><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-medium">{event.title}</p><Badge variant="outline">{resourceLabel[event.resource] ?? event.resource}</Badge><Badge variant="secondary">{actionLabel[event.action] ?? event.action}</Badge>{event.direction ? <Badge variant="outline">{directionLabel[event.direction]}</Badge> : null}</div>{event.status ? <p className="mt-1 text-xs text-muted-foreground">Status: {event.status}</p> : null}<p className="mt-1 truncate text-xs text-muted-foreground" title={event.recordId}>Registro: {event.recordId}</p><time className="mt-1 block text-xs text-muted-foreground" dateTime={event.occurredAt}>{formatInstant(event.occurredAt, companyZone, "curto")}</time></div></li>)}</ol>}</CardContent></Card>
      </section>
    </div>
  );
}
