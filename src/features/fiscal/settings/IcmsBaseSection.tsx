import { Loader2 } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { useBusinessDayField } from "@/hooks/useBusinessDay";
import { formatBRL, fromCents } from "@/lib/money";

import {
  ICMS_BASE_CONFIRMED_BY_MAX, ICMS_BASE_CONFIRMED_BY_MIN, ICMS_BASE_EXCEPTION_KINDS, ICMS_BASE_EXCEPTION_LABELS, ICMS_BASE_REASON_MAX, ICMS_BASE_REASON_MIN, icmsBaseExceptionRisk,
  type IcmsBaseAct, type IcmsBaseAnswer, type IcmsBaseExampleSide, type IcmsBaseExceptionKind,
} from "../../../../backend/shared/src/icms-base-choice";
import { UFS } from "../../../../backend/shared/src/state-registration";
import { fiscalErrorInfo } from "../api";
import { dateBr } from "../format";

import { ActorLabel } from "./ActorName";
import type { IcmsBaseChoice, IcmsBaseView } from "./api";
import { useIcmsBase, useRefreshFiscalSetup, useSaveIcmsBase } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote } from "./shared";

const ANSWER_LABEL: Record<IcmsBaseAnswer, string> = { dentro: "Dentro da base do ICMS", fora: "Fora da base do ICMS" };
const brl = (cents: number) => formatBRL(fromCents(cents));
const choicesOf = (view: IcmsBaseView, uf: string) => view.choices.filter((choice) => choice.match.ufOrigin === uf);

/** O que o estado publicou e responde no dia `on`; antes de a cobrança começar, o que responde quando ela começar. */
function actOn(view: IcmsBaseView, uf: string, on: string): IcmsBaseAct | null {
  const day = on > view.startsOn ? on : view.startsOn;
  return view.acts.find((act) => act.uf === uf && act.validFrom <= day && (act.validTo === null || day < act.validTo)) ?? null;
}

/**
 * PEND-257 — a CBS e o IBS entram ou não na base do ICMS, por estado. Onde o estado publicou ato ou orientação, vale o que ele publicou; onde não há norma conferida, a tela diz isso e a empresa
 * responde, sem sugestão, com o motivo, de hoje em diante. Orientação sem lei nem decreto aceita exceção, só do dono ou do contador, com o motivo e o aviso de risco. O exemplo vem pronto do servidor; a tela não calcula imposto.
 */
export function IcmsBaseSection() {
  const { can } = useAccess();
  const view = useIcmsBase();
  return (
    <SettingsSection
      id="base-do-icms"
      title="CBS e IBS na base do ICMS"
      description="Cada estado decide se o ICMS é calculado também sobre a CBS e o IBS. Onde não há norma do estado conferida no DZ23, a resposta é da sua empresa, com o contador. Sem resposta, o DZ23 não calcula a venda nem a nota desse estado quando a CBS e o IBS são cobrados."
    >
      {view.isPending ? <SectionLoading title="Carregando as escolhas por estado…" /> : null}
      {view.isError ? <SectionProblem error={view.error} onRetry={() => void view.refetch()} /> : null}
      {view.data && !view.data.applies ? (
        <p className="text-sm">No regime de hoje, a sua empresa não cobra CBS e IBS separados do preço. Ela não precisa escolher.</p>
      ) : null}
      {view.data?.applies ? (
        <>
          <Explanation view={view.data} />
          <States view={view.data} />
          {can("fiscal_setup", "edit")
            ? <ChoiceForm view={view.data} />
            : <ReadOnlyNote>Só o dono da empresa ou quem cuida do fiscal faz esta escolha. Peça a quem administra a empresa.</ReadOnlyNote>}
        </>
      ) : null}
    </SettingsSection>
  );
}

