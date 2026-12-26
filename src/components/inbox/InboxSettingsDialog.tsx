import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Settings2, Trash2 } from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { timezoneOptionLabel } from "@/pages/settings/business-timezones";
import {
  InboxApiClient,
  type InboxAuditConfig,
  type InboxHolidayConfig,
  type InboxLabelConfig,
  type InboxMacroConfig,
  type InboxMemberConfig,
  type InboxPerson,
  type InboxQueueConfig,
  type InboxTeamConfig,
} from "@/services/inbox-api-client";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import { runtime } from "@/config/runtime";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { useAuthStore } from "@/stores/authStore";

import { auditActionLabel, availabilityLabel, personLabel } from "./inbox-labels";

type State = {
  queues: InboxQueueConfig[];
  teams: InboxTeamConfig[];
  labels: InboxLabelConfig[];
  macros: InboxMacroConfig[];
  members: InboxMemberConfig[];
  holidays: InboxHolidayConfig[];
  audit: InboxAuditConfig[];
  /** Quem pode atender na empresa; nulo enquanto o servidor não respondeu. */
  attendants: InboxPerson[] | null;
};
const empty: State = {
  queues: [],
  teams: [],
  labels: [],
  macros: [],
  members: [],
  holidays: [],
  audit: [],
  attendants: null,
};

/**
 * F1-FIX15 item 4: a tela segue o que o servidor decide. Fila, equipe, membro, horário e feriado são
 * configuração da empresa (`settings.edit`); etiquetas e macros são ferramentas do atendimento
 * (`inbox.create` para criar, `inbox.delete` para remover). Sem `settings.edit` a estrutura nem é
 * carregada nem oferecida.
 */
