import { ExternalLink, Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays, type BusinessDay } from "@/hooks/useBusinessDay";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { fiscalErrorInfo } from "../api";
import { dayForSave } from "../day";
import { dateBr } from "../format";

import {
  IBS_CBS_FIRST_DAY,
  optionWindowOf,
  TAX_REGIMES,
  TAX_REGIME_LABELS,
  asksIbsCbsOption,
  optionRuns,
  optionSemesters,
  optionSignature,
  versionOn,
  type FiscalProfileVersion,
  type FiscalProfileView,
  type IbsCbsRegime,
  type OptionRun,
  type TaxRegime,
} from "./api";
import { useChangeRegime, useFiscalProfile, useReleaseStatus } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { FIELD_ERROR } from "./text";

/** Último dia em que uma versão vale (`validTo` é exclusivo: o primeiro dia da versão seguinte). */
function lastDay(validTo: string): string {
  const [year, month, day] = validTo.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day - 1));
  return date.toISOString().slice(0, 10);
}

function versionLine(version: FiscalProfileVersion): string {
  const label = TAX_REGIME_LABELS[version.regime];
  return version.validTo === null ? `${label} — a partir de ${dateBr(version.validFrom)}` : `${label} — de ${dateBr(version.validFrom)} até ${dateBr(lastDay(version.validTo))}`;
}

/** Texto da opção, em letras minúsculas, para frases ("por fora", "tudo na guia"). */
const OPTION_PHRASE: Record<IbsCbsRegime, string> = { regular: "regime regular", simples: "tudo na guia", simples_hibrido: "por fora" };
/** Texto da opção no início da linha do histórico. */
const OPTION_HEADLINE: Record<IbsCbsRegime, string> = { regular: "Regime regular", simples: "Tudo na guia do Simples", simples_hibrido: "Por fora" };

function runLine(run: OptionRun): string {
  const label = OPTION_HEADLINE[run.regime];
  return run.validTo === null ? `${label} — a partir de ${dateBr(run.validFrom)}` : `${label} — de ${dateBr(run.validFrom)} até ${dateBr(lastDay(run.validTo))}`;
}

/** O período em que a opção por fora vale de 2027 em diante (já registrada, mesmo que ainda no futuro); `null` = não há. */
function byForaRun(runs: readonly OptionRun[]): OptionRun | null {
  return runs.find((run) => run.regime === "simples_hibrido" && (run.validTo === null || run.validTo > IBS_CBS_FIRST_DAY)) ?? null;
}

const SIMPLES_PORTAL_URL = "https://www8.receita.fazenda.gov.br/simplesnacional/";

/**
 * F4-I5 — regime tributário por vigência ("a partir de"), com o histórico. Mudar o regime nunca edita o passado: o servidor
 * grava uma versão nova e as notas anteriores à data não mudam. Os códigos que decorrem do regime (CRT, PIS/COFINS, IBS/CBS)
 * seguem o padrão do regime, que o servidor confere.
 *
 * R27-A5: para o Simples (menos o MEI), a pergunta "CBS e IBS dentro da guia ou por fora", por semestre.
 */
