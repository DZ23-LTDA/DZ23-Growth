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
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { ApiError } from "@/lib/http/ApiError";
import { formatInstant } from "@/lib/instante";
import type { PlatformSecondFactorRequest, PlatformSecondFactorResolution, SecondFactorIdentityCheck } from "@/types/platform-admin";

const QUERY_KEY = ["admin-master", "second-factor-requests"];
const repo = getPlatformAdminRepository();
const REASON_MIN = 10;
const IDENTITY_CHECKS: Array<{ value: SecondFactorIdentityCheck; label: string }> = [
  { value: "phone_call", label: "Liguei para um telefone que já era conhecido" },
  { value: "video_call", label: "Falei com a pessoa por vídeo" },
  { value: "in_person", label: "Falei com a pessoa pessoalmente" },
];
const FAILURES: Record<string, string> = {
  AUTH_SECOND_FACTOR_REQUEST_CLOSED: "Este pedido já foi resolvido, cancelado ou venceu.",
  AUTH_SECOND_FACTOR_REQUEST_OUTDATED: "A verificação desta conta mudou depois do pedido. Ele não pode mais ser liberado.",
  AUTH_SECOND_FACTOR_REQUEST_OWN: "Este pedido é da sua própria conta. Outra pessoa da administração precisa decidir.",
};

type Decision = PlatformSecondFactorResolution["decision"];

/** Pedidos de quem não reconhece o segundo fator da própria conta. Sem pedido aberto, não ocupa a tela. */
export function SecondFactorRequests() {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const requests = useQuery({ queryKey: QUERY_KEY, queryFn: () => repo.listSecondFactorRequests(), staleTime: 60_000 });
  const [deciding, setDeciding] = useState<{ request: PlatformSecondFactorRequest; decision: Decision } | null>(null);

  async function resolve(request: PlatformSecondFactorRequest, resolution: PlatformSecondFactorResolution) {
    try {
      await repo.resolveSecondFactorRequest(request.id, resolution);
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
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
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
        <CardDescription>
          Estas pessoas não reconhecem a verificação ligada na própria conta. Confirme por outro meio quem está pedindo antes de desligar.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {requests.data.map((request) => (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-medium">{request.name || request.email}</p>
                <p className="break-words text-xs text-muted-foreground">Empresa: {request.companies.join(", ") || "nenhuma ativa"}</p>
                <p className="break-all text-xs text-muted-foreground">Contato: {request.email}{" · "}{request.phone || "sem telefone no cadastro"}</p>
                <p className="text-xs text-muted-foreground">
                  {request.emailVerified ? "E-mail comprovado" : "E-mail não comprovado"}
                  {" · "}{request.origin === "login" ? "pedido ao entrar" : "pedido na redefinição de senha"}
                  {" · "}{formatInstant(request.createdAt, zone, "completo")}
                </p>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setDeciding({ request, decision: "refuse" })}>Recusar</Button>
                <Button size="sm" variant="destructive" onClick={() => setDeciding({ request, decision: "release" })}>Desligar verificação</Button>
              </div>
            </li>
          ))}
        </ul>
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

function DecisionForm({ email, decision, onCancel, onSubmit }: {
  email: string;
  decision: Decision;
  onCancel: () => void;
  onSubmit: (resolution: PlatformSecondFactorResolution) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [identityCheck, setIdentityCheck] = useState<SecondFactorIdentityCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const release = decision === "release";
  const written = reason.trim();
  const ready = written.length >= REASON_MIN && (!release || identityCheck !== null);

  async function submit() {
    setBusy(true);
    try {
      if (!release) await onSubmit({ decision: "refuse", reason: written });
      else if (identityCheck) await onSubmit({ decision: "release", reason: written, identityCheck });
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
              : `Nada muda na conta ${email}. A pessoa só pode pedir de novo depois de 24 horas.`}
          </DialogDescription>
        </DialogHeader>
        {release ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Como você conferiu quem está pedindo?</legend>
            <RadioGroup
              aria-label="Como você conferiu quem está pedindo?"
              value={identityCheck ?? ""}
              onValueChange={(value) => setIdentityCheck(value as SecondFactorIdentityCheck)}
            >
              {IDENTITY_CHECKS.map(({ value, label }) => (
                <div key={value} className="flex items-center gap-2">
                  <RadioGroupItem id={`identity-${value}`} value={value} />
                  <Label htmlFor={`identity-${value}`} className="font-normal">{label}</Label>
                </div>
              ))}
            </RadioGroup>
          </fieldset>
        ) : null}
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