import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay, useSeedDays, type BusinessDay } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { FISCAL_MODEL_INFO } from "../../../../backend/shared/src/fiscal-document-models";
import { fiscalErrorInfo, type FiscalDocumentModel } from "../api";
import { useFiscalModels } from "../hooks";
import { ISSUER_STATE_TEXT, issuerState, productionView, usesOnlyReserve, type ProductionView } from "../issuer-setup";
import { dayForSave } from "../day";
import { dateBr } from "../format";


import type { ActivationPreview, EmissionEnvironment, FiscalProfileVersion } from "./api";
import { useActivate, useActivationPreview, useFiscalProfile } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { FIELD_ERROR } from "./text";

/** Onde a empresa cuida das chaves dela: a da reserva (Focus NFe) e a própria do emissor, se um dia informou uma. O DZ23 liga o emissor sozinho. */
const INTEGRATIONS_PATH = "/dashboard/configuracoes/integracoes";

const ENVIRONMENT_TEXT: Record<EmissionEnvironment, { name: string; line: string }> = {
  homologacao: { name: "Homologação", line: "Ambiente: Homologação — as notas não têm valor fiscal." },
  producao: { name: "Produção", line: "Ambiente: Produção, confirmada por esta empresa." },
};

function reserveLine(profile: FiscalProfileVersion | null): string {
  if (profile?.fiscalProviderOverride !== "focus_nfe") return "Reserva Focus NFe desligada.";
  const models = profile.fiscalProviderModels;
  if (models === null) return "Reserva Focus NFe ligada: todos os modelos.";
  return `Reserva Focus NFe ligada: ${models.map((model) => FISCAL_MODEL_INFO[model as FiscalDocumentModel]?.label ?? model).join(", ")}.`;
}

/**
 * F4-I5 — emissor e ambiente. Trocar o ambiente para PRODUÇÃO (ou voltar) é ação sensível: só `fiscal_setup.approve`, com a
 * prévia do servidor (o texto do que muda vem dele), motivo, concordância marcada e o `previewHash` na confirmação. Quem só
 * edita (o contador) vê o estado, mas nunca o botão. O emissor é ligado pelo DZ23, sem chave: aqui só aparece a situação dele.
 */
