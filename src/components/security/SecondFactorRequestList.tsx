import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { ApiError } from "@/lib/http/ApiError";
import { formatInstant } from "@/lib/instante";
import type { PlatformSecondFactorRequest, PlatformSecondFactorResolution, SecondFactorIdentityCheck, SecondFactorRefusal } from "@/types/platform-admin";

const REASON_MIN = 10;
const IDENTITY_CHECKS: Array<{ value: SecondFactorIdentityCheck; label: string }> = [
  { value: "phone_call", label: "Liguei para um telefone que já era conhecido" },
  { value: "video_call", label: "Falei com a pessoa por vídeo" },
  { value: "in_person", label: "Falei com a pessoa pessoalmente" },
];
const REFUSALS: Array<{ value: SecondFactorRefusal; label: string; hint?: string }> = [
  {
    value: "not_confirmed",
    label: "Não consegui conferir quem pediu (pedido feito só com a senha espera 24 horas)",
    hint: "Quem tem a senha e abre o e-mail da conta pode pedir de novo e concluir sozinho depois de 72 horas. Se desconfia, escolha a opção de baixo: ela impede isso.",
  },
  { value: "not_recognized", label: "Quem pediu não é a pessoa da conta (os próximos pedidos só andam com a decisão de alguém)" },
];
const ORIGINS: Record<PlatformSecondFactorRequest["origin"], string> = {
  login: "pediu só com a senha",
  google: "pediu com a conta Google",
  password_reset: "pediu pelo link do e-mail",
};
/** Tamanho da página do servidor: com ela cheia pode haver mais pedidos. */
const PAGE_SIZE = 50;
const OLD_REQUEST_MS = 30 * 24 * 60 * 60_000;
const FAILURES: Record<string, string> = {
  AUTH_SECOND_FACTOR_REQUEST_CLOSED: "Este pedido já foi resolvido, cancelado ou venceu.",
  AUTH_SECOND_FACTOR_REQUEST_OUTDATED: "A verificação desta conta mudou depois do pedido. Ele não pode mais ser liberado.",
  AUTH_SECOND_FACTOR_REQUEST_ANSWERED: "A pessoa usou o código da verificação depois deste pedido. Ele foi cancelado e nada mudou na conta.",
  AUTH_SECOND_FACTOR_REQUEST_OWN: "Este pedido é da sua própria conta. Outra pessoa da administração precisa decidir.",
};

type Decision = PlatformSecondFactorResolution["decision"];

/** De onde vêm os pedidos e quem decide: a administração do DZ23 ou o dono da empresa. */
export type SecondFactorRequestSource = {
  queryKey: readonly string[];
  list(): Promise<PlatformSecondFactorRequest[]>;
  resolve(id: string, resolution: PlatformSecondFactorResolution): Promise<unknown>;
};

/** Pedidos de quem perdeu o aparelho ou não reconhece o segundo fator da própria conta. Sem pedido aberto, não ocupa a tela. */
export function SecondFactorRequestList({ source, intro }: { source: SecondFactorRequestSource; intro: string }) {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const requests = useQuery({ queryKey: source.queryKey, queryFn: () => source.list(), staleTime: 60_000 });
  const [deciding, setDeciding] = useState<{ request: PlatformSecondFactorRequest; decision: Decision } | null>(null);

  async function resolve(request: PlatformSecondFactorRequest, resolution: PlatformSecondFactorResolution) {
    try {
      await source.resolve(request.id, resolution);
      toast.success(resolution.decision === "release" ? "Verificação desligada. A senha, as chaves e as sessões da conta caíram." : "Pedido recusado. Nada mudou na conta.");
      setDeciding(null);
    } catch (error) {
      const failure = ApiError.from(error);
      const known = FAILURES[String(failure.details?.serverCode ?? "")];
      toast.error(known ?? (failure.httpStatus === 400
        ? "Confira o motivo: sem e-mail, telefone, documento nem código."
        : "Não foi possível resolver o pedido. Tente de novo."));
      if (known) setDeciding(null);
    } finally {
      await queryClient.invalidateQueries({ queryKey: source.queryKey });
    }
  }

  if (requests.isError) {
    return <Alert variant="destructive"><AlertDescription>Falha ao carregar os pedidos sobre a verificação em duas etapas.</AlertDescription></Alert>;
  }
  if (!requests.data?.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Pedidos sobre a verificação em duas etapas</CardTitle>
        <CardDescription>{intro}</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {requests.data.map((request) => (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-medium">{request.name || request.email}</p>
                {request.companies === undefined ? null : (
                  <p className="break-words text-xs text-muted-foreground">Empresa: {request.companies ? request.companies.join(", ") || "nenhuma ativa" : "não foi possível consultar agora"}</p>
                )}
                <p className="break-all text-xs text-muted-foreground">Contato: {request.email}{" · "}{request.phone || "sem telefone no cadastro"}</p>
                <p className="text-xs text-muted-foreground">
                  {request.emailVerified ? "E-mail comprovado" : "E-mail não comprovado"}
                  {" · "}{ORIGINS[request.origin]}
                  {" · "}{formatInstant(request.createdAt, zone, "completo")}
                </p>
                {request.waitUntil ? (
                  <p className="text-xs text-muted-foreground">
                    A própria pessoa pode concluir depois de {formatInstant(request.waitUntil, zone, "completo")}. Se não foi ela quem pediu, recuse.
                  </p>
                ) : null}
                {request.contestedAt ? (
                  <p className="text-xs text-destructive">
                    Alguém, sem provar a verificação em duas etapas, impediu que concluísse sozinho em {formatInstant(request.contestedAt, zone, "completo")}. Fale com a pessoa antes de decidir.
                  </p>
                ) : null}
                {Date.now() - Date.parse(request.createdAt) >= OLD_REQUEST_MS ? (
                  <p className="text-xs font-medium text-destructive">Pedido antigo: confirme se a pessoa ainda precisa.</p>
                ) : null}
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setDeciding({ request, decision: "refuse" })}>Recusar</Button>
                <Button size="sm" variant="destructive" onClick={() => setDeciding({ request, decision: "release" })}>Desligar verificação</Button>
              </div>
            </li>
          ))}
        </ul>
        {requests.data.length >= PAGE_SIZE ? (
          <p className="pt-3 text-xs text-muted-foreground">Aqui estão os {PAGE_SIZE} pedidos mais antigos. Resolva estes para ver os próximos.</p>
        ) : null}
      </CardContent>
      <Dialog open={deciding !== null} onOpenChange={(open) => { if (!open) setDeciding(null); }}>
        {deciding ? (
          <DecisionForm
            key={`${deciding.request.id}-${deciding.decision}`}
            email={deciding.request.email}
            decision={deciding.decision}
            onCancel={() => setDeciding(null)}
            onSubmit={(resolution) => resolve(deciding.request, resolution)}
          />
        ) : null}
      </Dialog>
    </Card>
  );
}

