import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { PasskeyReviewPanel } from "@/components/auth/PasskeyReviewPanel";
import { UnknownSecondFactor } from "@/components/auth/UnknownSecondFactor";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { ApiError } from "@/lib/http/ApiError";
import { AuthApiClient, type PasskeyReview, type SuspendedApiKey } from "@/services/auth/auth-api-client";
import { totpErrorMessage, totpServerCode } from "@/services/auth/totp-api-client";
import { ScreenState } from "@/components/ds/ScreenState";
import { EXPIRED_LINK_ACTION, EXPIRED_LINK_TITLE, isExpiredLinkError } from "@/components/ds/useScreenState";

export function ResetPasswordPage() {
  usePageTitle("Redefinir senha");
  const nav = useNavigate();
  const [params] = useSearchParams();
  const token = params.get("token")?.trim() ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [linkExpired, setLinkExpired] = useState(false);
  const [asksCode, setAsksCode] = useState(false);
  const [lostDevice, setLostDevice] = useState(false);
  const [code, setCode] = useState("");
  const [suspendedKeys, setSuspendedKeys] = useState<SuspendedApiKey[]>([]);
  const [passkeyReview, setPasskeyReview] = useState<PasskeyReview | null>(null);

  const goToLogin = () => nav("/auth/login", { state: { passwordReset: true } });

  return (
    <AuthShell title={passkeyReview ? "Revise suas chaves de acesso" : "Redefinir senha"}>
      {passkeyReview ? (
        <PasskeyReviewPanel review={passkeyReview} onDone={() => { if (suspendedKeys.length > 0) setPasskeyReview(null); else goToLogin(); }} />
      ) : !token || linkExpired ? (
        // F1-B3 (A21): link incompleto, expirado ou já usado tem saída clara.
        <ScreenState
          kind="error"
          title={EXPIRED_LINK_TITLE}
          description="Links de redefinição de senha valem por pouco tempo e só podem ser usados uma vez. Peça um novo link com o seu e-mail."
          action={{ label: EXPIRED_LINK_ACTION, to: "/auth/forgot" }}
          className="mt-4"
        />
      ) : suspendedKeys.length > 0 ? (
        <div role="status" className="space-y-4">
          <p className="text-sm">Senha redefinida. Por segurança, as chaves de API que você criou foram suspensas:</p>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {suspendedKeys.map((key) => (
              <li key={key.maskedToken}>{key.name} <span className="break-all text-muted-foreground">({key.maskedToken})</span></li>
            ))}
          </ul>
          <p className="text-sm text-muted-foreground">Elas ficam desligadas até o dono da empresa confirmar cada uma em Configurações, na área de chaves de integração.</p>
          <Button asChild className="w-full"><Link to="/auth/login" state={{ passwordReset: true }}>Entrar</Link></Button>
        </div>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (password.length < 12) return toast.error("A senha precisa ter pelo menos 12 caracteres.");
            if (password !== confirm) return toast.error("As senhas não coincidem. Digite a mesma senha nos dois campos.");
            try {
              setSubmitting(true);
              const { suspendedApiKeys, passkeyReview: review } = await AuthApiClient.confirmPasswordReset({ token, password, ...(code.trim() ? { code: code.trim() } : {}) });
              setSuspendedKeys(suspendedApiKeys);
              if (review) setPasskeyReview(review);
              if (review || suspendedApiKeys.length > 0) return;
              toast.success("Senha redefinida. Entre novamente.");
              goToLogin();
            } catch (error) {
              if (isExpiredLinkError(error)) {
                setLinkExpired(true);
                return;
              }
              if (ApiError.from(error).details?.serverCode === "AUTH_RESET_SECOND_FACTOR_REQUIRED") {
                setAsksCode(true);
                toast.error("Esta conta tem verificação em duas etapas. Digite o código para concluir.");
                return;
              }
              if (totpServerCode(error)) {
                toast.error(totpErrorMessage(error));
                return;
              }
              toast.error("Não foi possível redefinir a senha agora. Tente de novo em instantes.");
            } finally {
              setSubmitting(false);
            }
          }}
          className="space-y-4"
        >
          <Field id="password" label="Nova senha" type="password" value={password} onChange={setPassword} />
          <Field id="confirm" label="Confirmar senha" type="password" value={confirm} onChange={setConfirm} />
          {asksCode ? (
            <div className="space-y-1.5">
              <Label htmlFor="totp-code">Código do aplicativo autenticador ou de recuperação</Label>
              {/* Teclado de texto: o código de recuperação tem letras. */}
              <Input
                id="totp-code"
                name="totp-code"
                inputMode="text"
                autoComplete="one-time-code"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={32}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
          ) : null}
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Redefinindo..." : "Redefinir"}
          </Button>
          {asksCode ? <UnknownSecondFactor proof={{ resetToken: token }} /> : null}
          <div className="space-y-2 text-center">
            <Button type="button" variant="link" className="h-auto p-0 text-sm" aria-expanded={lostDevice} onClick={() => setLostDevice((value) => !value)}>
              Perdi meu aparelho
            </Button>
            {lostDevice ? (
              <div className="space-y-2 rounded-md border p-3 text-left text-sm text-muted-foreground">
                <p>Perdeu o aparelho com a chave de acesso ou com o aplicativo e não tem código de recuperação? Peça à administração do DZ23 para conferir a conta.</p>
                <UnknownSecondFactor
                  proof={{ resetToken: token }}
                  label="Pedir a revisão da minha conta"
                  sentMessage="Pedido registrado. A administração do DZ23 vai conferir se a conta é sua antes de liberar. O pedido vale 7 dias."
                />
              </div>
            ) : null}
          </div>
        </form>
      )}
    </AuthShell>
  );
}