export function InboxSettingsDialog() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canConfigure = can("settings", "edit"),
    canCreateTools = can("inbox", "create"),
    canDeleteTools = can("inbox", "delete");
  const { members: people } = useAuditActorNames(runtime.USE_REST_API);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const [open, setOpen] = useState(false),
    [data, setData] = useState<State>(empty),
    [queueId, setQueueId] = useState("");
  const [loading, setLoading] = useState(false),
    [saving, setSaving] = useState(false),
    [error, setError] = useState<string | null>(null),
    [partial, setPartial] = useState<string | null>(null);
  const [name, setName] = useState(""),
    [detail, setDetail] = useState(""),
    [capacity, setCapacity] = useState(5),
    [personId, setPersonId] = useState("");
  const load = useCallback(
    async (refresh = false) => {
      setLoading(!refresh);
      setError(null);
      setPartial(null);
      const none = <T,>(): Promise<T[]> => Promise.resolve([]);
      const base = await Promise.allSettled([
        canConfigure ? InboxApiClient.listQueues() : none<InboxQueueConfig>(),
        canConfigure ? InboxApiClient.listTeams() : none<InboxTeamConfig>(),
        InboxApiClient.listLabels(),
        InboxApiClient.listMacros(),
        InboxApiClient.listAudit(),
        canConfigure ? InboxApiClient.listAttendants() : none<InboxPerson>(),
      ]);
      const selected =
        base[0].status === "fulfilled"
          ? (base[0].value.find((q) => q.id === queueId)?.id ?? base[0].value[0]?.id ?? "")
          : queueId;
      if (selected !== queueId) setQueueId(selected);
      const scoped = selected && canConfigure
        ? await Promise.allSettled([
            InboxApiClient.listMembers(selected),
            InboxApiClient.listHolidays(selected),
          ])
        : [];
      const failed = [...base, ...scoped].filter((x) => x.status === "rejected").length;
      if (failed === base.length + scoped.length)
        setError("Não foi possível carregar as configurações.");
      else
        setData((old) => ({
          queues: value(base[0], old.queues),
          teams: value(base[1], old.teams),
          labels: value(base[2], old.labels),
          macros: value(base[3], old.macros),
          audit: value(base[4], old.audit),
          attendants: value(base[5], old.attendants),
          members: scoped[0] ? value(scoped[0], old.members) : [],
          holidays: scoped[1] ? value(scoped[1], old.holidays) : [],
        }));
      if (failed)
        setPartial(
          `${failed} seção(ões) não puderam ser atualizadas; dados anteriores foram preservados.`,
        );
      setLoading(false);
    },
    [queueId, canConfigure],
  );
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  const mutate = async (fn: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await fn();
      setName("");
      setDetail("");
      setPersonId("");
      await load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  };
  const queue = data.queues.find((q) => q.id === queueId),
    team = data.teams.find((t) => t.queueId === queueId);
  const canAttend = new Set(data.attendants?.map((x) => x.id));
  const choices = (data.attendants ?? []).filter((x) => !data.members.some((m) => m.teamId === team?.id && m.actorId === x.id));
  // Trocar de fila muda quem falta: uma escolha que saiu da lista deixa de valer.
  const chosen = choices.some((x) => x.id === personId) ? personId : "";
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <Settings2 className="mr-2 h-4 w-4" />
          {canConfigure ? "Configurar atendimento" : "Etiquetas e respostas rápidas"}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92dvh] max-w-5xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{canConfigure ? "Administração do atendimento" : "Etiquetas e respostas rápidas"}</DialogTitle>
          <DialogDescription>
            {canConfigure
              ? "Filas, equipes, capacidade, disponibilidade, horários, feriados, etiquetas, respostas rápidas e histórico de alterações."
              : "Etiquetas, respostas rápidas do atendimento e histórico de alterações. Filas, equipes, horários e feriados são configurados por quem administra a empresa."}
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div aria-label="Carregando configurações">
            <Skeleton className="h-52" />
          </div>
        ) : error && data === empty ? (
          <ErrorBox message={error} retry={() => void load()} />
        ) : (
          <div className="space-y-4">
            {error && (
              <p role="alert" className="rounded border p-3 text-sm text-destructive">
                {error}
              </p>
            )}
            {partial && (
              <p role="status" className="rounded border border-amber-300 p-3 text-sm">
                {partial}
              </p>
            )}
            {(canConfigure || canCreateTools) && (
            <fieldset disabled={saving} className="grid gap-3 rounded-lg border p-4 sm:grid-cols-3">
              <legend className="px-1 font-medium">Criar e editar</legend>
              <Field id="admin-name" label="Nome ou título" value={name} set={setName} />
              <Field id="admin-detail" label="Texto, data ou cor" value={detail} set={setDetail} />
              {canConfigure && (
              <div>
                <Label htmlFor="admin-capacity">Capacidade</Label>
                <Input
                  id="admin-capacity"
                  type="number"
                  min={1}
                  max={100}
                  value={capacity}
                  onChange={(e) => setCapacity(Number(e.target.value))}
                />
              </div>
              )}
              {canConfigure && (
              <div className="sm:col-span-3">
                <Label htmlFor="admin-person">Pessoa da equipe</Label>
                <select
                  id="admin-person"
                  className="mt-1 h-10 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
                  aria-describedby="admin-person-help"
                  disabled={!team || !choices.length}
                  value={chosen}
                  onChange={(e) => setPersonId(e.target.value)}
                >
                  <option value="">Escolha uma pessoa</option>
                  {choices.map((x) => (
                    <option key={x.id} value={x.id}>{x.name}</option>
                  ))}
                </select>
                <p id="admin-person-help" className="mt-1 text-xs text-muted-foreground">
                  {data.attendants === null
                    ? "Não foi possível carregar as pessoas. Feche e abra de novo."
                    : !team
                      ? "Crie uma equipe nesta fila para incluir pessoas."
                      : choices.length
                        ? "Depois de escolher, use o botão Membro para incluir na fila."
                        : "Nenhuma outra pessoa da empresa pode atender. Convide alguém ou libere o acesso ao atendimento."}
                </p>
              </div>
              )}
              <div className="flex flex-wrap gap-2 sm:col-span-3">
                {canConfigure && (
                <>
                <Button
                  onClick={() =>
                    void mutate(() =>
                      InboxApiClient.createQueue({
                        name,
                        routingMode: "least_loaded",
                        maxConcurrentPerAgent: capacity,
                      }),
                    )
                  }
                >
                  Fila
                </Button>
                <Button
                  disabled={!queueId}
                  variant="secondary"
                  onClick={() => void mutate(() => InboxApiClient.createTeam({ queueId, name }))}
                >
                  Equipe
                </Button>
                <Button
                  disabled={!team || !chosen}
                  variant="secondary"
                  onClick={() =>
                    void mutate(() =>
                      InboxApiClient.saveMember({
                        queueId,
                        teamId: team!.id,
                        actorId: chosen,
                        capacity,
                        availability: "online",
                      }),
                    )
                  }
                >
                  Membro
                </Button>
                </>
                )}
                {canCreateTools && (
                <>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void mutate(() =>
                      InboxApiClient.createLabel({ name, color: detail || "#64748b" }),
                    )
                  }
                >
                  Etiqueta
                </Button>
                <Button
                  variant="secondary"
                  onClick={() =>
                    void mutate(() => InboxApiClient.createMacro({ title: name, body: detail }))
                  }
                >
                  Resposta rápida
                </Button>
                </>
                )}
                {canConfigure && (
                <Button
                  disabled={!queueId}
                  variant="secondary"
                  onClick={() =>
                    void mutate(() =>
                      InboxApiClient.createHoliday(queueId, { holidayDate: detail, name }),
                    )
                  }
                >
                  Feriado
                </Button>
                )}
              </div>
            </fieldset>
            )}
            <div className="grid gap-4 lg:grid-cols-2">
              {canConfigure && (
              <>
              <section className="rounded-lg border p-4">
                <h3 className="font-medium">Filas</h3>
                <div className="mt-2 flex flex-wrap gap-2">
                  {data.queues.map((q) => (
                    <Button
                      key={q.id}
                      size="sm"
                      variant={q.id === queueId ? "default" : "outline"}
                      onClick={() => setQueueId(q.id)}
                    >
                      {q.name} · {q.maxConcurrentPerAgent}
                    </Button>
                  ))}
                </div>
                {!data.queues.length && (
                  <p className="text-sm text-muted-foreground">Nenhum cadastro.</p>
                )}
                {queue && (
                  <div className="mt-3 flex gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void mutate(() =>
                          InboxApiClient.update("queues", queue.id, {
                            maxConcurrentPerAgent: capacity,
                          }),
                        )
                      }
                    >
                      Editar capacidade
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void mutate(() =>
                          InboxApiClient.replaceBusinessHours(
                            queue.id,
                            [1, 2, 3, 4, 5].map((weekday) => ({
                              weekday,
                              opensAt: "09:00",
                              closesAt: "18:00",
                            })),
                          ),
                        )
                      }
                    >
                      Horário 09–18
                    </Button>
                    <Confirm
                      label="Remover fila"
                      run={() => mutate(() => InboxApiClient.remove("queues", queue.id))}
                    />
                  </div>
                )}
              </section>
              <Resources
                title="Equipes"
                rows={data.teams.map((x) => ({ id: x.id, text: x.name, kind: "teams" as Kind }))}
                mutate={mutate}
              />
              <Resources
                title="Membros / disponibilidade"
                rows={data.members.map((x) => ({
                  id: x.id,
                  text: `${personLabel(x.actorId, { people: [...people, ...(data.attendants ?? [])], currentUserId })} · ${availabilityLabel(x.availability)} · capacidade ${x.capacity}${data.attendants && !canAttend.has(x.actorId) ? " · não recebe conversas" : ""}`,
                  kind: "members" as Kind,
                }))}
                mutate={mutate}
              />
              <Resources
                title="Feriados"
                rows={data.holidays.map((x) => ({
                  id: x.id,
                  text: `${x.holidayDate} · ${x.name}`,
                  kind: "holidays" as Kind,
                }))}
                mutate={mutate}
              />
              </>
              )}
              <Resources
                title="Etiquetas"
                rows={data.labels.map((x) => ({ id: x.id, text: x.name, kind: "labels" as Kind }))}
                mutate={mutate}
                canRemove={canDeleteTools}
              />
              <Resources
                title="Respostas rápidas"
                rows={data.macros.map((x) => ({
                  id: x.id,
                  text: `${x.title} · ${x.active ? "ativa" : "inativa"}`,
                  kind: "macros" as Kind,
                }))}
                mutate={mutate}
                canRemove={canDeleteTools}
              />
            </div>
            <section className="rounded-lg border p-4">
              <h3 className="font-medium">Alterações recentes</h3>
              {data.audit.length ? (
                <ul className="mt-2 max-h-40 overflow-auto text-xs">
                  {data.audit.map((x) => (
                    <li key={x.id}>
                      {formatInstant(x.createdAt, companyZone, "completo")} · {personLabel(x.actorId, { people, currentUserId })} · {auditActionLabel(x.action)}{zoneChange(x)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">Nenhum evento.</p>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
/** Troca de fuso da fila (FIX-F6-FINAL): a trilha guarda o de antes e o de depois. */
function zoneChange({ metadata }: InboxAuditConfig): string {
  const before = metadata?.timezoneBefore;
  const after = metadata?.timezoneAfter;
  return typeof before === "string" && typeof after === "string" ? `: fuso de ${timezoneOptionLabel(before)} para ${timezoneOptionLabel(after)}` : "";
}
type Kind = "teams" | "members" | "holidays" | "labels" | "macros";
function value<T>(result: PromiseSettledResult<T>, old: T) {
  return result.status === "fulfilled" ? result.value : old;
}
function Field({
  id,
  label,
  value,
  set,
}: {
  id: string;
  label: string;
  value: string;
  set: (v: string) => void;
}) {
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} value={value} onChange={(e) => set(e.target.value)} />
    </div>
  );
}
function Resources({
  title,
  rows,
  mutate,
  canRemove = true,
}: {
  title: string;
  rows: Array<{ id: string; text: string; kind: Kind }>;
  mutate: (fn: () => Promise<unknown>) => Promise<void>;
  canRemove?: boolean;
}) {
  return (
    <section className="rounded-lg border p-4">
      <h3 className="font-medium">{title}</h3>
      {rows.length ? (
        <ul className="mt-2 space-y-1">
          {rows.map((x) => (
            <li key={x.id} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 break-words">{x.text}</span>
              {canRemove && (
                <Confirm
                  label={`Remover ${x.text}`}
                  run={() => mutate(() => InboxApiClient.remove(x.kind, x.id))}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">Nenhum cadastro.</p>
      )}
    </section>
  );
}
function Confirm({ label, run }: { label: string; run: () => void | Promise<void> }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={label}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Confirmar remoção?</AlertDialogTitle>
          <AlertDialogDescription>
            A remoção fica no histórico; filas e equipes são desativadas para preservar histórico.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction onClick={() => void run()}>Confirmar</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
function ErrorBox({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert">
      <p>{message}</p>
      <Button variant="outline" onClick={retry}>
        <RefreshCw className="mr-2 h-4 w-4" />
        Tentar novamente
      </Button>
    </div>
  );
}
