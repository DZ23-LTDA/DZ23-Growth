import { PageHeader } from "@/components/ds/PageHeader";
import { AccessGate } from "@/features/access/AccessGate";
import { WorkingHoursSettings } from "@/features/appointments/WorkingHoursSettings";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F5-E6 — Configurações › Agenda: expediente semanal e folgas de cada profissional. A página só monta o cabeçalho e o acesso
 * (`calendar.view`, o mesmo da rota); quem decide o que cada pessoa pode gravar é o servidor (`calendar.edit`; "só os seus" mexe
 * só no próprio expediente).
 */
export function AgendaSettingsPage() {
  usePageTitle("Configurações › Agenda");
  return (
    <div className="space-y-4">
      <PageHeader title="Configurações da agenda" description="Expediente e folgas de cada profissional: a agenda só oferece horários livres dentro do expediente." />
      <AccessGate resource="calendar">
        <WorkingHoursSettings />
      </AccessGate>
    </div>
  );
}

export default AgendaSettingsPage;
