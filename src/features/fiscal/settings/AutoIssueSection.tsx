import { Loader2 } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { fiscalErrorInfo } from "../api";
import { PaymentNoticeStrip } from "../PaymentNoticeStrip";
import { dateTimeBr, originSummary } from "../detail/labels";
import { fiscalDocumentPath, fiscalSetupLink } from "../paths";

import { ActorLabel } from "./ActorName";
import {
  AUTO_ISSUE_MODELS,
  AUTO_ISSUE_PENDINGS_LIMIT,
  AUTO_ISSUE_TRIGGERS,
  type AutoIssueModel,
  type AutoIssuePending,
  type AutoIssuePreview,
  type AutoIssueSettings,
  type AutoIssueTrigger,
} from "./api";
import { useAutoIssue, useAutoIssuePendings, useDisableAutoIssue, useEnableAutoIssue, usePreviewAutoIssue, useRefreshFiscalSetup, useResolveAutoIssuePending } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { FIELD_ERROR, dateOnly } from "./text";

const TRIGGER_LABEL: Record<AutoIssueTrigger, string> = {
  ao_receber: "Ao receber o pagamento",
  ao_confirmar_venda: "Ao confirmar a venda",
};

const MODEL_LABEL: Record<AutoIssueModel, string> = {
  nfe: "NF-e (produtos)",
  nfse: "NFS-e municipal (serviços)",
  nfse_nacional: "NFS-e Nacional (serviços)",
};

const isNfse = (model: AutoIssueModel): boolean => model === "nfse" || model === "nfse_nacional";
const modelsText = (models: readonly AutoIssueModel[]): string => models.map((model) => MODEL_LABEL[model]).join(", ");
const HEAD_OFFICE_ONLY = "AUTO_ISSUE_HEAD_OFFICE_ONLY";
const serverCodeOf = (error: unknown): string | undefined => (error as { details?: { serverCode?: string } } | null)?.details?.serverCode;
/** Prévia que deixou de valer (o escopo ou a configuração mudou): refaz a prévia e marca a concordância de novo. */
const STALE_CODES: readonly string[] = ["FISCAL_PREVIEW_STALE", "AUTO_ISSUE_CONCURRENT_UPDATE"];

/**
 * F4-H2 (item 1) — emissão automática ao receber, por estabelecimento. Desligada por padrão. Ligar é ato do dono
 * (`fiscal_setup.approve`): escolhe o momento e os tipos de nota, lê o TEXTO DA AUTORIZAÇÃO que o servidor escreve (a tela mostra
 * como veio, sem reescrever), marca a concordância e confirma com o `previewHash`. Quem só edita (o contador) pode desligar; quem
 * só vê, vê o estado. As pendências ("Nota não emitida automaticamente: motivo") ficam logo abaixo, com a ação de resolver.
 */
export function AutoIssueSection({ establishment, headOffice = null }: { establishment: SectionEstablishment; headOffice?: { id: string; name: string } | null }) {
  const { can } = useAccess();
  const canApprove = can("fiscal_setup", "approve");
  const canEdit = can("fiscal_setup", "edit");
  const state = useAutoIssue(establishment.id);
  const [dialog, setDialog] = useState<"enable" | "disable" | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // O servidor só deixa ligar na matriz (409 AUTO_ISSUE_HEAD_OFFICE_ONLY): filial já mostra a explicação em vez do formulário.
  const branch = establishment.isHeadOffice === false;

  return (
    <SettingsSection
      id="emissao-automatica"
      title="Emissão automática de notas"
      description={`Emitir as notas de ${establishment.name} sem conferir a prévia de cada uma. Fica desligada até o dono ligar e confirmar o texto da autorização.`}
    >
      {state.isPending ? <SectionLoading title="Carregando a emissão automática…" /> : null}
      {state.isError ? <SectionProblem error={state.error} onRetry={() => void state.refetch()} /> : null}
      {state.data ? (
        <>
          <AutoIssueState settings={state.data} />
          <PaymentNoticeStrip notices={state.data.paymentNotices}>
            <p>Na emissão automática ninguém vê a prévia: a nota da venda com pagamento digitado sai assim, sem parar e sem avisar de novo.</p>
          </PaymentNoticeStrip>
          <div className="flex flex-wrap gap-2">
            {canApprove && !branch ? (
              <Button type="button" onClick={() => { setDone(null); setDialog("enable"); }}>
                {state.data.enabled ? "Mudar o que a emissão automática emite" : "Ligar a emissão automática"}
              </Button>
            ) : null}
            {canEdit && state.data.enabled ? (
              <Button type="button" variant="outline" onClick={() => { setDone(null); setDialog("disable"); }}>Desligar a emissão automática</Button>
            ) : null}
          </div>
          {branch ? <HeadOfficeOnlyNote headOffice={headOffice} establishmentId={establishment.id} /> : null}
          {!canApprove ? <ReadOnlyNote>Só quem aprova as configurações fiscais liga a emissão automática. Peça a quem administra a empresa.</ReadOnlyNote> : null}
          {done ? <SuccessNote>{done}</SuccessNote> : null}
        </>
      ) : null}
      {dialog === "enable" && state.data ? (
        <EnableDialog
          establishmentId={establishment.id}
          current={state.data}
          headOffice={headOffice}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); setDone(`A emissão automática foi ligada para ${establishment.name}.`); }}
        />
      ) : null}
      {dialog === "disable" ? (
        <DisableDialog
          establishmentId={establishment.id}
          onClose={() => setDialog(null)}
          onDone={() => { setDialog(null); setDone(`A emissão automática foi desligada para ${establishment.name}.`); }}
        />
      ) : null}
      <AutoIssuePendings establishmentId={establishment.id} />
    </SettingsSection>
  );
}