function Explanation({ view: { example, startsOn } }: { view: IcmsBaseView }) {
  return (
    <div className="space-y-3 text-sm">
      <p>
        O preço combinado com o cliente não muda. Muda quanto dele é ICMS e, por isso, quanto fica para a empresa. O exemplo mostra as duas contas; o DZ23 não indica qual usar: quem
        decide é o estado. Só faz diferença nas vendas a partir de {dateBr(startsOn)}, quando a CBS e o IBS começam a ser cobrados.
      </p>
      {example ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Example title="Dentro da base do ICMS" label="Exemplo com a CBS e o IBS dentro da base do ICMS" priceCents={example.priceCents} side={example.dentro} />
            <Example title="Fora da base do ICMS" label="Exemplo com a CBS e o IBS fora da base do ICMS" priceCents={example.priceCents} side={example.fora} />
          </div>
          <p className="text-muted-foreground">Exemplo com ICMS de {example.icmsPercent}% e o imposto já dentro do preço. Na sua venda, o DZ23 usa os impostos de cada produto.</p>
        </>
      ) : null}
      <p className="font-medium">Confirme com o seu contador antes de responder.</p>
    </div>
  );
}

function Example({ title, label, priceCents, side }: { title: string; label: string; priceCents: number; side: IcmsBaseExampleSide }) {
  const rows: ReadonlyArray<readonly [string, number]> = [["O cliente paga", priceCents], ["ICMS", side.icmsCents], ["CBS e IBS", side.cbsIbsCents], ["Sobra para a empresa", side.keepsCents]];
  return (
    <div role="group" aria-label={label} className="space-y-1 rounded-md bg-muted px-3 py-2">
      <p className="font-medium">{title}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
        {rows.map(([name, cents]) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd className="text-right font-medium tabular-nums">{brl(cents)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const period = (from: string, to: string | null) => `a partir de ${dateBr(from)}${to ? `, até antes de ${dateBr(to)}` : ""}`;

function States({ view }: { view: IcmsBaseView }) {
  const states = [...new Set([...view.companyStates, ...view.choices.flatMap((choice) => (typeof choice.match.ufOrigin === "string" ? [choice.match.ufOrigin] : []))])];
  if (states.length === 0) return <p className="text-sm text-muted-foreground">Nenhum estabelecimento tem o estado preenchido. Complete o endereço em Estabelecimentos.</p>;
  return (
    <section aria-label="Situação por estado" className="space-y-3 border-t border-border pt-4">
      <h3 className="font-semibold">Situação por estado</h3>
      <ul aria-label="Estados da sua empresa" className="space-y-3">
        {states.map((uf) => {
          const act = actOn(view, uf, view.today);
          const choices = choicesOf(view, uf);
          return (
            <li key={uf} className="space-y-1 rounded-md border border-border p-3 text-sm">
              <span className="font-semibold">{uf}</span>
              {act ? <p>{ANSWER_LABEL[act.answer]}, {period(act.validFrom, act.validTo)}. {act.guidance ? <>{act.act}. Ela não cita lei nem decreto: confirme com o contador. Se uma venda já confirmada usou a outra resposta, a nota sai, com um aviso.</> : <>Regra do estado: {act.act}.</>}</p> : null}
              {!act ? <p className={choices.length === 0 ? "font-medium" : "text-muted-foreground"}>Não há norma deste estado conferida no DZ23.{choices.length === 0 ? " Falta a resposta da sua empresa." : ""}</p> : null}
              {choices.map((choice) => <ChoiceLine key={`${choice.id}-${choice.version}`} choice={choice} />)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** O aviso de risco da exceção fica sempre à vista, no formulário e na lista. */
const RiskNote = ({ uf }: { uf: string }) => <p role="note" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">{icmsBaseExceptionRisk(uf)}</p>;

function ChoiceLine({ choice }: { choice: IcmsBaseChoice }) {
  if (choice.exception) {
    return (
      <div className="space-y-1">
        <p><span className="font-medium">Exceção à orientação do estado:</span> {ANSWER_LABEL[choice.answer].toLowerCase().replace("icms", "ICMS")}, {period(choice.validFrom, choice.validTo)}.</p>
        <p className="break-words text-muted-foreground">{ICMS_BASE_EXCEPTION_LABELS[choice.exception.kind]}, confirmada por {choice.exception.confirmedBy}. Motivo: {choice.notes}</p>
        <p className="text-muted-foreground">Registrada por <ActorLabel name={choice.validatedByName ?? null} id={choice.source.validatedBy ?? ""} />.</p>
        <RiskNote uf={String(choice.match.ufOrigin ?? "")} />
      </div>
    );
  }
  return (
    <div>
      <p>{ANSWER_LABEL[choice.answer]}, {period(choice.validFrom, choice.validTo)}. Escolha da empresa.</p>
      <p className="break-words text-muted-foreground">Motivo: {choice.notes}</p>
      <p className="text-muted-foreground">
        Registrada por <ActorLabel name={choice.validatedByName ?? null} id={choice.source.validatedBy ?? ""} />. {choice.accountantConfirmed ? "Confirmada com o contador." : "Ainda não confirmada com o contador."}
      </p>
    </div>
  );
}

function ChoiceForm({ view }: { view: IcmsBaseView }) {
  const baseId = useId();
  const save = useSaveIcmsBase();
  const refresh = useRefreshFiscalSetup();
  const busy = useRef(false);
  const from = useBusinessDayField();
  const [uf, setUf] = useState(() => {
    const open = view.companyStates.filter((state) => actOn(view, state, view.today) === null);
    return open.find((state) => choicesOf(view, state).length === 0) ?? open[0] ?? "";
  });
  const [answer, setAnswer] = useState<IcmsBaseAnswer | "">("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [kind, setKind] = useState<IcmsBaseExceptionKind | "">("");
  const [confirmedBy, setConfirmedBy] = useState("");
  const [lastDay, setLastDay] = useState("");
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const act = uf === "" ? null : actOn(view, uf, from.value);
  const running = choicesOf(view, uf).some((choice) => choice.exception && (choice.validTo === null || choice.validTo > from.value));
  const mayExcept = act?.guidance === true && view.mayMakeException === true;
  const excepting = act !== null && answer !== "" && answer !== act.answer;
  const returning = act !== null && answer === act.answer;
  const refuse = (message: string) => setProblem((current) => ({ message, nonce: (current?.nonce ?? 0) + 1 }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy.current) return;
    setSaved(null);
    setProblem(null);
    const day = from.current();
    const validFrom = act && day !== "" && day < act.validFrom ? act.validFrom : day;
    if (uf === "") return refuse("Escolha o estado.");
    if (answer === "") return refuse("Escolha dentro ou fora da base do ICMS.");
    if (validFrom === "") return refuse("Escolha a partir de que dia vale.");
    if (excepting && kind === "") return refuse("Diga se é decisão judicial ou orientação do contador.");
    if (excepting && confirmedBy.trim().length < ICMS_BASE_CONFIRMED_BY_MIN) return refuse("Diga quem confirmou a exceção.");
    if (excepting && lastDay !== "" && lastDay < validFrom) return refuse(`O último dia precisa ser ${dateBr(validFrom)} ou depois.`);
    if (reason.trim().length < ICMS_BASE_REASON_MIN) return refuse(`Escreva o motivo da escolha, com pelo menos ${ICMS_BASE_REASON_MIN} letras.`);
    busy.current = true;
    try {
      await save.mutateAsync({ uf, answer, validFrom, reason: reason.trim(), accountantConfirmed: act ? false : confirmed, seen: choicesOf(view, uf).map((choice) => `${choice.id}@v${choice.version}`),
        ...(excepting && kind !== "" ? { exception: { kind, confirmedBy: confirmedBy.trim(), lastDay: lastDay || null } } : {}) });
      setSaved(`${excepting ? "Exceção registrada" : returning ? "Exceção encerrada" : "Escolha salva"} para ${uf}. Vale a partir de ${dateBr(validFrom)}. Venda já confirmada e nota já emitida ficam como estão.`);
      setAnswer("");
      setReason("");
      setConfirmed(false);
      setKind("");
      setConfirmedBy("");
      setLastDay("");
    } catch (error) {
      const stale = (error as { details?: { serverCode?: string } } | null)?.details?.serverCode === "TAX_RULE_VERSION_CONFLICT";
      if (stale) refresh();
      refuse(`${fiscalErrorInfo(error).message}${stale ? " A lista foi recarregada: confira e salve de novo se ainda for o caso." : ""}`);
    } finally {
      busy.current = false;
    }
  };

  return (
    <form aria-label="Escolher para um estado" noValidate className="space-y-4 border-t border-border pt-4" onSubmit={(event) => void submit(event)}>
      <h3 className="font-semibold">Escolher para um estado</h3>
      {saved ? <SuccessNote>{saved}</SuccessNote> : null}
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      <Field label="Estado" className="max-w-xs">
        <NativeSelect value={uf} onChange={(event) => { setUf(event.target.value); setAnswer(""); setSaved(null); setProblem(null); }}>
          <option value="">Escolha o estado</option>
          {UFS.map((state) => <option key={state} value={state}>{state}</option>)}
        </NativeSelect>
      </Field>
      {act ? (
        <p className="text-sm">{uf} já respondeu{act.guidance ? "" : " por ato oficial"}: {ANSWER_LABEL[act.answer].toLowerCase().replace("icms", "ICMS")}, {period(act.validFrom, act.validTo)} ({act.act}).{mayExcept ? "" : " Não há o que escolher."}</p>
      ) : null}
      {act?.guidance && !mayExcept ? <p className="text-sm text-muted-foreground">Se há decisão judicial ou orientação do contador para usar a outra resposta, só o dono da empresa ou o contador registra a exceção.</p> : null}
      {mayExcept ? <p className="text-sm">É uma orientação, sem lei nem decreto. Se há decisão judicial ou orientação do contador para usar a outra resposta, registre uma exceção.{running ? " Para voltar a seguir o estado, marque a resposta dele." : ""}</p> : null}
      {!act || mayExcept ? (
        <>
          <RadioGroup value={answer} onValueChange={(value) => setAnswer(value as IcmsBaseAnswer)} aria-label="A CBS e o IBS entram na base do ICMS?">
            {(["dentro", "fora"] as const).filter((value) => !act || running || value !== act.answer).map((value) => (
              <div key={value} className="flex items-center gap-2">
                <RadioGroupItem id={`${baseId}-${value}`} value={value} />
                <Label htmlFor={`${baseId}-${value}`}>{ANSWER_LABEL[value]}</Label>
              </div>
            ))}
          </RadioGroup>
          <div className="max-w-xs space-y-1">
            <Field label="Vale a partir de"><Input type="date" min={from.day.today || undefined} value={from.value} onChange={(event) => from.set(event.target.value)} /></Field>
            <BusinessDayNotice day={from.day} />
            <p className="text-sm text-muted-foreground">Vale para as vendas confirmadas daí em diante. Venda já confirmada e nota já emitida ficam como estão.</p>
          </div>
          {excepting && act ? (
            <>
              <RadioGroup value={kind} onValueChange={(value) => setKind(value as IcmsBaseExceptionKind)} aria-label="Por que a empresa não segue a orientação do estado?">
                {ICMS_BASE_EXCEPTION_KINDS.map((value) => (
                  <div key={value} className="flex items-center gap-2">
                    <RadioGroupItem id={`${baseId}-${value}`} value={value} />
                    <Label htmlFor={`${baseId}-${value}`}>{ICMS_BASE_EXCEPTION_LABELS[value]}</Label>
                  </div>
                ))}
              </RadioGroup>
              <Field label="Quem confirmou" className="max-w-md"><Input value={confirmedBy} maxLength={ICMS_BASE_CONFIRMED_BY_MAX} onChange={(event) => setConfirmedBy(event.target.value)} /></Field>
              <Field label="Último dia da exceção (opcional)" className="max-w-xs"><Input type="date" min={act.validFrom} value={lastDay} onChange={(event) => setLastDay(event.target.value)} /></Field>
              <RiskNote uf={uf} />
            </>
          ) : null}
          <Field label={excepting ? "Motivo da exceção" : returning ? "Motivo para voltar a seguir o estado" : "Motivo da escolha"}><Textarea value={reason} maxLength={ICMS_BASE_REASON_MAX} onChange={(event) => setReason(event.target.value)} /></Field>
          {!act ? <div className="flex items-start gap-2">
            <Checkbox id={`${baseId}-contador`} checked={confirmed} onCheckedChange={(value) => setConfirmed(value === true)} className="mt-0.5" />
            <Label htmlFor={`${baseId}-contador`}>Já confirmei esta escolha com o contador</Label>
          </div> : null}
          {!act && !confirmed ? <p className="text-sm text-muted-foreground">Sem a confirmação, a escolha vale, mas fica marcada como não confirmada até você salvar de novo.</p> : null}
          <Button type="submit" disabled={save.isPending} aria-busy={save.isPending}>
            {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {excepting ? "Registrar exceção" : returning ? "Voltar a seguir o estado" : "Salvar escolha"}{uf && !returning ? ` para ${uf}` : ""}
          </Button>
        </>
      ) : null}
    </form>
  );
}
