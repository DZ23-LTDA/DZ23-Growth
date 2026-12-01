import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { AuthApiClient } from "@/services/auth/auth-api-client";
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

  return (
    <AuthShell title="Redefinir senha">
      {!token || linkExpired ? (
        // F1-B3 (A21): link incompleto, expirado ou já usado tem saída clara.
        <ScreenState
          kind="error"
          title={EXPIRED_LINK_TITLE}
          description="Links de redefinição de senha valem por pouco tempo e só podem ser usados uma vez. Peça um novo link com o seu e-mail."
          action={{ label: EXPIRED_LINK_ACTION, to: "/auth/forgot" }}
          className="mt-4"
        />
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (password.length < 12) return toast.error("A senha precisa ter pelo menos 12 caracteres.");
            if (password !== confirm) return toast.error("As senhas não coincidem. Digite a mesma senha nos dois campos.");
            try {
              setSubmitting(true);
              await AuthApiClient.confirmPasswordReset({ token, password });
              toast.success("Senha redefinida. Entre novamente.");
              nav("/auth/login");
            } catch (error) {
              if (isExpiredLinkError(error)) {
                setLinkExpired(true);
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
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Redefinindo..." : "Redefinir"}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
