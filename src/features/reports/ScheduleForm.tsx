import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useSignedOut } from "@/hooks/useSignedOut";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { EXPORT_FORMATS, listReportLibrary, type PeriodPreset, type ReportLibraryItem } from "./api";
import type { DefinitionView } from "./api-builder";
import { formatNameOf, libraryTitle } from "./api-exports";
import {
  MONTH_DAYS, SCHEDULE_MAX_RECIPIENTS, WEEKDAY_OPTIONS, createSchedule, editSchedule, useReportMembers,
  type ReportSchedule, type ScheduleFields, type ScheduleFrequency, type ScheduleInput,
} from "./api-schedules";
import { useReportsCompanyId } from "./hooks";
import { formatDateBR } from "./format";
import { reportsKeys } from "./keys";
import { PERIOD_PRESET_LABELS, WHOLE_MONTH_PRESETS } from "./PeriodPicker";
import { REPORT_FILTER_FIELDS, defaultFiltersFor, requiresWholeMonths } from "./ReportFilters";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const DEFAULT_PRESET: PeriodPreset = "mes_anterior";
const DEFAULT_TIME = "08:00";
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

const FREQUENCIES: ReadonlyArray<readonly [ScheduleFrequency, string]> = [["diaria", "Todos os dias"], ["semanal", "Toda semana"], ["mensal", "Todo mês"]];

interface FormValues {
  name: string;
  reportKey: string;
  format: string;
  preset: PeriodPreset;
  filters: Record<string, string>;
  frequency: ScheduleFrequency;
  weekday: string;
  monthDay: string;
  localTime: string;
  recipients: string[];
}

/** Os períodos que um envio recorrente aceita: nunca "personalizado" (datas fixas envelhecem); DRE e fluxo mensal só meses inteiros (R-F6-13). */
function presetsFor(wholeMonths: boolean): ReadonlyArray<readonly [PeriodPreset, string]> {
  return PERIOD_PRESET_LABELS.filter(([preset]) => preset !== "personalizado" && (!wholeMonths || WHOLE_MONTH_PRESETS.includes(preset)));
}

const selectFieldNames = (reportKey: string): string[] => (REPORT_FILTER_FIELDS[reportKey] ?? []).flatMap((field) => (field.kind === "select" ? [field.name] : []));

/**
 * FIX-F6-W5: os filtros gravados no envio que esta tela não edita (produto, depósito, data da posição, granularidade…). Editar precisa
 * devolvê-los como estão: sem isso, mudar só o nome apagava o filtro e o envio passava a levar mais dados.
 */
function untouchedFilters(schedule: ReportSchedule | null, edited: readonly string[]): Record<string, string | string[]> {
  const handled = ["preset", "from", "to", ...edited];
  return Object.fromEntries(Object.entries(schedule?.filters ?? {}).filter((entry): entry is [string, string | string[]] => !handled.includes(entry[0])
    && (typeof entry[1] === "string" || (Array.isArray(entry[1]) && entry[1].every((item) => typeof item === "string")))));
}

/** Datas fixas de um envio criado pela API; a tela não cria envio assim, mas não pode apagá-las. */
function fixedDates(schedule: ReportSchedule | null): { from: string; to: string } | null {
  const { preset, from, to } = schedule?.filters ?? {};
  return preset === "personalizado" && typeof from === "string" && typeof to === "string" ? { from, to } : null;
}

/** O relatório personalizado que está aberto na tela e vai ser agendado. */
export type ScheduledDefinition = Pick<DefinitionView, "id" | "name" | "version" | "visibility"> & { definition: Pick<DefinitionView["definition"], "period"> };

