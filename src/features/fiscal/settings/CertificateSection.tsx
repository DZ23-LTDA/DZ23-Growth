import { Loader2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { fiscalErrorInfo } from "../api";
import { dateTimeBr } from "../detail/labels";
import { FISCAL_PATH, fiscalSetupLink } from "../paths";
import { cnpjText } from "../reforma/format";

import { CERTIFICATE_MAX_BYTES, uploadCertificate, type CertificateMetadata, type CertificateStatusView } from "./api";
import { useCertificateView, useRefreshFiscalSetup, useRemoveCertificate } from "./hooks";
import { ProblemNote, ReadOnlyNote, SectionLoading, SectionProblem, SettingsSection, SuccessNote, type SectionEstablishment } from "./shared";
import { dateOnly } from "./text";

/** Daqui para baixo o aviso de vencimento aparece com a próxima ação (o servidor também avisa por alerta). */
const EXPIRY_WARNING_DAYS = 30;

const CHAIN_TEXT: Record<CertificateMetadata["chainStatus"], string> = {
  completa: "Cadeia de certificação completa.",
  incompleta: "Cadeia de certificação incompleta: peça ao emissor do certificado o arquivo com a cadeia completa.",
  autoassinado: "Certificado autoassinado: só serve para testes, não vale em produção.",
};

/**
 * F4-I5 (R1) — certificado digital A1 do estabelecimento. A senha e o arquivo só existem no campo, no momento do envio e na
 * requisição: o campo da senha não é controlado (nunca vira estado do React), é esvaziado a cada tentativa e o envio não usa
 * `useMutation` (que guardaria a senha nos "variables" do cache). Nada vai para URL, log nem armazenamento do navegador. O
 * servidor guarda só os metadados; a tela mostra titular, CNPJ, validade e o aviso de vencimento como ele devolve.
 */
export function CertificateSection({ establishment }: { establishment: SectionEstablishment }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("fiscal_setup", "edit");
  const canApprove = can("fiscal_setup", "approve");
  const status = useCertificateView(establishment.id);
  const [removedAt, setRemovedAt] = useState<string | null>(null);

  return (
    <SettingsSection id="certificado" title="Certificado digital A1" description={`Certificado de ${establishment.name}. O arquivo e a senha seguem direto para o servidor; o DZ23 guarda só o titular, o CNPJ e a validade.`}>
      {status.isPending ? <SectionLoading title="Carregando o certificado…" /> : null}
      {status.isError ? <SectionProblem error={status.error} onRetry={() => void status.refetch()} /> : null}
      {status.data ? (
        <>
          <CertificateSummary view={status.data} establishmentName={establishment.name} />
          {status.data.removal ? <RemovalPending removal={status.data.removal} establishmentName={establishment.name} /> : null}
          {canApprove && status.data.certificate ? (
            <RemoveCertificate establishment={establishment} onDone={setRemovedAt} label={status.data.removal ? "Concluir a remoção" : "Remover certificado"} />
          ) : null}
          {removedAt ? <SuccessNote>Certificado removido em {dateTimeBr(removedAt, companyZone)}. A emissão de notas de {establishment.name} fica parada até você enviar outro certificado.</SuccessNote> : null}
          {canEdit ? (
            <UploadForm establishmentId={establishment.id} replacing={status.data.certificate !== null} onUploaded={() => setRemovedAt(null)} />
          ) : (
            <ReadOnlyNote>Só quem pode editar as configurações fiscais envia o certificado. Peça a quem administra a empresa.</ReadOnlyNote>
          )}
        </>
      ) : null}
    </SettingsSection>
  );
}

function CertificateSummary({ view, establishmentName }: { view: CertificateStatusView; establishmentName: string }) {
  const companyZone = useCompanyZone();
  const certificate = view.certificate;
  if (!certificate) return <p className="text-sm">Nenhum certificado enviado para {establishmentName}.</p>;
  const days = view.daysToExpire;
  return (
    <div className="space-y-3 text-sm">
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        <Item label="Titular" value={certificate.subject} />
        <Item label="CNPJ do certificado" value={cnpjText(certificate.cnpj)} />
        <Item label="Válido a partir de" value={dateOnly(certificate.notBefore, companyZone)} />
        <Item label="Válido até" value={dateOnly(certificate.notAfter, companyZone)} />
        <Item label="Emitido por" value={certificate.issuer} />
        <Item label="Enviado em" value={dateTimeBr(certificate.uploadedAt, companyZone)} />
      </dl>
      <p className="text-muted-foreground">{CHAIN_TEXT[certificate.chainStatus]}</p>
      {view.expired ? (
        <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 font-medium text-danger">
          Certificado vencido em {dateOnly(certificate.notAfter, companyZone)}. Envie um novo para voltar a emitir.
        </p>
      ) : days !== null && days <= EXPIRY_WARNING_DAYS ? (
        <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-3 font-medium">
          Vence em {days} {days === 1 ? "dia" : "dias"}. Envie o novo certificado antes do vencimento para não parar de emitir.
        </p>
      ) : days !== null ? (
        <p className="text-muted-foreground">Faltam {days} dias para vencer.</p>
      ) : null}
    </div>
  );
}

/**
 * FIX-O9 (b) — a remoção foi pedida e não terminou no emissor (o servidor devolve `removal`): nenhuma nota do estabelecimento sai
 * até concluir. Quem pode aprovar conclui repetindo a remoção ("Concluir a remoção"); enviar outro certificado também resolve.
 */
function RemovalPending({ removal, establishmentName }: { removal: NonNullable<CertificateStatusView["removal"]>; establishmentName: string }) {
  const companyZone = useCompanyZone();
  return (
    <div role="alert" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <p className="font-medium">Remoção do certificado em andamento</p>
      <p>
        Pedida em {dateTimeBr(removal.requestedAt, companyZone)}{removal.requestedByName ? ` por ${removal.requestedByName}` : ""}. Nenhuma nota de {establishmentName} sai
        até a remoção terminar no emissor. Conclua a remoção ou envie outro certificado.
      </p>
    </div>
  );
}

function Item({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words font-medium">{value}</dd>
    </div>
  );
}

interface FormProblem {
  message: string;
  /** Campo com o problema (só para marcar `aria-invalid`); sem campo = recusa do servidor. */
  field?: "file" | "password";
  nonce: number;
}

/** FIX-O9 (18): `onUploaded` limpa o aviso de certificado removido (a emissão volta com o novo). */
function UploadForm({ establishmentId, replacing, onUploaded }: { establishmentId: string; replacing: boolean; onUploaded: () => void }) {
  const companyZone = useCompanyZone();
  const refresh = useRefreshFiscalSetup();
  const fileRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [keeper] = useState(() => createIdempotencyKeeper("certificado-a1"));
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<FormProblem | null>(null);
  const nonceRef = useRef(0);
  const fail = (message: string, field?: FormProblem["field"]) => {
    nonceRef.current += 1;
    setProblem({ message, nonce: nonceRef.current, ...(field ? { field } : {}) });
  };
  const [done, setDone] = useState<CertificateMetadata | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    const file = fileRef.current?.files?.[0] ?? null;
    // A senha sai do campo para uma variável local e o campo é esvaziado na hora: ela não passa por estado nem por cache.
    const password = passwordRef.current?.value ?? "";
    setDone(null);
    if (!file) {
      fail("Escolha o arquivo do certificado (.pfx ou .p12).", "file");
      return;
    }
    if (!/\.(pfx|p12)$/iu.test(file.name)) {
      fail("O arquivo precisa ser .pfx ou .p12.", "file");
      return;
    }
    if (file.size > CERTIFICATE_MAX_BYTES) {
      fail("O arquivo passa de 5 MB. Confira se é o certificado A1 (.pfx ou .p12).", "file");
      return;
    }
    if (password === "") {
      fail("Informe a senha do certificado.", "password");
      return;
    }
    if (passwordRef.current) passwordRef.current.value = "";
    busyRef.current = true;
    setProblem(null);
    setPending(true);
    try {
      const certificate = await uploadCertificate({ establishmentId, file, password, idempotencyKey: keeper.keyFor(`${file.name}|${file.size}|${file.lastModified}`) });
      keeper.reset();
      if (fileRef.current) fileRef.current.value = "";
      setDone(certificate);
      onUploaded();
      refresh();
    } catch (error) {
      const info = fiscalErrorInfo(error);
      // Erro de rede ou do servidor (5xx): a mesma chave na nova tentativa. Recusa do servidor (senha, CNPJ, validade): chave nova.
      const status = (error as { httpStatus?: number } | null)?.httpStatus;
      if (status !== undefined && status >= 400 && status < 500) keeper.reset();
      fail(info.message);
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  };


  return (
    <form onSubmit={(event) => void submit(event)} noValidate aria-label={replacing ? "Substituir o certificado" : "Enviar o certificado"} className="space-y-3 border-t border-border pt-4">
      <p className="text-sm text-muted-foreground">
        {replacing ? "Para trocar de certificado, envie o novo: ele passa a valer no lugar do atual. " : ""}
        O CNPJ do certificado precisa ser da mesma empresa do estabelecimento.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Arquivo do certificado (.pfx ou .p12)">
          <Input ref={fileRef} type="file" accept=".pfx,.p12" aria-invalid={problem?.field === "file" ? true : undefined} />
        </Field>
        <Field label="Senha do certificado">
          <Input ref={passwordRef} type="password" autoComplete="new-password" autoCapitalize="off" spellCheck={false} aria-invalid={problem?.field === "password" ? true : undefined} />
        </Field>
      </div>
      {problem ? <ProblemNote focusKey={problem.nonce}>{problem.message}</ProblemNote> : null}
      {done ? <SuccessNote>Certificado enviado. Titular {done.subject}, CNPJ {cnpjText(done.cnpj)}, válido até {dateOnly(done.notAfter, companyZone)}.</SuccessNote> : null}
      <Button type="submit" disabled={pending} aria-busy={pending}>
        {pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        {replacing ? "Substituir certificado" : "Enviar certificado"}
      </Button>
    </form>
  );
}


/** Texto da próxima ação para cada recusa de remoção que o servidor devolve (a mensagem dele vem sempre antes). */
function RemovalHelp({ code, establishmentId, onClose }: { code: string | undefined; establishmentId: string; onClose: () => void }) {
  switch (code) {
    case "CERTIFICATE_REMOVAL_PENDING_DOCUMENTS":
      return (
        <p className="mt-2 font-normal">
          Espere a conclusão dessas notas (ou confira cada uma na lista) e tente de novo.{" "}
          <Link to={FISCAL_PATH} className="font-medium underline" onClick={onClose}>Ver as notas</Link>
        </p>
      );
    case "CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED":
      return (
        <p className="mt-2 font-normal">
          Desligue a emissão automática e depois remova o certificado.{" "}
          <Link to={fiscalSetupLink("emissao-automatica", establishmentId)} className="font-medium underline" onClick={onClose}>Desligar a emissão automática</Link>
        </p>
      );
    case "CERTIFICATE_REMOVAL_UNAVAILABLE":
      return <p className="mt-2 font-normal">O emissor ainda não permite remover o certificado. Para trocar, substitua por outro certificado: envie o novo e ele passa a valer no lugar do atual.</p>;
    case "CERTIFICATE_REMOVAL_NOT_CONFIRMED":
      return <p className="mt-2 font-normal">O certificado pode ainda estar no emissor. Confira se ele continua aparecendo nesta tela e tente de novo.</p>;
    default:
      return null;
  }
}

/**
 * F4-H2 (item 2) — remover o certificado A1: ato do dono (`fiscal_setup.approve`), com diálogo que explica a consequência. A
 * tela só diz "removido" com resposta 2xx que traga `removedAt`; qualquer recusa mostra a mensagem do servidor e a próxima ação.
 */
function RemoveCertificate({ establishment, onDone, label }: { establishment: SectionEstablishment; onDone: (removedAt: string) => void; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-border pt-4">
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>{label}</Button>
      {open ? <RemoveDialog establishment={establishment} onClose={() => setOpen(false)} onDone={(removedAt) => { setOpen(false); onDone(removedAt); }} /> : null}
    </div>
  );
}

function RemoveDialog({ establishment, onClose, onDone }: { establishment: SectionEstablishment; onClose: () => void; onDone: (removedAt: string) => void }) {
  const remove = useRemoveCertificate(establishment.id);
  const busyRef = useRef(false);
  const nonceRef = useRef(0);
  const [problem, setProblem] = useState<{ message: string; code: string | undefined; nonce: number } | null>(null);

  const confirm = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const removal = await remove.mutateAsync();
      onDone(removal.removedAt);
    } catch (error) {
      nonceRef.current += 1;
      const code = (error as { details?: { serverCode?: string } } | null)?.details?.serverCode;
      setProblem({ message: fiscalErrorInfo(error).message, code, nonce: nonceRef.current });
    } finally {
      busyRef.current = false;
    }
  };

  return (
    // FIX-O9 (18): com a remoção em andamento o diálogo não fecha (Voltar, Esc e clique fora) — o resultado precisa aparecer.
    <Dialog open onOpenChange={(next) => { if (!next && !remove.isPending) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Remover o certificado de {establishment.name}?</DialogTitle>
          <DialogDescription>
            A emissão de notas de {establishment.name} para de funcionar até você enviar outro certificado. O arquivo e a senha são apagados no emissor; o DZ23 guarda só o registro da remoção na trilha de auditoria.
          </DialogDescription>
        </DialogHeader>
        {problem ? (
          <ProblemNote focusKey={problem.nonce}>
            <p>{problem.message}</p>
            <RemovalHelp code={problem.code} establishmentId={establishment.id} onClose={onClose} />
          </ProblemNote>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={remove.isPending} onClick={onClose}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={remove.isPending} aria-busy={remove.isPending} onClick={() => void confirm()}>
            {remove.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Remover o certificado
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}