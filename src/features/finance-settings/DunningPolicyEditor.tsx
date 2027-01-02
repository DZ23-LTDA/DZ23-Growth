import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { ChangedMeanwhile } from "@/components/ds/ChangedMeanwhile";
import { Field } from "@/components/ds/Field";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useAccess } from "@/features/access/useAccess";
import { timezoneOptionLabel } from "@/pages/settings/business-timezones";

import { DUNNING_CHANNELS, DUNNING_TEMPLATE_KEYS, errorMessage, isChangedMeanwhile, type DunningChannel, type DunningPolicy, type DunningTemplateKey, type SavedDunningPolicy } from "./api";
import {
  CHANNEL_LABELS,
  MAX_STEPS,
  TEMPLATE_LABELS,
  WHATSAPP_OPT_OUT,
  WINDOW_MAX,
  WINDOW_MIN,
  checkDunning,
  draftFromPolicy,
  dunningDifferences,
  newStepKey,
  offsetPhrase,
  parseOffset,
  previewMessage,
  rebaseDraft,
  removedOffsets,
  type PolicyDraft,
  type StepDraft,
} from "./dunning-model";
import { InlineError, NativeSelect, ReadOnlyNote } from "./fields";
import { useCompanyName, useCompanyTimezone, useDunningPolicy, useFinanceSettingsCompanyId, useReloadDunningPolicy, useSaveDunningPolicy } from "./hooks";

/** Explicação do horário fixo, no fuso da empresa (que se muda em Configurações › Dados da empresa). */
function TimingExplanation({ start, end, allowSunday, timezone }: { start: string; end: string; allowSunday: boolean; timezone: string | null }) {
  const zone = timezone ? `no horário de ${timezoneOptionLabel(timezone)}` : "no horário da sua empresa";
  return (
    <div className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm" data-testid="horario-fixo">
      <p>
        <strong>Como o horário funciona.</strong> Cada passo sai no dia combinado, <strong>a partir das {start}</strong>, {zone}, e nunca depois das {end}.
        {allowSunday ? "" : " Passo que cair no domingo sai na segunda-feira."}
      </p>
      <p className="text-muted-foreground">
        Você não escolhe a hora de cada mensagem: o DZ23 usa sempre o começo desta janela, para ninguém ser incomodado fora do expediente.
        O fuso se muda em <Link to="/dashboard/configuracoes?section=empresa" className="font-medium underline underline-offset-2">Configurações › Dados da empresa</Link>.
      </p>
    </div>
  );
}

