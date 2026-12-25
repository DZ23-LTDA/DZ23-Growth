import {
  CalendarPlus,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";

import { formatInstant, localInputToIso, type InstantZone } from "@/lib/instante";
import { useCompanyZone } from "@/contexts/company-zone";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import type { OAuthProviderId } from "@/services/integration-oauth.service";
import {
  oauthOperationsProviderFor,
  useCreateOAuthCalendarEvent,
  useOAuthCalendarEvents,
  type OAuthOperationsProvider,
} from "@/services/oauth-operations.service";

interface Props {
  providerId: OAuthProviderId;
  connected: boolean;
}

export function OAuthOperationsPanel({ providerId, connected }: Props) {
  // F0-B7: o provedor da conexão decide; sem operação mapeada, nada é exibido.
  const provider = oauthOperationsProviderFor(providerId);
  if (!connected || !provider) return null;

  // v1 (F0-B5): Google Workspace exposes only the calendar (no Gmail or Drive).
  return <CalendarWorkspace provider={provider} name="Google Agenda" />;
}

const EMPTY_EVENT = { title: "", startAt: "", endAt: "", location: "", description: "" };

function CalendarWorkspace({
  provider,
  name,
  nested = false,
}: {
  provider: OAuthOperationsProvider;
  name: string;
  nested?: boolean;
}) {
  const companyZone = useCompanyZone();
  const events = useOAuthCalendarEvents(provider, true);
  const createEvent = useCreateOAuthCalendarEvent(provider);
  const draft = useDraftForm({ formKey: `agenda:${provider}:novo-compromisso`, initial: EMPTY_EVENT });
  const { values: form, setValues: setForm } = draft;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    // FUSO-3: a hora digitada é a da empresa, e o conector recebe o mesmo fuso.
    const startAt = localInputToIso(form.startAt, companyZone);
    const endAt = localInputToIso(form.endAt, companyZone);
    if (companyZone === null || startAt === null || endAt === null) {
      toast.error("Não consegui ler o fuso horário da empresa. Atualize a página e tente de novo.");
      return;
    }
    if (endAt <= startAt) {
      toast.error("O término precisa ser depois do início.");
      return;
    }
    try {
      await createEvent.mutateAsync({
        title: form.title.trim(),
        startAt,
        endAt,
        timeZone: companyZone,
        ...(form.location.trim() ? { location: form.location.trim() } : {}),
        ...(form.description.trim() ? { description: form.description.trim() } : {}),
      });
      // Criado: volta ao formulário vazio e apaga o rascunho.
      draft.discardDraft();
      toast.success(`Compromisso criado no ${name}.`);
    } catch {
      toast.error(`Não foi possível criar o compromisso no ${name}.`);
    }
  };

  return (
    <WorkspaceCard
      nested={nested}
      title={`Operar ${name}`}
      description="Consulte os próximos compromissos e marque um novo horário."
      icon={<CalendarPlus className="h-5 w-5" />}
    >
      <DraftRestoredNotice form={draft} />
      <DraftFormGuard form={draft} />
      <form className="grid gap-4 md:grid-cols-2" onSubmit={(event) => void submit(event)}>
        <Field id={`${provider}-event-title`} label="Título do compromisso" required value={form.title} onChange={(title) => setForm((current) => ({ ...current, title }))} />
        <Field id={`${provider}-event-location`} label="Local (opcional)" value={form.location} onChange={(location) => setForm((current) => ({ ...current, location }))} />
        <Field id={`${provider}-event-start`} label="Início" type="datetime-local" required value={form.startAt} onChange={(startAt) => setForm((current) => ({ ...current, startAt }))} />
        <Field id={`${provider}-event-end`} label="Término" type="datetime-local" required value={form.endAt} onChange={(endAt) => setForm((current) => ({ ...current, endAt }))} />
        <div className="flex flex-col gap-2 md:col-span-2">
          <Label htmlFor={`${provider}-event-description`}>Observações (opcional)</Label>
          <Textarea id={`${provider}-event-description`} value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value }))} />
        </div>
        <div className="md:col-span-2">
          <ActionButton
            pending={createEvent.isPending}
            disabled={!form.title.trim() || !form.startAt || !form.endAt}
            icon={<CalendarPlus />}
          >
            Criar compromisso
          </ActionButton>
        </div>
      </form>
      <DataSection title="Próximos compromissos" loading={events.isLoading} error={events.isError} onRetry={() => void events.refetch()}>
        {events.data?.items.map((item) => (
          <RecordRow
            key={item.id}
            title={item.title || "Compromisso sem título"}
            detail={item.startAt && item.endAt
              ? `${dateTime(item.startAt, companyZone)} – ${dateTime(item.endAt, companyZone)}`
              : "Horário não informado"}
            url={item.webUrl ?? item.htmlLink}
          />
        ))}
      </DataSection>
    </WorkspaceCard>
  );
}

function WorkspaceCard({
  title,
  description,
  icon,
  nested,
  children,
}: {
  title: string;
  description: string;
  icon: React.ReactNode;
  nested: boolean;
  children: React.ReactNode;
}) {
  const content = (
    <>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">{icon}{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">{children}</CardContent>
    </>
  );
  return nested ? <section className="rounded-xl border" aria-label={title}>{content}</section> : <Card className="rounded-2xl">{content}</Card>;
}

function DataSection({
  title,
  loading,
  error,
  onRetry,
  children,
}: {
  title: string;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  children: React.ReactNode;
}) {
  const rows = Array.isArray(children) ? children.filter(Boolean) : children ? [children] : [];
  return (
    <section className="space-y-3" aria-label={title}>
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-sm font-semibold">{title}</h4>
        <Button size="icon" variant="ghost" onClick={onRetry} aria-label={`Atualizar ${title}`}>
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>
      {loading ? (
        <div className="grid gap-2 md:grid-cols-2" aria-label={`Carregando ${title}`}>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : error ? (
        <Alert variant="destructive">
          <AlertTitle>Não foi possível consultar o provedor</AlertTitle>
          <AlertDescription>Reautorize a conexão e tente novamente.</AlertDescription>
        </Alert>
      ) : rows.length ? (
        <div className="grid gap-2 md:grid-cols-2">{rows}</div>
      ) : (
        <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
          Nenhum registro encontrado.
        </p>
      )}
    </section>
  );
}

function RecordRow({
  title,
  detail,
  url,
  icon,
}: {
  title: string;
  detail: string;
  url?: string;
  icon?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-xl border p-3">
      {icon ? <span className="shrink-0 text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">{icon}</span> : null}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{title}</p>
        <p className="truncate text-xs text-muted-foreground">{detail}</p>
      </div>
      {url ? (
        <Button asChild size="icon" variant="ghost">
          <a href={url} target="_blank" rel="noreferrer" aria-label={`Abrir ${title} no provedor`}>
            <ExternalLink className="h-4 w-4" />
          </a>
        </Button>
      ) : null}
    </div>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  type = "text",
  required = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: React.HTMLInputTypeAttribute;
  required?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} required={required} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

function ActionButton({
  pending,
  disabled,
  icon,
  children,
}: {
  pending: boolean;
  disabled: boolean;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Button type="submit" disabled={pending || disabled}>
      {pending ? <Loader2 className="animate-spin" /> : icon}
      {children}
    </Button>
  );
}

function dateTime(value: string, zone: InstantZone) {
  return formatInstant(value, zone, "curto", value);
}
