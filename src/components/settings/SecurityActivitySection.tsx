import { useCallback, useEffect, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import { EmptyState } from "@/components/common/EmptyState";
import { SettingsSection } from "@/components/common/SettingsSection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AuthApiClient, type SecurityEvent } from "@/services/auth/auth-api-client";

const ACTION_LABELS: Record<SecurityEvent["action"], string> = {
  session_created: "Sessão iniciada",
  session_revoked: "Sessão encerrada",
  session_device_renamed: "Dispositivo renomeado",
  session_revoke_all_requested: "Outras sessões encerradas",
  refresh_reused: "Tentativa de reutilizar acesso",
  refresh_failed: "Renovação de acesso falhou",
  passkey_registered: "Chave de acesso criada",
  passkey_authenticated: "Entrada com chave de acesso",
  passkey_authentication_failed: "Tentativa com chave de acesso falhou",
  passkey_removed: "Chave de acesso removida",
  credential_removed: "Dado de acesso retirado",
  second_factor_request: "Pedido sobre a verificação em duas etapas",
};

/** O que caiu ou foi pedido, quando o servidor informa o motivo. */
const REASON_LABELS: Record<string, string> = {
  PASSWORD_REPLACED: "Senha trocada",
  PASSWORD_BEFORE_EMAIL_PROOF: "Senha anterior à confirmação do e-mail retirada",
  PASSKEYS_BEFORE_EMAIL_PROOF: "Chaves de acesso anteriores à confirmação do e-mail retiradas",
  PASSKEYS_SUSPENDED: "Chaves de acesso suspensas ao redefinir a senha",
  PASSKEY_REACTIVATED: "Chave de acesso reativada",
  PASSKEY_REMOVED: "Chave de acesso removida",
  RECOVERY_CODES_REPLACED: "Códigos de recuperação trocados",
  API_KEYS_SUSPENDED: "Chaves de API suspensas",
  RECOVERY_CODE_USED: "Código de recuperação usado",
  SECOND_FACTOR_RELEASED: "Verificação em duas etapas desligada pela administração do DZ23",
  SECOND_FACTOR_REQUEST_OPENED: "Pedido para rever a verificação em duas etapas",
  SECOND_FACTOR_REQUEST_RELEASED: "Pedido de revisão aceito",
  SECOND_FACTOR_REQUEST_REFUSED: "Pedido de revisão recusado",
  SECOND_FACTOR_REQUEST_CANCELLED: "Pedido de revisão cancelado",
  SECOND_FACTOR_REQUEST_CONTESTED: "Recuperação deixou de concluir sozinha",
  PASSWORD_RETIRED: "Senha retirada",
  PASSKEYS_RETIRED: "Chaves de acesso retiradas",
  SECURITY_UPDATE: "Encerrada por atualização de segurança",
};

function timeAgo(value: string): string {
  try {
    return formatDistanceToNow(new Date(value), { addSuffix: true, locale: ptBR });
  } catch {
    return "data indisponível";
  }
}

export function SecurityActivitySection() {
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setEvents(await AuthApiClient.listSecurityEvents());
    } catch {
      toast.error("Não foi possível carregar a atividade de segurança.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingsSection
      title="Atividade de segurança"
      description="Entradas, chaves de acesso e encerramentos registrados somente para sua conta nesta empresa."
      action={(
        <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Atualizar
        </Button>
      )}
    >
      {loading ? (
        <EmptyState title="Carregando atividade" description="Consultando os registros protegidos da sua conta." />
      ) : events.length === 0 ? (
        <EmptyState title="Nenhuma atividade recente" description="Novos acessos e alterações de chave de acesso aparecerão aqui." />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {events.slice(0, 12).map((event) => (
            <li key={event.id} className="flex items-center gap-3 px-3 py-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <ShieldCheck className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{REASON_LABELS[event.reasonCode ?? ""] ?? ACTION_LABELS[event.action]}</p>
                <p className="text-xs text-muted-foreground">
                  {timeAgo(event.createdAt)}{event.deviceHint ? ` · dispositivo ${event.deviceHint}` : ""}
                </p>
              </div>
              <Badge variant={event.status === "success" ? "secondary" : "destructive"}>
                {event.status === "success" ? "Confirmado" : "Atenção"}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