function StepCard({ step, index, canEdit, canRemove, error, onChange, onRemove }: {
  step: StepDraft; index: number; canEdit: boolean; canRemove: boolean; error: string[] | undefined;
  onChange: (patch: Partial<StepDraft>) => void; onRemove: () => void;
}) {
  const offset = parseOffset(step.offsetText);
  const errorId = `${step.key}-erro`;
  return (
    <li className="space-y-3 rounded-lg border border-border bg-card p-4" aria-label={`Passo ${index + 1}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold">Passo {index + 1}</p>
          <p className="text-sm text-muted-foreground">{offset === null ? "Informe os dias" : offsetPhrase(offset)}</p>
        </div>
        {canEdit ? (
          <Button type="button" size="sm" variant="outline" disabled={!canRemove} onClick={onRemove} aria-label={`Tirar o passo ${index + 1}`}>
            <Trash2 className="size-4" aria-hidden="true" /> Tirar
          </Button>
        ) : null}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Dias em relação ao vencimento">
          <Input inputMode="numeric" value={step.offsetText} disabled={!canEdit} onChange={(e) => onChange({ offsetText: e.target.value })} aria-invalid={Boolean(error)} aria-describedby={error ? errorId : `${step.key}-dica`} />
        </Field>
        <Field label="Texto da mensagem">
          <NativeSelect value={step.templateKey} disabled={!canEdit} onChange={(e) => onChange({ templateKey: e.target.value as DunningTemplateKey })}>
            {DUNNING_TEMPLATE_KEYS.map((key) => <option key={key} value={key}>{TEMPLATE_LABELS[key]}</option>)}
          </NativeSelect>
        </Field>
      </div>
      <p id={`${step.key}-dica`} className="-mt-2 text-xs text-muted-foreground">Negativo é antes do vencimento (−3), zero é no dia, positivo é depois (5). Vencimento em fim de semana ou feriado bancário, a partir de 01/01/2027: os dias de depois contam do próximo dia útil.</p>
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Canais</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-1">
          {DUNNING_CHANNELS.map((channel) => (
            <label key={channel} className="flex min-h-9 items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                disabled={!canEdit}
                checked={step.channels.includes(channel)}
                onChange={(e) => onChange({ channels: e.target.checked ? [...step.channels, channel] : step.channels.filter((c) => c !== channel) })}
              />
              {CHANNEL_LABELS[channel]}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input type="checkbox" className="size-4" disabled={!canEdit} checked={step.attachCharge} onChange={(e) => onChange({ attachCharge: e.target.checked })} />
        Levar o link da cobrança para pagar
      </label>
      <InlineError id={errorId}>{error?.join(" ")}</InlineError>
    </li>
  );
}

function PreviewSection({ draft, companyName }: { draft: PolicyDraft; companyName: string }) {
  const [stepKey, setStepKey] = useState("");
  const [channelPick, setChannelPick] = useState<DunningChannel | "">("");
  const step = draft.steps.find((s) => s.key === stepKey) ?? draft.steps[0];
  const channels = step?.channels ?? [];
  const channel = (channelPick && channels.includes(channelPick) ? channelPick : channels[0]) as DunningChannel | undefined;
  const offset = step ? parseOffset(step.offsetText) : null;
  const preview = step && channel && offset !== null ? previewMessage({ offsetDays: offset, templateKey: step.templateKey, attachCharge: step.attachCharge }, channel, companyName) : null;

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="regua-previa">
      <div>
        <h3 id="regua-previa" className="text-base font-semibold">Prévia da mensagem</h3>
        <p className="text-sm text-muted-foreground">Exemplo com dados inventados (Maria, R$ 350,00). A mensagem real nunca leva CPF nem CNPJ.</p>
      </div>
      {!step || channels.length === 0 || offset === null ? (
        <p className="text-sm text-muted-foreground">Complete um passo (dias e canal) para ver a prévia.</p>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Passo">
              <NativeSelect value={step.key} onChange={(e) => setStepKey(e.target.value)}>
                {draft.steps.map((s, i) => { const o = parseOffset(s.offsetText); return <option key={s.key} value={s.key}>{`Passo ${i + 1}${o === null ? "" : ` — ${offsetPhrase(o).toLowerCase()}`}`}</option>; })}
              </NativeSelect>
            </Field>
            <Field label="Canal">
              <NativeSelect value={channel} onChange={(e) => setChannelPick(e.target.value as DunningChannel)}>
                {channels.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
              </NativeSelect>
            </Field>
          </div>
          {preview ? (
            <div className="space-y-2 rounded-md border border-border bg-background p-3 text-sm" data-testid="previa-regua">
              {preview.subject ? <p><span className="text-muted-foreground">Assunto: </span><strong>{preview.subject}</strong></p> : null}
              <p className="whitespace-pre-line break-words">{preview.body}</p>
              {preview.params ? (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  {preview.params.map((p) => (
                    <div key={p.slot} className="contents">
                      <dt className="font-mono text-xs text-muted-foreground">{p.slot}</dt>
                      <dd>{p.meaning}: <span className="font-medium">{p.value}</span></dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

/** Configurações › Régua de cobrança: passos com dia relativo ao vencimento, canais, janela de envio, WhatsApp e prévia dos textos. */
export function DunningPolicyEditor() {
  // Trocou de empresa: o que se digitou para uma nunca vai para a outra.
  return <DunningPolicyForm key={useFinanceSettingsCompanyId()} />;
}

function DunningPolicyForm() {
  const { can } = useAccess();
  const canEdit = can("finance_setup", "edit");
  const query = useDunningPolicy();
  const save = useSaveDunningPolicy();
  const companyName = useCompanyName();
  const timezone = useCompanyTimezone(can("settings", "view"));
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = query.data;
  /** FIX-REV-E: a régua que a pessoa viu por último; a versão dela vai ao salvar. */
  const [base, setBase] = useState<SavedDunningPolicy | null>(null);
  const [touched, setTouched] = useState(false);
  const [changed, setChanged] = useState(false);
  const reload = useReloadDunningPolicy();

  const adopt = (policy: SavedDunningPolicy) => {
    setBase(policy);
    setDraft(draftFromPolicy(policy));
    setTouched(false);
    setChanged(false);
    setError(null);
  };
  // A tela só acompanha uma releitura enquanto ninguém mexeu: depois disso, o que se digitou não some.
  useEffect(() => {
    if (!saved || touched) return;
    setBase(saved);
    setDraft(draftFromPolicy(saved));
  }, [saved, touched]);

  const check = useMemo(() => (draft ? checkDunning(draft) : null), [draft]);
  const removed = useMemo(() => (base && check?.policy ? removedOffsets(base.steps, check.policy.steps) : []), [base, check]);

  const edit = (update: (draft: PolicyDraft | null) => PolicyDraft | null) => {
    setTouched(true);
    setDraft(update);
  };
  const patch = (change: Partial<PolicyDraft>) => edit((d) => (d ? { ...d, ...change } : d));
  const patchStep = (key: string, change: Partial<StepDraft>) => edit((d) => (d ? { ...d, steps: d.steps.map((s) => (s.key === key ? { ...s, ...change } : s)) } : d));
  const addStep = () => edit((d) => {
    if (!d || d.steps.length >= MAX_STEPS) return d;
    const used = new Set(d.steps.map((s) => parseOffset(s.offsetText)));
    let next = (Math.max(...d.steps.map((s) => parseOffset(s.offsetText) ?? 0), 0)) + 5;
    while (used.has(next) && next < 120) next += 1;
    return { ...d, steps: [...d.steps, { key: newStepKey(), offsetText: String(next), channels: ["email"], templateKey: "atraso_leve", attachCharge: true }] };
  });

  const submit = async (policy: DunningPolicy) => {
    setError(null);
    setChanged(false);
    try {
      adopt(await save.mutateAsync({ ...policy, ...(base?.version ? { version: base.version } : {}) }));
      toast.success("Régua salva.");
    } catch (e) {
      const message = errorMessage(e);
      if (isChangedMeanwhile(e) && base) {
        try {
          const fresh = await reload();
          setDraft((d) => (d ? rebaseDraft(d, base, fresh) : d));
          setBase(fresh);
          setChanged(true);
        } catch {
          setError(`${message} Não foi possível carregar os valores atuais agora; o que você digitou continua aqui.`);
          return;
        }
      }
      setError(message);
    }
  };

  return (
    <div className="space-y-4">
      {!canEdit ? <ReadOnlyNote /> : null}
      <ScreenBody query={query} isEmpty={() => false} empty={{ title: "Sem régua" }} loadingTitle="Carregando a régua de cobrança…">
        {draft && check ? (
          <form className="space-y-5" noValidate onSubmit={(e) => { e.preventDefault(); if (check.policy) void submit(check.policy); }}>
            <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="regua-geral">
              <div className="flex items-start gap-3">
                <Switch checked={draft.active} disabled={!canEdit} aria-labelledby="regua-ligada" onCheckedChange={(checked) => patch({ active: checked })} />
                <div>
                  <h3 id="regua-ligada" className="text-base font-semibold">Régua de cobrança {draft.active ? "ligada" : "desligada"}</h3>
                  <p id="regua-geral" className="text-sm text-muted-foreground">Avisa o cliente sozinha, antes e depois do vencimento. Quem já pagou não recebe; o cliente pode pedir para sair.</p>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Começa a enviar às">
                  <Input type="time" min={WINDOW_MIN} max={WINDOW_MAX} value={draft.quietStart} disabled={!canEdit} onChange={(e) => patch({ quietStart: e.target.value })} />
                </Field>
                <Field label="Para de enviar às">
                  <Input type="time" min={WINDOW_MIN} max={WINDOW_MAX} value={draft.quietEnd} disabled={!canEdit} onChange={(e) => patch({ quietEnd: e.target.value })} />
                </Field>
              </div>
              <label className="flex min-h-9 items-center gap-2 text-sm">
                <input type="checkbox" className="size-4" disabled={!canEdit} checked={draft.allowSunday} onChange={(e) => patch({ allowSunday: e.target.checked })} />
                Enviar também aos domingos
              </label>
              <TimingExplanation start={draft.quietStart} end={draft.quietEnd} allowSunday={draft.allowSunday} timezone={timezone.data ?? null} />
            </section>

            <section className="space-y-3" aria-labelledby="regua-passos">
              <h3 id="regua-passos" className="text-base font-semibold">Passos</h3>
              <ol className="space-y-3">
                {draft.steps.map((step, index) => (
                  <StepCard
                    key={step.key}
                    step={step}
                    index={index}
                    canEdit={canEdit}
                    canRemove={draft.steps.length > 1}
                    error={check.steps.get(step.key)}
                    onChange={(change) => patchStep(step.key, change)}
                    onRemove={() => edit((d) => (d ? { ...d, steps: d.steps.filter((s) => s.key !== step.key) } : d))}
                  />
                ))}
              </ol>
              {canEdit ? (
                <Button type="button" variant="outline" onClick={addStep} disabled={draft.steps.length >= MAX_STEPS}>
                  <Plus className="size-4" aria-hidden="true" /> Adicionar passo
                </Button>
              ) : null}
              {removed.length > 0 ? (
                <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
                  Você tirou {removed.length === 1 ? "um passo" : `${removed.length} passos`} ({removed.map((o) => offsetPhrase(o).toLowerCase()).join("; ")}). As mensagens dele{removed.length === 1 ? "" : "s"} que ainda não saíram serão canceladas ao salvar.
                </p>
              ) : null}
            </section>

            <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="regua-whatsapp">
              <div>
                <h3 id="regua-whatsapp" className="text-base font-semibold">WhatsApp</h3>
                <p className="text-sm text-muted-foreground">
                  O WhatsApp só envia mensagem de cobrança por modelo aprovado pela Meta, com {"{{1}}"} nome, {"{{2}}"} empresa, {"{{3}}"} valor, {"{{4}}"} vencimento e {"{{5}}"} link, terminando com “{WHATSAPP_OPT_OUT}”. Deixe o nome vazio para desligar o WhatsApp.
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Nome do modelo aprovado">
                  <Input value={draft.whatsappTemplateName} disabled={!canEdit} autoCapitalize="none" spellCheck={false} onChange={(e) => patch({ whatsappTemplateName: e.target.value })} />
                </Field>
                <Field label="Idioma do modelo">
                  <Input value={draft.whatsappTemplateLanguage} disabled={!canEdit} onChange={(e) => patch({ whatsappTemplateLanguage: e.target.value })} />
                </Field>
              </div>
            </section>

            <PreviewSection draft={draft} companyName={companyName} />

            {check.general.length > 0 ? (
              <ul className="space-y-1" aria-label="O que ajustar">
                {check.general.map((m) => <li key={m}><InlineError>{m}</InlineError></li>)}
              </ul>
            ) : null}
            {check.warnings.map((m) => <p key={m} role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">{m}</p>)}
            {error && changed && base ? (
              <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">
                <p>{error}</p>
                <ChangedMeanwhile rows={dunningDifferences(base, draft)} busy={save.isPending} onKeepCurrent={() => adopt(base)} />
              </div>
            ) : <InlineError>{error}</InlineError>}
            {canEdit ? <Button type="submit" disabled={!check.policy || save.isPending}>{save.isPending ? "Salvando…" : "Salvar régua"}</Button> : null}
          </form>
        ) : null}
      </ScreenBody>
    </div>
  );
}
