import { Activity, Bot, Clock3, Coins, FileImage, Headphones, MessageSquareReply, ThumbsUp, UserRoundCheck } from "lucide-react";

import { EmptyState } from "@/components/common/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { SofiaObservabilitySnapshot } from "@/services/observability.service";

export function SofiaObservabilityPanel({ snapshot, loading }: { snapshot: SofiaObservabilitySnapshot | null | undefined; loading: boolean }) {
  if (loading) return <EmptyState icon={Bot} title="Carregando telemetria da Sofia" description="Agregando somente eventos reais desta empresa." />;
  if (!snapshot) return <EmptyState icon={Bot} title="Telemetria da Sofia indisponível" description="Não foi possível consultar o backend de observabilidade." />;
  const automationRate = snapshot.conversations.inbound > 0 ? Math.min(100, Math.round((snapshot.conversations.answered / snapshot.conversations.inbound) * 100)) : null;
  const executionSuccess = snapshot.executions.total > 0 ? Math.round((snapshot.executions.completed / snapshot.executions.total) * 100) : null;
  const multimodalProviders = snapshot.multimodal.providers ?? [];

  return <div className="space-y-4">
    <RuntimeReadinessCard runtime={snapshot.runtime} />
    {!snapshot.hasData ? <EmptyState icon={Bot} title="Ainda não há eventos da Sofia" description="O painel será preenchido após conversas, transferências ou execuções reais. Nenhum número é simulado." /> : <>
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
      <Metric title="Conversas recebidas" value={snapshot.conversations.inbound} icon={MessageSquareReply} detail={`${snapshot.conversations.answered} respostas concluídas`} />
      <Metric title="Cobertura automática" value={automationRate === null ? "—" : `${automationRate}%`} icon={Bot} detail="Respostas ÷ mensagens recebidas" />
      <Metric title="Transferências humanas" value={snapshot.handoffs.total} icon={UserRoundCheck} detail={`${snapshot.handoffs.pending} aguardando atendimento`} />
      <Metric title="Latência média" value={snapshot.conversations.averageLatencyMs === null ? "—" : `${snapshot.conversations.averageLatencyMs} ms`} icon={Clock3} detail="Somente eventos com latência registrada" />
      <Metric title="Qualidade avaliada" value={snapshot.quality.positiveRate === null ? "—" : `${snapshot.quality.positiveRate}%`} icon={ThumbsUp} detail={snapshot.quality.total === 0 ? "A equipe ainda não avaliou respostas" : `${snapshot.quality.positive} de ${snapshot.quality.total} avaliações positivas`} />
    </div>
    <div className="grid gap-4 lg:grid-cols-3">
      <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Headphones className="h-4 w-4" />Multimodal</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><Row label="Áudios analisados" value={snapshot.multimodal.audio} /><Row label="Imagens analisadas" value={snapshot.multimodal.images} /><Row label="Documentos analisados" value={snapshot.multimodal.documents} /><Row label="Falhas de interpretação" value={snapshot.multimodal.failures} danger={snapshot.multimodal.failures > 0} /><Row label="Latência média" value={snapshot.multimodal.averageLatencyMs == null ? "—" : `${snapshot.multimodal.averageLatencyMs} ms`} /></CardContent></Card>
      <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Bot className="h-4 w-4" />Agentes</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><Row label="Execuções" value={snapshot.executions.total} /><Row label="Concluídas" value={snapshot.executions.completed} /><Row label="Falhas" value={snapshot.executions.failed} danger={snapshot.executions.failed > 0} /><Row label="Taxa de sucesso" value={executionSuccess === null ? "—" : `${executionSuccess}%`} /></CardContent></Card>
      <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Coins className="h-4 w-4" />Consumo e ferramentas</CardTitle></CardHeader><CardContent className="space-y-3 text-sm"><Row label="Tokens de entrada" value={snapshot.costs.inputTokens.toLocaleString('pt-BR')} /><Row label="Tokens de saída" value={snapshot.costs.outputTokens.toLocaleString('pt-BR')} /><Row label="Total de tokens" value={snapshot.costs.totalTokens.toLocaleString('pt-BR')} /><Row label="Operações de ferramentas" value={snapshot.costs.toolOperations} /><Row label="Falhas de ferramenta" value={snapshot.costs.toolFailures} danger={snapshot.costs.toolFailures > 0} /><div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">{costDescription(snapshot.costs)}</div></CardContent></Card>
    </div>
    <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><FileImage className="h-4 w-4" />Provedores e modelos</CardTitle></CardHeader><CardContent>{snapshot.executions.providers.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma execução de agente registrou provedor e modelo no período.</p> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-2">Provedor</th><th>Modelo</th><th>Execuções</th><th>Falhas</th><th>Latência média</th></tr></thead><tbody>{snapshot.executions.providers.map((item) => <tr key={`${item.provider}:${item.model}`} className="border-b last:border-0"><td className="py-2"><Badge variant="outline">{item.provider}</Badge></td><td>{item.model}</td><td>{item.executions}</td><td>{item.failures}</td><td>{item.averageDurationMs === null ? "—" : `${item.averageDurationMs} ms`}</td></tr>)}</tbody></table></div>}</CardContent></Card>
    <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Headphones className="h-4 w-4" />Provedores multimodais</CardTitle></CardHeader><CardContent>{multimodalProviders.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma análise multimodal registrada no período.</p> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-2">Provedor</th><th>Modalidade</th><th>Análises</th><th>Falhas</th><th>Latência média</th></tr></thead><tbody>{multimodalProviders.map((item) => <tr key={`${item.provider}:${item.modality}`} className="border-b last:border-0"><td className="py-2"><Badge variant="outline">{item.provider}</Badge></td><td>{modalityLabel(item.modality)}</td><td>{item.analyses}</td><td className={item.failures > 0 ? "text-destructive" : undefined}>{item.failures}</td><td>{item.averageLatencyMs === null ? "—" : `${item.averageLatencyMs} ms`}</td></tr>)}</tbody></table></div>}</CardContent></Card>
    <div className="grid gap-4 lg:grid-cols-2">
      <CostBreakdownCard title="Consumo por canal" empty="Nenhum canal registrou consumo no período." rows={snapshot.costs.byChannel.map((item) => ({ key: item.channel, label: channelLabel(item.channel), tokens: item.totalTokens, cost: item.reportedCostUsdMicros, status: item.costStatus }))} />
      <CostBreakdownCard title="Consumo por usuário" empty="Nenhum usuário registrou execução de IA no período." rows={snapshot.costs.byUser.map((item) => ({ key: item.actorId, label: item.actorName, tokens: item.totalTokens, cost: item.reportedCostUsdMicros, status: item.costStatus }))} />
    </div>
    </>}
  </div>;
}

function RuntimeReadinessCard({ runtime }: { runtime: SofiaObservabilitySnapshot['runtime'] }) {
  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2 text-base"><Activity className="h-4 w-4" />Capacidades da Sofia agora</CardTitle>
      <p className="text-xs text-muted-foreground">Configuração e saúde verificadas sem exibir chaves, URLs internas ou outros segredos.</p>
    </CardHeader>
    <CardContent>
      <div className="grid gap-3 sm:grid-cols-2">
        {runtime.capabilities.map((capability) => <div key={capability.id} className="rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">{capabilityLabel(capability.id)}</span>
            <Badge variant={capability.status === 'unavailable' ? 'destructive' : 'outline'}>{capabilityStatusLabel(capability.status)}</Badge>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{capability.providers.length > 0 ? capability.providers.map(providerLabel).join(' → ') : 'Nenhum provedor disponível'}</p>
        </div>)}
      </div>
    </CardContent>
  </Card>;
}

function Metric({ title, value, icon: Icon, detail }: { title: string; value: string | number; icon: typeof Bot; detail: string }) { return <Card><CardContent className="p-4"><div className="flex items-center justify-between"><p className="text-xs text-muted-foreground">{title}</p><Icon className="h-4 w-4 text-primary" /></div><p className="mt-1 text-2xl font-semibold">{value}</p><p className="mt-1 text-xs text-muted-foreground">{detail}</p></CardContent></Card>; }
function Row({ label, value, danger = false }: { label: string; value: string | number; danger?: boolean }) { return <div className="flex items-center justify-between"><span className="text-muted-foreground">{label}</span><span className={danger ? "font-medium text-destructive" : "font-medium"}>{value}</span></div>; }
function CostBreakdownCard({ title, empty, rows }: { title: string; empty: string; rows: Array<{ key: string; label: string; tokens: number; cost: number; status: SofiaObservabilitySnapshot['costs']['llmCostStatus'] }> }) { return <Card><CardHeader><CardTitle className="text-base">{title}</CardTitle></CardHeader><CardContent>{rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left text-muted-foreground"><th className="py-2">Origem</th><th>Tokens</th><th>Custo informado</th></tr></thead><tbody>{rows.map((row) => <tr key={row.key} className="border-b last:border-0"><td className="py-2 font-medium">{row.label}</td><td>{row.tokens.toLocaleString('pt-BR')}</td><td>{breakdownCost(row.cost, row.status)}</td></tr>)}</tbody></table></div>}</CardContent></Card>; }
function modalityLabel(value: string): string { if (value === "audio") return "Áudio"; if (value === "image") return "Imagem"; if (value === "document") return "Documento"; return value; }
function channelLabel(value: string): string { if (value === 'meta_whatsapp') return 'WhatsApp oficial'; if (value === 'evolution') return 'WhatsApp por QR Code'; if (value === 'web') return 'Chat do painel'; if (value === 'unknown') return 'Canal não informado'; return value; }
function capabilityLabel(value: SofiaObservabilitySnapshot['runtime']['capabilities'][number]['id']): string { if (value === 'llm') return 'Conversar (DeepSeek/Ollama)'; return 'Base de conhecimento'; }
function capabilityStatusLabel(value: SofiaObservabilitySnapshot['runtime']['capabilities'][number]['status']): string { if (value === 'operational') return 'Operacional'; if (value === 'configured') return 'Configurado'; if (value === 'disabled') return 'Desativado'; return 'Indisponível'; }
function providerLabel(value: string): string { if (value === 'deepseek') return 'DeepSeek'; if (value === 'ollama') return 'Ollama'; if (value === 'ollama_cloud') return 'Ollama Cloud'; if (value === 'qdrant') return 'Qdrant'; if (value === 'ollama-embeddings') return 'Embeddings Ollama'; return value; }
function costDescription(costs: SofiaObservabilitySnapshot['costs']): string { if (costs.llmCostStatus === 'not_reported_by_provider') return 'Custo monetário não informado pelos provedores neste período. O DZ23 não estima valores.'; const value = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(costs.reportedCostUsdMicros / 1_000_000); return costs.llmCostStatus === 'provider_reported_partial' ? `${value} informado pelos provedores que oferecem custo; o total é parcial.` : `${value} informado diretamente pelos provedores.`; }
function breakdownCost(value: number, status: SofiaObservabilitySnapshot['costs']['llmCostStatus']): string { if (status === 'not_reported_by_provider') return 'Não informado'; const formatted = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value / 1_000_000); return status === 'provider_reported_partial' ? `${formatted} (parcial)` : formatted; }