function initialValues(schedule: ReportSchedule | null, library: readonly ReportLibraryItem[], definition?: ScheduledDefinition): FormValues {
  if (!schedule) {
    const reportKey = definition ? "" : library[0]?.key ?? "";
    // O período do próprio relatório, se for relativo; datas fixas envelhecem num envio que se repete.
    const period = definition?.definition.period;
    return {
      name: "", reportKey, format: EXPORT_FORMATS[0]?.format ?? "csv", preset: period && "preset" in period ? period.preset : DEFAULT_PRESET, filters: defaultFiltersFor(reportKey),
      frequency: "semanal", weekday: "1", monthDay: "1", localTime: DEFAULT_TIME, recipients: [],
    };
  }
  const reportKey = schedule.source.kind === "biblioteca" ? schedule.source.reportKey : "";
  const defaults = defaultFiltersFor(reportKey);
  const stored = Object.fromEntries(selectFieldNames(reportKey).map((name) => [name, typeof schedule.filters[name] === "string" ? String(schedule.filters[name]) : defaults[name] ?? ""]));
  return {
    name: schedule.name, reportKey, format: schedule.format, preset: typeof schedule.filters.preset === "string" ? schedule.filters.preset as PeriodPreset : DEFAULT_PRESET,
    filters: stored, frequency: schedule.frequency, weekday: String(schedule.weekday ?? 1), monthDay: String(schedule.monthDay ?? 1), localTime: schedule.localTime,
    recipients: [...schedule.recipients],
  };
}

const NO_LIBRARY: readonly ReportLibraryItem[] = [];

export interface ScheduleFormProps {
  /** `null` = novo envio. */
  schedule: ReportSchedule | null;
  /** Envio novo de um relatório personalizado: a fonte é ele, e a biblioteca nem é lida. */
  definition?: ScheduledDefinition;
  onClose: () => void;
  /** O servidor gravou: a lista precisa ser lida de novo. */
  onSaved: () => void;
}

/**
 * F6-F3 (REQ-F6-018) — criar e editar o envio agendado. Frequência (todos os dias, semanal com o dia, mensal com o dia de 1 a 28),
 * horário no fuso da empresa e destinatários SÓ da lista de pessoas ativas que o servidor devolve (de 1 a 20). Salvar grava com
 * chave de repetição e o envio nasce (ou volta) "Aguardando autorização": nada sai antes de o dono ou um administrador autorizar.
 * O período é sempre relativo ("mês anterior"). A fonte é um relatório da biblioteca ou, com `definition`, o relatório personalizado aberto na
 * tela. Sem relatório escolhido, "Salvar envio" fica desligado.
 */
