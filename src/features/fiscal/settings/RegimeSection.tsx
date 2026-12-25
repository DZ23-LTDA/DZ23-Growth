import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays, type BusinessDay } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { fiscalErrorInfo } from "../api";
import { dayForSave } from "../day";
import { dateBr } from "../format";

import { TAX_REGIMES, TAX_REGIME_LABELS, type FiscalProfileVersion, type TaxRegime } from "./api";
import { useChangeRegime, useFiscalProfile } from "./hooks";
import { ProblemNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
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

/**
 * F4-I5 — regime tributário por vigência ("a partir de"), com o histórico. Mudar o regime nunca edita o passado: o servidor
 * grava uma versão nova e as notas anteriores à data não mudam. Os códigos que decorrem do regime (CRT, PIS/COFINS, IBS/CBS)
 * seguem o padrão do regime, que o servidor confere.
 */
export function RegimeSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  // FUSO-TELAS: o dia é o do ESTABELECIMENTO. Sem o fuso dele a tela avisa e não consulta nem sugere dia nenhum.
  const day = useBusinessDay({ timeZone: establishment.timeZone });
  const profile = useFiscalProfile(establishment.id, day.today);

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
          {canEdit ? <RegimeForm establishmentId={establishment.id} initialRegime={profile.data.profile?.regime ?? "simples_nacional"} day={day} /> : null}
        </>
      ) : null}
    </SettingsSection>
  );
}

function RegimeForm({ establishmentId, initialRegime, day }: { establishmentId: string; initialRegime: TaxRegime; day: BusinessDay }) {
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
    const data = { regime, validFrom, reason: reason.trim() };
    try {
      await change.mutateAsync({ data, idempotencyKey: keeper.keyFor(JSON.stringify(data)) });
      keeper.reset();
      setDone({ regime, validFrom });
      setReason("");
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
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
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {done ? <SuccessNote>Regime registrado: {TAX_REGIME_LABELS[done.regime]}, a partir de {dateBr(done.validFrom)}. As notas de antes de {dateBr(done.validFrom)} não mudam.</SuccessNote> : null}
      <Button type="submit" disabled={change.isPending} aria-busy={change.isPending}>
        {change.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Registrar regime
      </Button>
    </form>
  );
}