export function ProviderSection({ establishment }: { establishment: SectionEstablishment }) {
  const { can } = useAccess();
  const canApprove = can("fiscal_setup", "approve");
  const canFiscal = can("fiscal");
  const models = useFiscalModels();
  // FUSO-TELAS: o dia é o do ESTABELECIMENTO. Sem o fuso dele a tela avisa e não consulta nem sugere dia nenhum.
  const day = useBusinessDay({ timeZone: establishment.timeZone });
  const profile = useFiscalProfile(establishment.id, day.today);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<{ environment: EmissionEnvironment; validFrom: string } | null>(null);

  const environment: EmissionEnvironment = profile.data?.profile?.emissionEnvironment ?? "homologacao";
  const target: EmissionEnvironment = environment === "producao" ? "homologacao" : "producao";
  const usesReserve = profile.data?.profile?.fiscalProviderOverride === "focus_nfe";
  const issuer = models.data ? issuerState(models.data.provider) : null;
  const reserveOnly = models.data ? usesOnlyReserve(models.data, profile.data?.profile ?? null) : false;
  const switchLabel = target === "producao" ? "Trocar para produção" : "Voltar para homologação";

  return (
    <SettingsSection id="emissor" title="Emissor e ambiente" description={`Por onde as notas de ${establishment.name} são emitidas e se elas valem ou não.`}>
      <BusinessDayNotice day={day} />
      {(day.state === "ready" && profile.isPending) || (canFiscal && models.isPending) ? <SectionLoading title="Carregando o emissor e o ambiente…" /> : null}
      {profile.isError ? <SectionProblem error={profile.error} onRetry={() => void profile.refetch()} /> : null}
      {models.isError ? <SectionProblem error={models.error} onRetry={() => void models.refetch()} /> : null}
      {profile.data ? (
        <div className="space-y-3 text-sm">
          <p className="font-medium">{ENVIRONMENT_TEXT[environment].line}</p>
          {issuer && !reserveOnly ? <p>{ISSUER_STATE_TEXT[issuer]}</p> : null}
          {issuer === "atencao_propria" && !reserveOnly ? <Button asChild size="sm" variant="outline"><Link to={INTEGRATIONS_PATH}>Abrir Integrações</Link></Button> : null}
          {models.data && issuer === "pronto" && environment === "producao" && !reserveOnly ? <ProductionStatus view={productionView(models.data, establishment, profile.data.profile, establishment.timeZone ?? null)} /> : null}
          {canFiscal ? null : <RestrictedNote what="você não vê as notas fiscais, então o emissor não aparece e o ambiente não pode ser trocado" />}
          <p>{reserveLine(profile.data.profile)}</p>
          {usesReserve ? <Button asChild size="sm" variant="outline"><Link to={INTEGRATIONS_PATH}>Abrir a conexão da Focus NFe</Link></Button> : null}
          {profile.data.profile === null ? <p className="rounded-md border border-warning/40 bg-warning/10 p-3">Informe o regime tributário antes de trocar o ambiente: o ambiente faz parte do perfil fiscal.</p> : null}
          {canApprove ? (
            // Sem saber qual é o emissor (carregando ou com erro) não se oferece a troca: a prévia depende dele.
            profile.data.profile && !models.isPending && !models.isError ? <Button type="button" variant={target === "producao" ? "default" : "outline"} onClick={() => { setDone(null); setOpen(true); }}>{switchLabel}</Button> : null
          ) : (
            <ReadOnlyNote>Só quem aprova as configurações fiscais troca o ambiente. Peça a quem administra a empresa.</ReadOnlyNote>
          )}
          {done ? <SuccessNote>Ambiente alterado para {ENVIRONMENT_TEXT[done.environment].name} a partir de {dateBr(done.validFrom)}.</SuccessNote> : null}
        </div>
      ) : null}
      {open ? (
        <ActivationDialog
          establishmentId={establishment.id}
          target={target}
          label={switchLabel}
          day={day}
          onClose={() => setOpen(false)}
          onDone={(result) => { setOpen(false); setDone(result); }}
        />
      ) : null}
    </SettingsSection>
  );
}

function ProductionStatus({ view: { released, notice } }: { view: ProductionView }) {
  return (
    <>
      {released ? <p>Emissão valendo liberada para: {released}.</p> : null}
      {notice ? <p className="rounded-md border border-warning/40 bg-warning/10 p-3">{notice} Notas que já existem continuam podendo ser consultadas e canceladas.</p> : null}
    </>
  );
}

interface DialogProps {
  establishmentId: string;
  target: EmissionEnvironment;
  label: string;
  day: BusinessDay;
  onClose: () => void;
  onDone: (result: { environment: EmissionEnvironment; validFrom: string }) => void;
}