/** Filial: a emissão automática só liga na matriz. Diz por quê e a próxima ação (ligar lá), sem inventar um link se a matriz não está à vista. */
function HeadOfficeOnlyNote({ headOffice, establishmentId }: { headOffice: { id: string; name: string } | null; establishmentId: string }) {
  return (
    <div role="note" className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm">
      <p className="font-medium">A emissão automática só pode ser ligada na matriz.</p>
      <p className="text-muted-foreground">Por enquanto a venda ainda não registra o estabelecimento que vende, então a nota automática sai sempre pela matriz. As notas desta filial são emitidas à mão.</p>
      <HeadOfficeNextAction headOffice={headOffice} establishmentId={establishmentId} />
    </div>
  );
}

function HeadOfficeNextAction({ headOffice, establishmentId }: { headOffice: { id: string; name: string } | null; establishmentId: string }) {
  if (headOffice && headOffice.id !== establishmentId) {
    return <Link to={fiscalSetupLink("emissao-automatica", headOffice.id)} className="inline-block font-medium text-primary underline-offset-2 hover:underline">{`Ligar na matriz (${headOffice.name})`}</Link>;
  }
  return <p>Escolha a matriz no seletor de estabelecimento no alto desta página e ligue a emissão automática lá.</p>;
}

function Item({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium">{value}</dd>
    </div>
  );
}

function AutoIssueState({ settings }: { settings: AutoIssueSettings }) {
  const companyZone = useCompanyZone();
  if (!settings.enabled) {
    return (
      <div className="space-y-1 text-sm">
        <p className="font-medium">Emissão automática desligada.</p>
        <p className="text-muted-foreground">Com ela desligada, cada nota é emitida por uma pessoa, depois de conferir a prévia.</p>
      </div>
    );
  }
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">Emissão automática ligada.</p>
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {settings.trigger ? <Item label="Quando emite" value={TRIGGER_LABEL[settings.trigger]} /> : null}
        <Item label="Tipos de nota" value={modelsText(settings.models)} />
        {settings.since ? <Item label="Ligada desde" value={dateOnly(settings.since, companyZone)} /> : null}
        {settings.enabledBy ? <Item label="Ligada por" value={<ActorLabel name={settings.enabledByName} id={settings.enabledBy} />} /> : null}
      </dl>
      {settings.approval ? (
        <section aria-label="Autorização vigente" className="space-y-2 rounded-md border border-border p-3">
          <h3 className="font-semibold">Autorização vigente</h3>
          {settings.approval.text.map((line) => <p key={line}>{line}</p>)}
          <p className="text-xs text-muted-foreground">Confirmada por <ActorLabel name={settings.approval.approvedByName} id={settings.approval.approvedBy} /> em {dateTimeBr(settings.approval.approvedAt, companyZone)}.</p>
        </section>
      ) : null}
    </div>
  );
}

