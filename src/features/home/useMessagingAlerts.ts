import { useQuery } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { AI_REQUESTS_PATH, aiRequestPath, type AiRequest, type AiRequestList } from "@/features/connection-actions/api";
import { useAiRequests } from "@/features/connection-actions/hooks";
import { FINANCE_SETTINGS_PATH } from "@/features/finance-settings/paths";
import { useReportsCompanyId } from "@/features/reports/hooks";
import type { ScheduleAlert, ScheduleAlertsState } from "@/features/reports/useScheduleAlerts";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

const QUIET = { skipGlobalErrorHandler: true } as const;
export const DUNNING_CONSENT_ROUTE = `${FINANCE_SETTINGS_PATH}?aba=regua`;
export const WEBHOOKS_ROUTE = "/dashboard/desenvolvedores";

interface ConsentAlertDto { id: string; deadline: string; daysLeft: number; withoutConsent: number }
interface PausedWebhookDto { id: string; name: string | null }

/** O que não é lista é resposta quebrada, nunca "nenhum aviso". */
async function readItems<T>(path: string): Promise<T[]> {
  const items = (await api.get<{ data?: { items?: unknown } }>(path, QUIET))?.data?.items;
  if (!Array.isArray(items)) throw new Error(`Resposta do servidor sem a lista de ${path}.`);
  return items as T[];
}

/** 403 aqui é "o plano não tem webhooks" ou "não é com você": não há destino para avisar. */
async function readPausedWebhooks(): Promise<PausedWebhookDto[]> {
  try {
    return await readItems<PausedWebhookDto>("/api/developer/webhooks/alerts");
  } catch (error) {
    if (error instanceof ApiError && error.httpStatus === 403) return [];
    throw error;
  }
}

const consentAlert = (item: ConsentAlertDto): ScheduleAlert => ({
  id: item.id,
  title: item.daysLeft === 1 ? "Cobrança por WhatsApp: falta 1 dia" : `Cobrança por WhatsApp: faltam ${item.daysLeft} dias`,
  detail: `Em ${item.deadline.split("-").reverse().join("/")} a cobrança por WhatsApp passa a exigir autorização. ${item.withoutConsent === 1 ? "1 cliente ainda está" : `${item.withoutConsent} clientes ainda estão`} sem. Quem ficar sem vai para "cobrar à mão".`,
  to: DUNNING_CONSENT_ROUTE,
  actionLabel: "Ver a régua de cobrança",
});
const webhookAlert = (item: PausedWebhookDto): ScheduleAlert => ({
  id: item.id,
  title: item.name ? `Webhook pausado: ${item.name}` : "Webhook pausado",
  detail: "O destino falhou várias vezes seguidas e parou de receber. Confira o endereço e retome o envio.",
  to: WEBHOOKS_ROUTE,
  actionLabel: "Ver os webhooks",
});

/** O sino confere poucos: um aviso só, com a contagem, leva à lista. */
const AI_REQUESTS_IN_BELL = 5;
/** F7-FIX-K4F: quem recebe a lista é quem pode resolver; o servidor já filtrou. */
function aiRequestAlerts({ itens, haMais }: AiRequestList): ScheduleAlert[] {
  const notice = (kind: string, list: AiRequest[], more: boolean, title: (first: AiRequest | null) => string, detail: string): ScheduleAlert[] => {
    const [first] = list;
    if (!first) return [];
    const only = list.length === 1 && !more ? first : null;
    return [{ id: `${kind}:${list.map(({ pedido }) => pedido).join(",")}`, title: title(only), detail, to: only ? aiRequestPath(only.pedido) : AI_REQUESTS_PATH, actionLabel: only ? "Conferir o pedido" : "Ver os pedidos" }];
  };
  // A ação que parecia perdida terminou: aviso próprio, com outro id, que conta de novo mesmo para quem já viu o primeiro.
  const finished = itens.filter(({ efeitoGravadoEm }) => efeitoGravadoEm !== null);
  const waiting = haMais ? itens : itens.filter(({ efeitoGravadoEm }) => efeitoGravadoEm === null);
  return [
    ...notice("pedidos-de-ia-terminaram", finished, false, (only) => (only ? `Pedido de IA terminou: ${only.titulo}` : `${finished.length} pedidos de IA terminaram`), "O DZ23 gravou a ação. Confira e responda."),
    ...notice("pedidos-de-ia", waiting, haMais, (only) => (only ? `Pedido de IA sem resultado: ${only.titulo}` : `${haMais ? "Mais de " : ""}${waiting.length} pedidos de IA sem resultado`), "Não dá para saber se aconteceu. Confira e responda, para não fazer duas vezes."),
  ];
}

/**
 * F7-B7 (R-F7-48 e R-F7-52): prazo da autorização na cobrança por WhatsApp (15, 7 e 1 dia) e destino de webhook pausado. O servidor
 * decide quando avisar; cada marco e cada pausa têm um id só. Cada fonte só é pedida a quem pode resolver.
 * F7-FIX-K4F: o pedido de IA sem resultado é pedido em toda sessão, porque quem pode resolver depende do pedido, e quem sabe disso é o servidor.
 */
export function useMessagingAlerts(options: { enabled: boolean }): ScheduleAlertsState {
  const { can } = useAccess();
  const companyId = useReportsCompanyId();
  const consentEnabled = options.enabled && can("finance_setup", "view");
  const webhooksEnabled = options.enabled && can("settings", "edit");
  const consent = useQuery({ queryKey: ["alerts", companyId, "whatsapp-consent"], queryFn: () => readItems<ConsentAlertDto>("/api/finance/dunning/whatsapp-consent/alerts"), enabled: consentEnabled, retry: false, staleTime: 5 * 60_000 });
  const webhooks = useQuery({ queryKey: ["alerts", companyId, "paused-webhooks"], queryFn: readPausedWebhooks, enabled: webhooksEnabled, retry: false, staleTime: 60_000 });
  const requests = useAiRequests("duvida", AI_REQUESTS_IN_BELL, { enabled: options.enabled, staleTime: 5 * 60_000 });

  const alerts = [...(options.enabled && requests.data ? aiRequestAlerts(requests.data) : []), ...(consentEnabled ? consent.data ?? [] : []).map(consentAlert), ...(webhooksEnabled ? webhooks.data ?? [] : []).map(webhookAlert)];
  return {
    alerts,
    loading: alerts.length === 0 && ((consentEnabled && consent.isLoading) || (webhooksEnabled && webhooks.isLoading) || (options.enabled && requests.isLoading)),
    failed: [...(consentEnabled && consent.isError ? ["cobrança por WhatsApp"] : []), ...(webhooksEnabled && webhooks.isError ? ["webhooks"] : []), ...(options.enabled && requests.isError ? ["pedidos de IA"] : [])],
    refetch: () => {
      if (consentEnabled) void consent.refetch();
      if (webhooksEnabled) void webhooks.refetch();
      if (options.enabled) void requests.refetch();
    },
  };
}