function ActivationDialog({ establishmentId, target, label, day, onClose, onDone }: DialogProps) {
  const preview = useActivationPreview(establishmentId);
  const activate = useActivate(establishmentId);
  const [keeper] = useState(() => createIdempotencyKeeper("ambiente"));
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [fields, setFields] = useState({ validFrom: day.today });
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [shown, setShown] = useState<ActivationPreview | null>(null);
  // O dia acompanha a virada só enquanto não há prévia na tela: a prévia vale para o dia dela (o hash a prende).
  useSeedDays(day, setFields, ["validFrom"], { enabled: shown === null });
  const validFrom = fields.validFrom;
  const [agreed, setAgreed] = useState(false);
  const [problem, setProblem] = useState<{ message: string; stale: boolean; nonce: number } | null>(null);
  const production = target === "producao";

  const fail = (error: unknown) => {
    nonceRef.current += 1;
    const info = fiscalErrorInfo(error);
    const stale = (error as { details?: { serverCode?: string } } | null)?.details?.serverCode === "FISCAL_PREVIEW_STALE";
    // Prévia vencida: o hash dela não vale mais, então ela não fica na tela com o botão de confirmar.
    if (stale) setShown(null);
    setProblem({ message: info.message, stale, nonce: nonceRef.current });
  };

  const runPreview = async () => {
    if (reason.trim() === "") {
      setReasonError("Informe o motivo da troca.");
      return;
    }
    setReasonError(null);
    setProblem(null);
    setAgreed(false);
    // Tela aberta desde ontem: o dia que não foi mexido vale o de agora.
    const chosenFrom = dayForSave(validFrom, day);
    if (chosenFrom !== validFrom) setFields({ validFrom: chosenFrom });
    // A prévia antiga sai da tela já: enquanto a nova carrega, não há o que confirmar.
    setShown(null);
    try {
      setShown(await preview.mutateAsync({ emissionEnvironment: target, validFrom: chosenFrom, reason: reason.trim() }));
    } catch (error) {
      setShown(null);
      fail(error);
    }
  };

  const confirm = async (data: ActivationPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    const body = { emissionEnvironment: target, validFrom, reason: reason.trim(), previewHash: data.previewHash };
    try {
      await activate.mutateAsync({ data: body, idempotencyKey: keeper.keyFor(data.previewHash) });
      onDone({ environment: target, validFrom });
    } catch (error) {
      fail(error);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>Confira o que muda. Nada muda até você confirmar no fim.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="A partir de">
              <Input type="date" value={validFrom} disabled={shown !== null || preview.isPending} onChange={(event) => setFields({ validFrom: event.target.value })} />
            </Field>
          </div>
          <div className="space-y-1">
            <Field label="Motivo da troca">
              <Textarea rows={2} maxLength={500} value={reason} disabled={shown !== null || preview.isPending} onChange={(event) => setReason(event.target.value)} aria-invalid={reasonError ? true : undefined} aria-describedby={reasonError ? "ambiente-motivo-erro" : undefined} />
            </Field>
            {reasonError ? <p id="ambiente-motivo-erro" className={FIELD_ERROR}>{reasonError}</p> : null}
          </div>
          {shown ? (
            <section aria-label="O que muda" className="space-y-3 rounded-md border border-border p-3">
              <h3 className="font-semibold">O que muda</h3>
              <ul className="list-disc space-y-1 pl-5">
                {shown.effects.map((line) => <li key={line}>{line}</li>)}
              </ul>
              {production ? (
                <div className="flex items-start gap-2">
                  <Checkbox id="ambiente-concordo" checked={agreed} onCheckedChange={(value) => setAgreed(value === true)} className="mt-0.5" />
                  <Label htmlFor="ambiente-concordo" className="font-normal">
                    Entendo que as notas passam a ter valor fiscal e que só se desfazem por cancelamento dentro do prazo legal.
                  </Label>
                </div>
              ) : null}
            </section>
          ) : null}
          {problem ? (
            <ProblemNote focusKey={problem.nonce}>
              <p>{problem.message}</p>
              {problem.stale ? <Button type="button" size="sm" variant="outline" className="mt-2" disabled={preview.isPending} aria-busy={preview.isPending} onClick={() => void runPreview()}>Ver a prévia de novo</Button> : null}
            </ProblemNote>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          {shown ? (
            <Button type="button" variant={production ? "destructive" : "default"} disabled={(production && !agreed) || activate.isPending || preview.isPending} aria-busy={activate.isPending} onClick={() => void confirm(shown)}>
              {activate.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              {production ? "Confirmar produção" : "Confirmar homologação"}
            </Button>
          ) : (
            <Button type="button" disabled={preview.isPending} aria-busy={preview.isPending} onClick={() => void runPreview()}>
              {preview.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Ver o que muda
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