interface DialogProblem {
  message: string;
  /** Prévia vencida: a tela volta para antes da prévia e oferece "Ver a prévia de novo". */
  stale: boolean;
  /** 409 `AUTO_ISSUE_HEAD_OFFICE_ONLY`: o servidor só liga na matriz; repetir não adianta, a próxima ação é ir à matriz. */
  headOfficeOnly: boolean;
  nonce: number;
}

function EnableDialog({ establishmentId, current, headOffice, onClose, onDone }: { establishmentId: string; current: AutoIssueSettings; headOffice: { id: string; name: string } | null; onClose: () => void; onDone: () => void }) {
  const preview = usePreviewAutoIssue(establishmentId);
  const enable = useEnableAutoIssue(establishmentId);
  const refresh = useRefreshFiscalSetup();
  const [keeper] = useState(() => createIdempotencyKeeper("auto-issue"));
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [trigger, setTrigger] = useState<AutoIssueTrigger | "">(current.enabled ? (current.trigger ?? "") : "");
  const [models, setModels] = useState<AutoIssueModel[]>(current.enabled ? current.models : []);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [shown, setShown] = useState<AutoIssuePreview | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [problem, setProblem] = useState<DialogProblem | null>(null);
  const errorId = useId();

  const ordered = AUTO_ISSUE_MODELS.filter((model) => models.includes(model));
  const locked = shown !== null || preview.isPending;

  const toggle = (model: AutoIssueModel, on: boolean) => {
    setModels((previous) => {
      // NFS-e municipal e Nacional são o mesmo grupo de notas: só uma das duas.
      const kept = previous.filter((item) => item !== model && !(on && isNfse(model) && isNfse(item)));
      return on ? [...kept, model] : kept;
    });
  };

  const fail = (error: unknown) => {
    nonceRef.current += 1;
    const code = serverCodeOf(error);
    const stale = code !== undefined && STALE_CODES.includes(code);
    const headOfficeOnly = code === HEAD_OFFICE_ONLY;
    // Prévia vencida: o hash dela não vale mais e a concordância também não. Os 4xx pedem chave nova na próxima tentativa.
    if (stale || headOfficeOnly) {
      setShown(null);
      setAgreed(false);
      if (code === "AUTO_ISSUE_CONCURRENT_UPDATE") refresh();
    }
    const status = (error as { httpStatus?: number } | null)?.httpStatus;
    if (status !== undefined && status >= 400 && status < 500) keeper.reset();
    setProblem({ message: fiscalErrorInfo(error).message, stale, headOfficeOnly, nonce: nonceRef.current });
  };

  const runPreview = async () => {
    if (trigger === "") {
      setScopeError("Escolha quando a nota deve ser emitida.");
      return;
    }
    if (ordered.length === 0) {
      setScopeError("Escolha ao menos um tipo de nota.");
      return;
    }
    setScopeError(null);
    setProblem(null);
    setAgreed(false);
    setShown(null);
    try {
      setShown(await preview.mutateAsync({ trigger, models: ordered }));
    } catch (error) {
      fail(error);
    }
  };

  const confirm = async (data: AutoIssuePreview) => {
    if (busyRef.current || trigger === "") return;
    busyRef.current = true;
    setProblem(null);
    try {
      await enable.mutateAsync({ trigger, models: ordered, previewHash: data.previewHash, confirm: true, idempotencyKey: keeper.keyFor(data.previewHash) });
      keeper.reset();
      onDone();
    } catch (error) {
      fail(error);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{current.enabled ? "Mudar a emissão automática" : "Ligar a emissão automática"}</DialogTitle>
          <DialogDescription>Escolha o que emitir e leia o texto da autorização. Nada muda até você confirmar no fim.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <fieldset className="space-y-2" disabled={locked} aria-describedby={scopeError ? errorId : undefined}>
            <legend className="font-medium">Quando emitir</legend>
            <RadioGroup value={trigger} onValueChange={(value) => setTrigger(value as AutoIssueTrigger)} disabled={locked} aria-label="Quando emitir">
              {AUTO_ISSUE_TRIGGERS.map((item) => (
                <div key={item} className="flex items-center gap-2">
                  <RadioGroupItem id={`auto-quando-${item}`} value={item} />
                  <Label htmlFor={`auto-quando-${item}`} className="font-normal">{TRIGGER_LABEL[item]}</Label>
                </div>
              ))}
            </RadioGroup>
          </fieldset>
          <fieldset className="space-y-2" disabled={locked} aria-describedby={scopeError ? errorId : undefined}>
            <legend className="font-medium">O que emitir</legend>
            {AUTO_ISSUE_MODELS.map((item) => (
              <div key={item} className="flex items-center gap-2">
                <Checkbox id={`auto-modelo-${item}`} checked={models.includes(item)} disabled={locked} onCheckedChange={(value) => toggle(item, value === true)} />
                <Label htmlFor={`auto-modelo-${item}`} className="font-normal">{MODEL_LABEL[item]}</Label>
              </div>
            ))}
            <p className="text-xs text-muted-foreground">Só um tipo de NFS-e por vez: municipal ou Nacional.</p>
          </fieldset>
          {scopeError ? <p id={errorId} className={FIELD_ERROR}>{scopeError}</p> : null}
          {shown ? (
            <section aria-label="Texto da autorização" className="space-y-3 rounded-md border border-border p-3">
              <h3 className="font-semibold">Texto da autorização</h3>
              {shown.replacesCurrentApproval ? (
                <p className="rounded-md border border-warning/40 bg-warning/10 p-2 font-medium">Esta confirmação substitui a autorização atual: a anterior é revogada e esta passa a valer no lugar dela.</p>
              ) : null}
              {shown.text.map((line) => <p key={line}>{line}</p>)}
              <div className="flex items-start gap-2">
                <Checkbox id="auto-concordo" checked={agreed} onCheckedChange={(value) => setAgreed(value === true)} className="mt-0.5" />
                <Label htmlFor="auto-concordo" className="font-normal">Li o texto acima e concordo em ligar a emissão automática.</Label>
              </div>
            </section>
          ) : null}
          {problem ? (
            <ProblemNote focusKey={problem.nonce}>
              <p>{problem.message}</p>
              {problem.headOfficeOnly ? <div className="mt-2 font-normal text-foreground"><HeadOfficeNextAction headOffice={headOffice} establishmentId={establishmentId} /></div> : null}
              {problem.stale ? (
                <Button type="button" size="sm" variant="outline" className="mt-2" disabled={preview.isPending} aria-busy={preview.isPending} onClick={() => void runPreview()}>Ver a prévia de novo</Button>
              ) : null}
            </ProblemNote>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          {shown ? (
            <>
              <Button type="button" variant="outline" disabled={enable.isPending} onClick={() => { setShown(null); setAgreed(false); setProblem(null); }}>Mudar a escolha</Button>
              <Button type="button" disabled={!agreed || enable.isPending || preview.isPending} aria-busy={enable.isPending} onClick={() => void confirm(shown)}>
                {enable.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Confirmar e ligar
              </Button>
            </>
          ) : (
            <Button type="button" disabled={preview.isPending} aria-busy={preview.isPending} onClick={() => void runPreview()}>
              {preview.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Ver o texto da autorização
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DisableDialog({ establishmentId, onClose, onDone }: { establishmentId: string; onClose: () => void; onDone: () => void }) {
  const disable = useDisableAutoIssue(establishmentId);
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);

  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      await disable.mutateAsync();
      onDone();
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Desligar a emissão automática?</DialogTitle>
          <DialogDescription>Desligar vale na hora: as próximas vendas e recebimentos deixam de gerar notas sozinhos. As notas já emitidas continuam como estão.</DialogDescription>
        </DialogHeader>
        {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={disable.isPending} aria-busy={disable.isPending} onClick={() => void confirm()}>
            {disable.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Desligar agora
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Pendências: "Nota não emitida automaticamente: <motivo>"
 * ---------------------------------------------------------------------------------------------- */

function AutoIssuePendings({ establishmentId }: { establishmentId: string }) {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const canResolve = can("fiscal", "edit");
  const list = useAutoIssuePendings({ status: "aberta", establishmentId, limit: AUTO_ISSUE_PENDINGS_LIMIT }, canView);
  const [resolving, setResolving] = useState<AutoIssuePending | null>(null);
  const [resolved, setResolved] = useState(false);

  let body;
  if (!canView) {
    body = <ReadOnlyNote>O seu perfil de acesso não inclui as notas fiscais, então as pendências da emissão automática não aparecem aqui. Peça acesso a quem administra a empresa.</ReadOnlyNote>;
  } else if (list.isPending) {
    body = <SectionLoading title="Carregando as pendências…" />;
  } else if (list.isError) {
    body = <SectionProblem error={list.error} onRetry={() => void list.refetch()} />;
  } else if (list.data.restricted) {
    body = <ReadOnlyNote>O seu perfil de acesso vê só as notas que você criou. As pendências da emissão automática são da empresa e não aparecem para você; peça a quem administra a empresa.</ReadOnlyNote>;
  } else if (list.data.items.length === 0) {
    body = <p className="text-sm text-muted-foreground">Nenhuma pendência aberta.</p>;
  } else {
    body = (
      <>
        <ul aria-label="Pendências abertas da emissão automática" className="space-y-2">
          {list.data.items.map((pending) => (
            <PendingItem key={pending.id} pending={pending} canResolve={canResolve} onResolve={() => { setResolved(false); setResolving(pending); }} />
          ))}
        </ul>
        {list.data.items.length >= AUTO_ISSUE_PENDINGS_LIMIT ? <p className="text-xs text-muted-foreground">Mostrando as {AUTO_ISSUE_PENDINGS_LIMIT} pendências mais recentes. Resolva essas para ver as seguintes.</p> : null}
      </>
    );
  }

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <h3 className="font-semibold">Pendências da emissão automática</h3>
      {body}
      {resolved ? <SuccessNote>Pendência resolvida.</SuccessNote> : null}
      {resolving ? <ResolveDialog pending={resolving} onClose={() => setResolving(null)} onDone={() => { setResolving(null); setResolved(true); }} /> : null}
    </div>
  );
}

function PendingItem({ pending, canResolve, onResolve }: { pending: AutoIssuePending; canResolve: boolean; onResolve: () => void }) {
  const companyZone = useCompanyZone();
  const messageId = useId();
  const origin = pending.originKind && pending.originId ? originSummary({ kind: pending.originKind, id: pending.originId }) : null;
  return (
    <li className="space-y-2 rounded-md border border-border p-3 text-sm">
      <p id={messageId} className="font-medium">{pending.message}</p>
      <p className="text-xs text-muted-foreground">{dateTimeBr(pending.createdAt, companyZone)}{origin && !origin.href ? ` · ${origin.label}` : ""}</p>
      {pending.createdByName ? <p className="text-xs text-muted-foreground">Registrada por {pending.createdByName}</p> : null}
      {pending.status === "resolvida" && pending.resolvedByName ? <p className="text-xs text-muted-foreground">Resolvida por {pending.resolvedByName}</p> : null}
      <div className="flex flex-wrap items-center gap-3">
        {origin?.href ? <Link to={origin.href} className="font-medium text-primary underline-offset-2 hover:underline">Abrir a venda de origem</Link> : null}
        {pending.fiscalDocumentId ? <Link to={fiscalDocumentPath(pending.fiscalDocumentId)} className="font-medium text-primary underline-offset-2 hover:underline">Abrir a nota</Link> : null}
        {canResolve ? <Button type="button" size="sm" variant="outline" aria-describedby={messageId} onClick={onResolve}>Resolver</Button> : null}
      </div>
    </li>
  );
}

function ResolveDialog({ pending, onClose, onDone }: { pending: AutoIssuePending; onClose: () => void; onDone: () => void }) {
  const resolve = useResolveAutoIssuePending();
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [text, setText] = useState("");
  const [textError, setTextError] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ message: string; nonce: number } | null>(null);
  const errorId = useId();

  const submit = async () => {
    if (busyRef.current) return;
    const resolution = text.trim();
    if (resolution.length < 3) {
      setTextError("Descreva o que foi feito, com pelo menos 3 letras.");
      return;
    }
    setTextError(null);
    busyRef.current = true;
    setProblem(null);
    try {
      await resolve.mutateAsync({ id: pending.id, resolution });
      onDone();
    } catch (error) {
      nonceRef.current += 1;
      setProblem({ message: fiscalErrorInfo(error).message, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Resolver a pendência</DialogTitle>
          <DialogDescription>{pending.message}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1 text-sm">
          <Field label="O que foi feito">
            <Textarea rows={3} maxLength={500} value={text} onChange={(event) => setText(event.target.value)} aria-invalid={textError ? true : undefined} aria-describedby={textError ? errorId : undefined} />
          </Field>
          {textError ? <p id={errorId} className={FIELD_ERROR}>{textError}</p> : null}
        </div>
        {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={resolve.isPending} aria-busy={resolve.isPending} onClick={() => void submit()}>
            {resolve.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Marcar como resolvida
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