function Choice<T extends string>({ question, options, value, onChange }: {
  question: string;
  options: Array<{ value: T; label: string; hint?: string }>;
  value: T | null;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{question}</legend>
      <RadioGroup aria-label={question} value={value ?? ""} onValueChange={(next) => onChange(next as T)}>
        {options.map((option) => (
          <div key={option.value} className="flex items-start gap-2">
            <RadioGroupItem id={`choice-${option.value}`} value={option.value} aria-describedby={option.hint ? `choice-${option.value}-hint` : undefined} />
            <div className="space-y-1">
              <Label htmlFor={`choice-${option.value}`} className="font-normal">{option.label}</Label>
              {option.hint ? <p id={`choice-${option.value}-hint`} className="text-xs text-muted-foreground">{option.hint}</p> : null}
            </div>
          </div>
        ))}
      </RadioGroup>
    </fieldset>
  );
}

function DecisionForm({ email, decision, onCancel, onSubmit }: {
  email: string;
  decision: Decision;
  onCancel: () => void;
  onSubmit: (resolution: PlatformSecondFactorResolution) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [identityCheck, setIdentityCheck] = useState<SecondFactorIdentityCheck | null>(null);
  const [refusal, setRefusal] = useState<SecondFactorRefusal | null>(null);
  const [busy, setBusy] = useState(false);
  const release = decision === "release";
  const written = reason.trim();
  const ready = written.length >= REASON_MIN && (release ? identityCheck : refusal) !== null;

  async function submit() {
    setBusy(true);
    try {
      if (!release && refusal) await onSubmit({ decision: "refuse", reason: written, refusal });
      else if (release && identityCheck) await onSubmit({ decision: "release", reason: written, identityCheck });
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogContent>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (ready && !busy) void submit(); }}>
        <DialogHeader>
          <DialogTitle>{release ? "Desligar a verificação em duas etapas?" : "Recusar o pedido?"}</DialogTitle>
          <DialogDescription>
            {release
              ? `A conta ${email} perde também a senha, as chaves de acesso, as chaves de API e as sessões. A pessoa volta criando outra senha pelo link do e-mail ou entrando com o Google.`
              : `Nada muda na conta ${email}.`}
          </DialogDescription>
        </DialogHeader>
        {release ? (
          <p role="note" className="rounded-md border p-3 text-sm">
            Antes, confirme, por telefone ou pessoalmente, que só ela abre <span className="break-all">{email}</span>: quem abre esse e-mail cria a senha nova e fica com a conta.
          </p>
        ) : null}
        {release
          ? <Choice question="Como você conferiu quem está pedindo?" options={IDENTITY_CHECKS} value={identityCheck} onChange={setIdentityCheck} />
          : <Choice question="Por que recusar?" options={REFUSALS} value={refusal} onChange={setRefusal} />}
        <div className="space-y-1.5">
          <Label htmlFor="decision-reason">Motivo</Label>
          <Textarea id="decision-reason" value={reason} maxLength={500} aria-describedby="decision-reason-help" onChange={(event) => setReason(event.target.value)} />
          <p id="decision-reason-help" className="text-xs text-muted-foreground">
            Fica no histórico. Pelo menos {REASON_MIN} letras, sem e-mail, telefone, documento nem código.
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancelar</Button>
          <Button type="submit" variant={release ? "destructive" : "default"} disabled={!ready || busy}>
            {busy ? "Gravando..." : release ? "Desligar verificação" : "Recusar pedido"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}