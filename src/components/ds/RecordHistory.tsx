import { useCompanyZone } from "@/contexts/company-zone";
import { useQuery } from "@tanstack/react-query";

import { ScreenState } from "@/components/ds/ScreenState";
import { recordHistorySentence } from "@/features/audit/audit-details";
import { auditSubject, formatAuditDateTime, formatRelativeTime } from "@/features/audit/audit-format";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { useTenant } from "@/hooks/useTenant";
import { ApiError } from "@/lib/http/ApiError";
import { AuditApiClient } from "@/services/audit.service";

export interface RecordHistoryProps {
  /** Recurso do cadastro na trilha, o mesmo da rota (ex.: `contacts`, `products`, `finance`). */
  resource: string;
  recordId: string;
  /** Relógio para o "há 2 h" (testes). */
  now?: Date;
}

/**
 * F1-D4 — aba "Histórico" de um registro: quem fez o quê e quando, a partir da trilha de auditoria
 * (F1-D3: `GET /api/audit/records/:resource/:recordId`, basta poder ver o registro). Ex.: "Ana alterou Valor de
 * R$ 100,00 para R$ 120,00 · há 2 h". Sem permissão, explica e não mostra nada do registro.
 */
export function RecordHistory({ resource, recordId, now }: RecordHistoryProps) {
  const companyZone = useCompanyZone();
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const historyQuery = useQuery({
    queryKey: ["audit", companyId, "record", resource, recordId],
    queryFn: () => AuditApiClient.recordHistory(resource, recordId),
  });
  const { nameOf, ready } = useAuditActorNames(historyQuery.isSuccess && historyQuery.data.length > 0);

  if (historyQuery.isPending || (historyQuery.isSuccess && !ready)) {
    return <ScreenState kind="loading" title="Carregando o histórico…" />;
  }
  if (historyQuery.isError) {
    const forbidden = historyQuery.error instanceof ApiError && historyQuery.error.code === "forbidden";
    return forbidden ? (
      <ScreenState
        kind="forbidden"
        headingLevel="h2"
        title="Sem permissão para ver o histórico"
        description="O seu perfil não inclui a auditoria. Peça a quem administra a empresa para liberar em Configurações › Usuários e perfis."
      />
    ) : (
      <ScreenState
        kind="error"
        headingLevel="h2"
        title="Não foi possível carregar o histórico"
        description="O servidor não respondeu. Confira a internet e tente de novo."
        action={{ label: "Tentar de novo", onClick: () => void historyQuery.refetch() }}
      />
    );
  }

  const events = historyQuery.data;
  if (events.length === 0) {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhuma alteração registrada ainda"
        description="Quando alguém criar, alterar ou excluir este registro, aparece aqui quem fez e quando."
      />
    );
  }

  return (
    <ol aria-label="Histórico do registro" className="space-y-3">
      {events.map((event) => (
        <li key={event.id} className="rounded-lg border border-border bg-card p-3 text-sm text-foreground">
          {recordHistorySentence(event, auditSubject(event, nameOf(event)), companyZone)}
          {" · "}
          <time dateTime={event.occurredAt} title={formatAuditDateTime(event.occurredAt, companyZone)} className="text-muted-foreground">
            {formatRelativeTime(event.occurredAt, companyZone, now)}
          </time>
        </li>
      ))}
    </ol>
  );
}