export function RegimeSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  // FUSO-TELAS: o dia é o do ESTABELECIMENTO. Sem o fuso dele a tela avisa e não consulta nem sugere dia nenhum.
  const day = useBusinessDay({ timeZone: establishment.timeZone });
  const profile = useFiscalProfile(establishment.id, day.today);
  const current = profile.data?.profile ?? null;
  const showOption = current !== null && asksIbsCbsOption(current.regime);
  const byForaRegistered = profile.data ? byForaRun(optionRuns(profile.data.versions)) !== null : false;
  const onReload = async () => (await profile.refetch()).data ?? null;

  return (
    <SettingsSection id="regime" title="Regime tributário" description={`Regime de ${establishment.name}. Muda a partir de uma data: as versões anteriores ficam no histórico e as notas já emitidas não mudam.`}>
      <BusinessDayNotice day={day} />
      {day.state === "ready" && profile.isPending ? <SectionLoading title="Carregando o regime…" /> : null}
      {profile.isError ? <SectionProblem error={profile.error} onRetry={() => void profile.refetch()} /> : null}
      {profile.data ? (
        <>
          {profile.data.profile ? (
            <p className="text-sm font-medium">Regime em vigor: {TAX_REGIME_LABELS[profile.data.profile.regime]}, desde {dateBr(profile.data.profile.validFrom)}.</p>
          ) : (
            <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{profile.data.missing?.message ?? "Este estabelecimento ainda não tem regime tributário. Informe o regime e a data de início."}</p>
          )}
          {profile.data.versions.length > 0 ? (
            <ol aria-label="Histórico de regimes" className="space-y-1.5 text-sm">
              {[...profile.data.versions].sort((a, b) => b.validFrom.localeCompare(a.validFrom)).map((version) => (
                <li key={version.id} className="rounded-md border border-border p-2">
                  <span className="font-medium">{versionLine(version)}</span>
                  {version.reason ? <span className="block text-muted-foreground">Motivo: {version.reason}</span> : null}
                </li>
              ))}
            </ol>
          ) : null}
          {showOption && current ? (
            <CbsIbsOption
              establishmentId={establishment.id}
              profile={current}
              versions={profile.data.versions}
              today={day.today}
              chargeStartsOn={profile.data.chargeStartsOn}
              canEdit={canEdit}
              onReload={onReload}
            />
          ) : null}
          {canEdit ? <RegimeForm establishmentId={establishment.id} initialRegime={profile.data.profile?.regime ?? "simples_nacional"} versions={profile.data.versions} day={day} byForaRegistered={byForaRegistered} onReload={onReload} /> : null}
        </>
      ) : null}
    </SettingsSection>
  );
}

/* ------------------------------------------------------------------------------------------------
 * R27-A5 — CBS e IBS dentro da guia ou por fora
 * ---------------------------------------------------------------------------------------------- */

/**
 * JUNCAO-R27-W1: a nota de uma data já sai pelo DZ23? Quem responde é o servidor, que lê a trava; o motivo e o que fazer aparecem como ele
 * escreveu. `option` = "e se a empresa escolher isto?", antes de gravar. Sem resposta, a tela não diz que está liberada.
 */
function ReleaseNote({ establishmentId, on, option, byFora }: { establishmentId: string; on: string; option: IbsCbsRegime | null; byFora: boolean }) {
  const release = useReleaseStatus(establishmentId, on, option);
  if (release.isPending) return <p className="text-sm text-muted-foreground">Conferindo se a nota desta data já sai pelo DZ23…</p>;
  if (release.isError || release.data === null) {
    return (
      <div role="note" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
        <p>Não deu para conferir se a nota de 2027 já sai pelo DZ23. Não conte com isso antes de conferir.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void release.refetch()}>Conferir de novo</Button>
      </div>
    );
  }
  if (release.data.state === "liberada") return null;
  const headline = release.data.state === "parcial"
    ? "Por enquanto, nem toda nota desta data sai pelo DZ23."
    : byFora ? "Por enquanto, a nota de 2027 de quem optou por fora fica travada no DZ23." : "Mesmo com tudo na guia, a nota com data de 2027 ainda não sai pelo DZ23.";
  return (
    <div role="note" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <p><strong>{headline}</strong></p>
      {release.data.message ? <p>{release.data.message}</p> : null}
      <p>{release.data.nextStep ? <>O que fazer: {release.data.nextStep} </> : null}A liberação vem numa atualização do DZ23; não há como liberar por esta tela.</p>
    </div>
  );
}

interface CbsIbsOptionProps {
  establishmentId: string;
  profile: FiscalProfileVersion;
  versions: FiscalProfileView["versions"];
  today: string;
  /** Início da cobrança de CBS e IBS, do servidor. */
  chargeStartsOn: string | null;
  canEdit: boolean;
  /** Lê de novo o perfil no servidor; `null` = não deu para conferir. */
  onReload: () => Promise<FiscalProfileView | null>;
}

