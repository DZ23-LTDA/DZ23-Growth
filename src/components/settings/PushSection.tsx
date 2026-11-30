import { SettingsSection } from "@/components/common/SettingsSection";
import { PushNotificationsCard } from "@/components/notifications/PushNotificationsCard";

export function PushSection() {
  return (
    <SettingsSection
      title="Notificações Push"
      description="Registre este dispositivo e confirme a entrega Web Push pelo servidor DZ23."
    >
      <PushNotificationsCard variant="card" />
      <p className="text-xs text-muted-foreground">
        O dispositivo só aparece como registrado depois que o backend salva a inscrição e entrega uma
        notificação de teste. Regras automáticas por evento serão exibidas apenas quando houver contrato
        de entrega auditável no servidor.
      </p>
    </SettingsSection>
  );
}