export function ScheduleForm({ schedule, definition, onClose, onSaved }: ScheduleFormProps) {
  const companyId = useReportsCompanyId();
  const title = schedule ? "Editar envio agendado" : "Novo envio agendado";
  const signedOut = useSignedOut();
  const library = useQuery({ queryKey: reportsKeys.library(companyId), queryFn: listReportLibrary, enabled: !signedOut && !definition, retry: false });
  if (definition) return <ScheduleFormBody schedule={schedule} definition={definition} library={NO_LIBRARY} onClose={onClose} onSaved={onSaved} />;
  if (library.isPending || library.isError) {
    return (
      <SidePanel open onOpenChange={(next) => (next ? undefined : onClose())} title={title}>
        {library.isPending
          ? <ScreenState kind="loading" title="Carregando os relatórios…" />
          : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os relatórios" action={{ label: "Tentar de novo", onClick: () => void library.refetch() }} />}
      </SidePanel>
    );
  }
  return <ScheduleFormBody schedule={schedule} library={library.data} onClose={onClose} onSaved={onSaved} />;
}

function ScheduleFormBody({ schedule, definition, library, onClose, onSaved }: ScheduleFormProps & { library: readonly ReportLibraryItem[] }) {
  const baseId = useId();
  const initial = useMemo(() => initialValues(schedule, library, definition), [schedule, library, definition]);
  const form = useDraftForm<FormValues>({ formKey: schedule ? `envio-agendado:editar:${schedule.id}` : definition ? `envio-agendado:novo:${definition.id}` : "envio-agendado:novo", initial });
  const { values, setValues } = form;
  const members = useReportMembers();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("relatorio-envio"));
  const save = useMutation({
    mutationFn: async (input: { value: ScheduleInput; key: string }) => (schedule
      ? editSchedule(schedule.id, schedule.version, { name: input.value.name, format: input.value.format, filters: input.value.filters, frequency: input.value.frequency, weekday: input.value.weekday, monthDay: input.value.monthDay, localTime: input.value.localTime, recipients: input.value.recipients })
      : createSchedule(input.value, input.key)),
  });

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const fixedSource = schedule !== null || definition !== undefined;
  const personalized = schedule?.source.kind === "personalizado";
  const reportTitle = definition ? definition.name : personalized ? "Relatório personalizado" : libraryTitle(library, values.reportKey);
  /** Envio novo sem relatório: biblioteca vazia para a pessoa, ou rascunho de um relatório que ela não abre mais. */
  const chosen = library.some((item) => item.key === values.reportKey);
  const withoutReport = !fixedSource && !chosen;
  const wholeMonths = requiresWholeMonths(values.reportKey, values.filters);
  const presets = presetsFor(wholeMonths);
  const selectFields = (REPORT_FILTER_FIELDS[values.reportKey] ?? []).flatMap((field) => (field.kind === "select" ? [field] : []));

  const kept = untouchedFilters(schedule, selectFields.map((field) => field.name));
  const hasHiddenFilters = Object.keys(kept).some((name) => name !== "granularity");
  const dates = fixedDates(schedule);

  const changeReport = (reportKey: string) => {
    const filters = defaultFiltersFor(reportKey);
    setValues((current) => ({ ...current, reportKey, filters, preset: requiresWholeMonths(reportKey, filters) && !WHOLE_MONTH_PRESETS.includes(current.preset) ? DEFAULT_PRESET : current.preset }));
  };
  const changeFilter = (name: string, value: string) => {
    setValues((current) => {
      const filters = { ...current.filters, [name]: value };
      return { ...current, filters, preset: requiresWholeMonths(current.reportKey, filters) && !WHOLE_MONTH_PRESETS.includes(current.preset) ? DEFAULT_PRESET : current.preset };
    });
  };
  const toggleRecipient = (id: string, checked: boolean) => {
    setValues((current) => ({ ...current, recipients: checked ? [...current.recipients, id] : current.recipients.filter((entry) => entry !== id) }));
    setErrors((current) => ({ ...current, recipients: "" }));
  };

  const activeIds = members.members.map((member) => member.id);
  const strangers = values.recipients.filter((id) => !activeIds.includes(id));
  const full = values.recipients.length >= SCHEDULE_MAX_RECIPIENTS;

  const close = () => form.requestClose(onClose);

  const submit = async () => {
    if (withoutReport) return;
    setProblem(null);
    const found: Record<string, string> = {};
    if (values.name.trim() === "") found.name = "Dê um nome ao envio.";
    if (!TIME_RE.test(values.localTime)) found.localTime = "Escolha o horário do envio.";
    if (values.recipients.length === 0) found.recipients = "Escolha pelo menos uma pessoa para receber.";
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    const fields: ScheduleFields = {
      name: values.name.trim(),
      format: values.format,
      filters: { ...kept, preset: values.preset, ...(values.preset === "personalizado" && dates ? dates : {}), ...Object.fromEntries(selectFields.map((field) => [field.name, values.filters[field.name] ?? ""])) },
      frequency: values.frequency,
      ...(values.frequency === "semanal" ? { weekday: Number(values.weekday) } : {}),
      ...(values.frequency === "mensal" ? { monthDay: Number(values.monthDay) } : {}),
      localTime: values.localTime,
      recipients: values.recipients,
    };
    const value: ScheduleInput = definition ? { ...fields, definitionId: definition.id } : { ...fields, reportKey: values.reportKey };
    try {
      const saved = await save.mutateAsync({ value, key: keeper.current.keyFor(draftSignature(value)) });
      keeper.current.reset();
      form.clearOnSave();
      toast.success(schedule
        ? "Envio salvo. Ele volta a aguardar autorização antes de enviar."
        : `Envio salvo. Aguardando autorização: ninguém recebe nada até o dono ou um administrador autorizar.${definition ? " Acompanhe na aba Envios agendados." : ""}`);
      const source = "schedule" in saved ? saved.schedule.source : null;
      if (definition && source?.kind === "personalizado" && source.definitionVersion !== definition.version) {
        toast.warning(`O relatório foi alterado depois que você o abriu: o envio usa a versão nova (versão ${source.definitionVersion}). Confira o relatório antes de autorizar.`);
      }
      onSaved();
      onClose();
    } catch (error) {
      setProblem(error instanceof ApiError && error.message ? error.message : "Não foi possível salvar o envio agora. Tente de novo.");
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" className="h-11" disabled={save.isPending} onClick={close}>Cancelar</Button>
      <Button type="button" className="h-11" disabled={save.isPending || withoutReport} onClick={() => void submit()}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar envio
      </Button>
    </>
  );

  const nameError = errors.name;
  const timeError = errors.localTime;
  const recipientsError = errors.recipients;
  return (
    <>
      <SidePanel open onOpenChange={(next) => (next ? undefined : close())} title={schedule ? "Editar envio agendado" : "Novo envio agendado"} footer={footer}>
        <div ref={containerRef}>
          <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <DraftRestoredNotice form={form} />
            {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-foreground">{problem}</p> : null}
            <Field label="Nome do envio" id={`${baseId}-nome`}>
              <Input id={`${baseId}-nome`} className="h-11" value={values.name} maxLength={120} placeholder="Ex.: Vendas da semana" aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${baseId}-nome-erro` : undefined} onChange={(event) => set("name", event.target.value)} />
              {nameError ? <p id={`${baseId}-nome-erro`} className="text-xs text-danger">{nameError}</p> : null}
            </Field>

            {fixedSource ? (
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">Relatório</p>
                <p className="text-sm text-foreground">{reportTitle}</p>
                {definition ? (
                  <p className="text-xs text-muted-foreground">Vai como está salvo: o mesmo agrupamento, as mesmas medidas e os mesmos filtros. Só o período muda a cada envio.</p>
                ) : (
                  <p className="text-xs text-muted-foreground">O relatório de um envio não muda. Para outro relatório, crie outro envio.</p>
                )}
                {definition?.visibility === "privada" ? (
                  <p className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">Este relatório é privado. Para as outras pessoas receberem, compartilhe-o com a empresa antes de autorizar.</p>
                ) : null}
              </div>
            ) : (
              <Field label="Relatório" id={`${baseId}-relatorio`}>
                <select id={`${baseId}-relatorio`} className={SELECT_CLASS} value={chosen ? values.reportKey : ""} aria-describedby={`${baseId}-relatorio-ajuda`} onChange={(event) => changeReport(event.target.value)}>
                  {chosen ? null : <option value="">{library.length === 0 ? "Nenhum relatório disponível" : "Escolha um relatório"}</option>}
                  {library.map((item) => <option key={item.key} value={item.key}>{item.title}</option>)}
                </select>
                <p id={`${baseId}-relatorio-ajuda`} className="text-xs text-muted-foreground">Para enviar um relatório personalizado, abra-o em Meus relatórios e use “Agendar envio”.</p>
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Período de cada envio" id={`${baseId}-periodo`}>
                <select id={`${baseId}-periodo`} className={SELECT_CLASS} value={values.preset} onChange={(event) => set("preset", event.target.value as PeriodPreset)}>
                  {dates ? <option value="personalizado">{`Datas fixas: ${formatDateBR(dates.from)} a ${formatDateBR(dates.to)}`}</option> : null}
                  {presets.map(([preset, label]) => <option key={preset} value={preset}>{label}</option>)}
                </select>
              </Field>
              {selectFields.map((field) => (
                <Field key={field.name} label={field.label} id={`${baseId}-filtro-${field.name}`}>
                  <select id={`${baseId}-filtro-${field.name}`} className={SELECT_CLASS} value={values.filters[field.name] ?? field.defaultValue} onChange={(event) => changeFilter(field.name, event.target.value)}>
                    {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </Field>
              ))}
              <Field label="Formato" id={`${baseId}-formato`}>
                <select id={`${baseId}-formato`} className={SELECT_CLASS} value={values.format} onChange={(event) => set("format", event.target.value)}>
                  {EXPORT_FORMATS.map((entry) => <option key={entry.format} value={entry.format}>{formatNameOf(entry.format)}</option>)}
                </select>
              </Field>
            </div>
            {hasHiddenFilters ? <p className="text-xs text-muted-foreground">Este envio tem filtros que esta tela não mostra. Eles continuam valendo; a prévia da autorização mostra todos.</p> : null}
            {wholeMonths ? <p className="text-xs text-muted-foreground">Este relatório só aceita meses inteiros, por isso o período é o mês anterior ou o ano anterior.</p> : null}

            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Frequência" id={`${baseId}-frequencia`}>
                <select id={`${baseId}-frequencia`} className={SELECT_CLASS} value={values.frequency} onChange={(event) => set("frequency", event.target.value as ScheduleFrequency)}>
                  {FREQUENCIES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </Field>
              {values.frequency === "semanal" ? (
                <Field label="Dia da semana" id={`${baseId}-semana`}>
                  <select id={`${baseId}-semana`} className={SELECT_CLASS} value={values.weekday} onChange={(event) => set("weekday", event.target.value)}>
                    {WEEKDAY_OPTIONS.map(([value, label]) => <option key={value} value={String(value)}>{label}</option>)}
                  </select>
                </Field>
              ) : null}
              {values.frequency === "mensal" ? (
                <Field label="Dia do mês" id={`${baseId}-mes`}>
                  <select id={`${baseId}-mes`} className={SELECT_CLASS} value={values.monthDay} onChange={(event) => set("monthDay", event.target.value)}>
                    {MONTH_DAYS.map((day) => <option key={day} value={String(day)}>{day}</option>)}
                  </select>
                </Field>
              ) : null}
              <Field label="Horário" id={`${baseId}-hora`}>
                <Input id={`${baseId}-hora`} type="time" className="h-11" value={values.localTime} aria-invalid={timeError ? true : undefined}
                  aria-describedby={`${baseId}-hora-ajuda`} onChange={(event) => set("localTime", event.target.value)} />
              </Field>
            </div>
            <p id={`${baseId}-hora-ajuda`} className={timeError ? "text-xs text-danger" : "text-xs text-muted-foreground"}>
              {timeError ?? (schedule ? `Horário no fuso da empresa (${schedule.timeZone}).` : "Horário no fuso da empresa; o fuso aparece na prévia da autorização.")}
            </p>

            <fieldset className="space-y-2" aria-describedby={recipientsError ? `${baseId}-quem-erro` : undefined}>
              <legend className="text-sm font-medium text-foreground">Quem recebe</legend>
              {members.failed ? (
                <p className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
                  Não foi possível ler a lista de pessoas da empresa. Sem ela não dá para escolher quem recebe: tente de novo em instantes ou peça acesso à lista de pessoas a quem administra a empresa.
                </p>
              ) : !members.ready ? (
                <p role="status" className="text-sm text-muted-foreground">Carregando as pessoas…</p>
              ) : (
                <ul className="space-y-1">
                  {[...members.members.map((member) => ({ id: member.id, name: member.name, role: member.role })), ...strangers.map((id) => ({ id, name: members.nameOf(id) ?? "Pessoa da empresa", role: "fora da lista de ativos" }))].map((person) => {
                    const checked = values.recipients.includes(person.id);
                    return (
                      <li key={person.id}>
                        <label className="flex min-h-11 items-center gap-3 rounded-md border border-border px-3 py-2 text-sm">
                          <input type="checkbox" name={person.id} className="size-4" checked={checked} disabled={!checked && full} onChange={(event) => toggleRecipient(person.id, event.target.checked)} />
                          <span className="min-w-0 flex-1 text-foreground">{person.name}</span>
                          <span className="text-xs text-muted-foreground">{person.role}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p className="text-xs text-muted-foreground">{`${values.recipients.length} de ${SCHEDULE_MAX_RECIPIENTS} pessoas escolhidas`}</p>
              {full ? <p className="text-xs text-muted-foreground">Um envio tem de 1 a {SCHEDULE_MAX_RECIPIENTS} destinatários. Para mais gente, crie outro envio.</p> : null}
              {recipientsError ? <p id={`${baseId}-quem-erro`} role="alert" className="text-xs text-danger">{recipientsError}</p> : null}
              <p className="text-xs text-muted-foreground">Só pessoas ativas da empresa. Cada uma recebe um e-mail só com o link; o arquivo é gerado com o acesso dela.</p>
            </fieldset>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