function CbsIbsOption({ establishmentId, profile, versions, today, chargeStartsOn, canEdit, onReload }: CbsIbsOptionProps) {
  const runs = optionRuns(versions);
  const inForce = runs.find((run) => run.validFrom <= today && (run.validTo === null || today < run.validTo)) ?? null;
  const byFora = byForaRun(runs);

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <h3 className="text-base font-semibold">CBS e IBS: dentro da guia ou por fora</h3>
      {inForce ? (
        <p className="text-sm font-medium">Opção de CBS e IBS em vigor: {inForce.regime === "simples" ? "tudo na guia do Simples" : OPTION_PHRASE[inForce.regime]}, desde {dateBr(inForce.validFrom)}.</p>
      ) : (
        <p className="text-sm font-medium">Nenhuma opção de CBS e IBS registrada para hoje: vale tudo na guia do Simples.</p>
      )}
      {chargeStartsOn !== null && today < chargeStartsOn ? (
        <p className="text-sm">CBS e IBS por fora só são cobrados desde {dateBr(chargeStartsOn)}. A opção feita em 2026 continua valendo; os efeitos dela ficam suspensos até {dateBr(lastDay(chargeStartsOn))}.</p>
      ) : null}
      {runs.length > 0 ? (
        <ol aria-label="Histórico da opção de CBS e IBS" className="space-y-1.5 text-sm">
          {[...runs].reverse().map((run) => (
            <li key={`${run.validFrom}-${run.regime}`} className="rounded-md border border-border p-2">
              <span className="font-medium">{runLine(run)}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {byFora ? <ReleaseNote establishmentId={establishmentId} on={byFora.validFrom > IBS_CBS_FIRST_DAY ? byFora.validFrom : IBS_CBS_FIRST_DAY} option={null} byFora /> : null}
      {canEdit ? (
        <OptionForm establishmentId={establishmentId} profile={profile} versions={versions} today={today} chargeStartsOn={chargeStartsOn} lockShownAbove={byFora !== null} onReload={onReload} />
      ) : (
        <ReadOnlyNote>Você pode ver a opção, mas não pode mudá-la: o seu acesso não inclui editar as configurações fiscais. Peça a quem administra a empresa.</ReadOnlyNote>
      )}
    </div>
  );
}

function OptionForm({ establishmentId, profile, versions, today, chargeStartsOn, lockShownAbove, onReload }: Omit<CbsIbsOptionProps, "canEdit"> & { lockShownAbove: boolean }) {
  const change = useChangeRegime(establishmentId);
  const semesters = optionSemesters(today, chargeStartsOn);
  const firstStart = semesters[0]!.start;
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [keeper] = useState(() => createIdempotencyKeeper("regime-opcao-cbs-ibs"));
  const [choice, setChoice] = useState<"simples" | "simples_hibrido">(() => (versionOn(versions, firstStart)?.ibsCbsRegime === "simples_hibrido" ? "simples_hibrido" : "simples"));
  const [chosenStart, setValidFrom] = useState(firstStart);
  // Virou o semestre com a tela aberta: a escolha que saiu da lista volta para o semestre em curso.
  const validFrom = semesters.some((item) => item.start === chosenStart) ? chosenStart : firstStart;
  const [note, setNote] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [errors, setErrors] = useState<{ understood?: string }>({});
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const [baseline, setBaseline] = useState(() => optionSignature(versions));
  const [done, setDone] = useState<{ choice: IbsCbsRegime; validFrom: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const semester = semesters.find((item) => item.start === validFrom) ?? semesters[0]!;
  const coverAtDate = versionOn(versions, validFrom);
  const notSimplesAtDate = coverAtDate === null || !asksIbsCbsOption(coverAtDate.regime);
  const byFora = choice === "simples_hibrido";

  const raise = (message: string) => {
    nonceRef.current += 1;
    setProblem({ message, nonce: nonceRef.current });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    setDone(null);
    const next: { understood?: string } = {};
    if (!understood) next.understood = "Marque que você entendeu que a escolha de verdade é feita no site da Receita.";
    setErrors(next);
    if (next.understood) return;
    // A data só pode ser um dos semestres oferecidos e a empresa tem de ser do Simples nela: o servidor confere de novo.
    if (!semesters.some((item) => item.start === validFrom) || coverAtDate === null || notSimplesAtDate) return;
    busyRef.current = true;
    setSaving(true);
    setProblem(null);
    try {
      // Antes de enviar: alguém mexeu na opção depois que esta tela abriu? Então mostra o que mudou e NÃO envia; o digitado fica.
      const fresh = await onReload();
      if (fresh === null) {
        raise("Não deu para conferir se outra pessoa mudou a opção. O que você digitou foi mantido; tente de novo em instantes.");
        return;
      }
      const signature = optionSignature(fresh.versions);
      if (signature !== baseline) {
        setBaseline(signature);
        const newest = optionRuns(fresh.versions).at(-1);
        raise(`A opção mudou enquanto você preenchia. Agora consta: ${newest ? runLine(newest) : "nenhuma opção registrada"}. O que você digitou foi mantido; confira a situação acima e confirme de novo se ainda fizer sentido.`);
        return;
      }
      const phrase = OPTION_PHRASE[choice];
      const trimmed = note.trim();
      const data = { regime: coverAtDate.regime as TaxRegime, validFrom, reason: `Opção de CBS e IBS: ${phrase}${trimmed ? ` — ${trimmed}` : ""}`, ibsCbsRegime: choice, expectedVersionId: versionOn(fresh.versions, validFrom)?.id ?? null };
      try {
        await change.mutateAsync({ data, idempotencyKey: keeper.keyFor(JSON.stringify(data)) });
      } catch (error) {
        const info = fiscalErrorInfo(error);
        raise(info.message);
        // Conflito (409) ou dado vencido: lê a situação de novo, para a próxima tentativa partir do que está gravado.
        const after = await onReload();
        if (after) setBaseline(optionSignature(after.versions));
        return;
      }
      keeper.reset();
      setDone({ choice, validFrom });
      setNote("");
      setUnderstood(false);
      const after = await onReload();
      if (after) setBaseline(optionSignature(after.versions));
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  const deadlineNote = byFora ? deadlineAdvice(validFrom, today) : null;
  // Por fora já registrado: o aviso está acima. Fora do Simples na data, a escolha nem se aplica.
  const showReleaseHere = !notSimplesAtDate && !(byFora && lockShownAbove);

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Registrar a opção de CBS e IBS" className="space-y-4">
      <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
        <p>CBS e IBS (impostos novos sobre o consumo) podem ser pagos de dois jeitos pela empresa do Simples Nacional:</p>
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            <strong>Dentro da guia (o mais comum):</strong> vão no mesmo boleto mensal do Simples (a guia única). Você não destaca nada à parte para o cliente.
          </li>
          <li>
            <strong>Por fora:</strong> você paga CBS e IBS à parte da guia, como as empresas de outros regimes, e a nota passa a mostrar esses impostos. Em troca, quem compra de você pode aproveitar o crédito inteiro, e você pode aproveitar o crédito das suas compras.
          </li>
        </ul>
        <p>Vale perguntar ao seu contador antes de escolher se você vende muito para outras empresas, se compra muito de quem paga esses impostos ou se não tem certeza do que foi escolhido na Receita.</p>
        <p>
          A escolha é feita no{" "}
          <a href={SIMPLES_PORTAL_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium underline underline-offset-2">
            Portal do Simples Nacional
            <ExternalLink className="size-3.5" aria-hidden="true" />
            <span className="sr-only"> (abre em outra aba)</span>
          </a>
          , no site da Receita Federal.
        </p>
        <p>Marcar aqui só registra a escolha para o DZ23; não faz a escolha na Receita.</p>
        <p>
          A opção vale por semestre: de 1º de janeiro a 30 de junho, ou de 1º de julho a 31 de dezembro. Registrar ou mudar aqui nunca altera uma nota que já foi emitida.
        </p>
        <p className="text-xs text-muted-foreground">Fonte: Comitê Gestor do Simples Nacional, Resoluções CGSN 186, 194 e 200, de 2026.</p>
      </div>

      {profile.regime === "simples_excesso_sublimite" ? (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Sua empresa está no regime de excesso de sublimite do Simples: a regra de CBS e IBS é outra. Confirme com o seu contador antes de registrar.
        </p>
      ) : null}

      <fieldset className="space-y-2" aria-describedby="cbs-ibs-padrao">
        <legend className="text-sm font-medium">Sua empresa optou por pagar CBS e IBS fora da guia do Simples?</legend>
        <div className="space-y-2">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-border p-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
            <input type="radio" name="cbs-ibs-opcao" className="size-5 accent-primary" checked={!byFora} onChange={() => setChoice("simples")} />
            <span>Não, tudo na guia (o mais comum)</span>
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-border p-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
            <input type="radio" name="cbs-ibs-opcao" className="size-5 accent-primary" checked={byFora} onChange={() => setChoice("simples_hibrido")} />
            <span>Sim, por fora</span>
          </label>
        </div>
        <p id="cbs-ibs-padrao" className="text-xs text-muted-foreground">Se você não fez nenhuma escolha na Receita, o padrão é tudo na guia e não precisa registrar nada aqui.</p>
      </fieldset>

      <fieldset className="space-y-2" aria-describedby="cbs-ibs-semestre-avisos">
        <legend className="text-sm font-medium">Vale a partir de</legend>
        <div className="space-y-2">
          {semesters.map((item) => (
            <label key={item.start} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-border p-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
              <input
                type="radio"
                name="cbs-ibs-semestre"
                value={item.start}
                className="size-5 shrink-0 accent-primary"
                checked={validFrom === item.start}
                onChange={() => { setValidFrom(item.start); setDone(null); }}
                aria-labelledby={`cbs-ibs-sem-${item.start}`}
                aria-describedby={item.hint ? `cbs-ibs-sem-${item.start}-dica` : undefined}
              />
              <span className="flex flex-col">
                <span id={`cbs-ibs-sem-${item.start}`}>{item.label}</span>
                {item.hint ? <span id={`cbs-ibs-sem-${item.start}-dica`} className="text-xs text-muted-foreground">{item.hint}</span> : null}
              </span>
            </label>
          ))}
        </div>
        <div id="cbs-ibs-semestre-avisos" aria-live="polite" className="space-y-1 text-xs">
          {!semester.confirmed ? (
            <p className="text-warning">A regra de semestres depois de 2027 ainda não está confirmada em fonte oficial. Você pode registrar, mas confirme a data com o seu contador.</p>
          ) : null}
          {deadlineNote ? <p className="text-warning">{deadlineNote}</p> : null}
          {notSimplesAtDate ? <p className="font-medium text-danger">Nesta data a empresa não está no Simples Nacional, então esta escolha não se aplica.</p> : null}
        </div>
      </fieldset>

      <Field label="Observação (opcional)">
        <Textarea rows={2} maxLength={400} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>

      <div className="space-y-1">
        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-5 shrink-0 accent-primary"
            checked={understood}
            onChange={(event) => setUnderstood(event.target.checked)}
            aria-invalid={errors.understood ? true : undefined}
            aria-describedby={errors.understood ? "cbs-ibs-entendi-erro" : undefined}
          />
          <span>Entendi: marcar aqui só registra a escolha. A escolha de verdade é feita no site da Receita.</span>
        </label>
        {errors.understood ? <p id="cbs-ibs-entendi-erro" className={FIELD_ERROR}>{errors.understood}</p> : null}
      </div>

      {showReleaseHere ? <ReleaseNote establishmentId={establishmentId} on={validFrom} option={choice} byFora={byFora} /> : null}
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {done ? <SuccessNote>Opção registrada: {OPTION_PHRASE[done.choice]}, a partir de {dateBr(done.validFrom)}. As notas já emitidas não mudam.</SuccessNote> : null}
      <Button type="submit" disabled={saving || notSimplesAtDate} aria-busy={saving} className="w-full sm:w-auto">
        {saving ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        {saving ? "Salvando…" : "Registrar opção"}
      </Button>
    </form>
  );
}

/** Aviso (nunca bloqueio) sobre o prazo da Receita para a opção por fora começar numa data. */
function deadlineAdvice(validFrom: string, today: string): string | null {
  const option = optionWindowOf(validFrom);
  if (!option) return null;
  const closed = today > option.until;
  if (validFrom === IBS_CBS_FIRST_DAY) {
    return closed
      ? `O prazo da Receita para valer a partir de ${dateBr(validFrom)} foi até ${dateBr(option.until)}. Só registre se a escolha foi feita nesse prazo (empresa com CNPJ aberto depois dele, até ${dateBr(lastDay(validFrom))}, não segue esse prazo: confirme com o seu contador).`
      : `O prazo da Receita para valer a partir de ${dateBr(validFrom)} vai de ${dateBr(option.from)} a ${dateBr(option.until)}.`;
  }
  const period = `A opção que vale a partir de ${dateBr(validFrom)} é feita de ${dateBr(option.from)} a ${dateBr(option.until)}, no site da Receita.`;
  return closed ? `${period} Esse período já passou: só registre se a escolha foi feita nele.` : period;
}

/* ------------------------------------------------------------------------------------------------
 * Registrar um regime (F4-I5)
 * ---------------------------------------------------------------------------------------------- */

interface RegimeFormProps {
  establishmentId: string;
  initialRegime: TaxRegime;
  versions: FiscalProfileView["versions"];
  day: BusinessDay;
  /** A opção de CBS e IBS por fora está registrada: o formulário diz o que acontece com ela. */
  byForaRegistered: boolean;
  onReload: () => Promise<FiscalProfileView | null>;
}

function RegimeForm({ establishmentId, initialRegime, versions, day, byForaRegistered, onReload }: RegimeFormProps) {
  const change = useChangeRegime(establishmentId);
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [keeper] = useState(() => createIdempotencyKeeper("regime"));
  const [regime, setRegime] = useState<TaxRegime>(initialRegime);
  const [fields, setFields] = useState({ validFrom: day.today });
  useSeedDays(day, setFields, ["validFrom"]);
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<{ validFrom?: string; reason?: string }>({});
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const [done, setDone] = useState<{ regime: TaxRegime; validFrom: string } | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    // Tela aberta desde ontem: o dia que não foi mexido vale o de agora, não o da abertura.
    const validFrom = dayForSave(fields.validFrom, day);
    const next: { validFrom?: string; reason?: string } = {};
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(validFrom)) next.validFrom = "Informe a data em que o regime passa a valer.";
    if (reason.trim() === "") next.reason = "Informe o motivo da mudança.";
    setErrors(next);
    setDone(null);
    if (next.validFrom || next.reason) return;
    busyRef.current = true;
    setProblem(null);
    const data = { regime, validFrom, reason: reason.trim(), expectedVersionId: versionOn(versions, validFrom)?.id ?? null };
    try {
      await change.mutateAsync({ data, idempotencyKey: keeper.keyFor(JSON.stringify(data)) });
      keeper.reset();
      setDone({ regime, validFrom });
      setReason("");
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
      // Outra pessoa mudou esta data: a lista acima passa a mostrar a situação atual, e a próxima tentativa parte dela.
      if (error instanceof ApiError && error.httpStatus === 409) await onReload();
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label="Registrar regime" className="space-y-3 border-t border-border pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Regime a registrar">
          <NativeSelect value={regime} onChange={(event) => setRegime(event.target.value as TaxRegime)}>
            {TAX_REGIMES.map((value) => <option key={value} value={value}>{TAX_REGIME_LABELS[value]}</option>)}
          </NativeSelect>
        </Field>
        <div className="space-y-1">
          <Field label="A partir de">
            <Input type="date" value={fields.validFrom} onChange={(event) => setFields({ validFrom: event.target.value })} aria-invalid={errors.validFrom ? true : undefined} aria-describedby={errors.validFrom ? "regime-data-erro" : undefined} />
          </Field>
          {errors.validFrom ? <p id="regime-data-erro" className={FIELD_ERROR}>{errors.validFrom}</p> : null}
        </div>
      </div>
      <div className="space-y-1">
        <Field label="Motivo da mudança">
          <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} aria-invalid={errors.reason ? true : undefined} aria-describedby={errors.reason ? "regime-motivo-erro" : undefined} />
        </Field>
        {errors.reason ? <p id="regime-motivo-erro" className={FIELD_ERROR}>{errors.reason}</p> : null}
      </div>
      {byForaRegistered ? (
        asksIbsCbsOption(regime)
          ? <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">A opção de CBS e IBS por fora continua valendo: registrar o regime aqui não muda essa escolha.</p>
          : <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">Atenção: com este regime, a opção de CBS e IBS por fora deixa de valer a partir da data escolhida, porque ela só existe no Simples Nacional.</p>
      ) : null}
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {done ? <SuccessNote>Regime registrado: {TAX_REGIME_LABELS[done.regime]}, a partir de {dateBr(done.validFrom)}. As notas de antes de {dateBr(done.validFrom)} não mudam.</SuccessNote> : null}
      <Button type="submit" disabled={change.isPending} aria-busy={change.isPending}>
        {change.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Registrar regime
      </Button>
    </form>
  );
}
