import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

import { ApiError } from "@/lib/http/ApiError";

/** A chave de acesso entrou, mas não conferiu a pessoa (sem digital, rosto ou PIN): falta um segundo passo. */
export class PasskeySecondStepError extends Error {
  constructor(
    readonly challengeId: string,
    readonly methods: string[],
  ) {
    super("Falta um segundo passo para concluir a entrada.");
    this.name = "PasskeySecondStepError";
  }
}

export function passkeySupported(): boolean {
  return browserSupportsWebAuthn();
}

export const PASSKEY_UNSUPPORTED = "Este navegador não tem suporte a chave de acesso.";

export function serverCodeOf(error: unknown): string | undefined {
  const code = ApiError.from(error).details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

/** A pessoa fechou a janela do navegador ou o prazo dela acabou. */
export function passkeyWasCancelled(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "NotAllowedError" || name === "AbortError" || name === "TimeoutError";
}

/** Falhas do cadastro e da confirmação com chave de acesso, em palavras comuns. */
export function passkeyErrorMessage(error: unknown, fallback: string): string {
  if (passkeyWasCancelled(error)) return "O pedido foi cancelado ou o prazo acabou. Nada mudou; tente de novo quando quiser.";
  if ((error as { name?: unknown } | null)?.name === "InvalidStateError") return "Este aparelho já tem uma chave de acesso desta conta.";
  switch (serverCodeOf(error)) {
    case "PASSKEY_ALREADY_REGISTERED":
      return "Este aparelho já tem uma chave de acesso desta conta.";
    case "PASSKEY_CHALLENGE_INVALID":
      return "O prazo para usar a chave de acesso acabou. Comece de novo.";
    case "PASSKEY_AUTHENTICATION_INVALID":
    case "PASSKEY_NOT_FOUND":
      return "Esta chave de acesso não foi reconhecida. Use o mesmo aparelho em que ela foi criada.";
    case "PASSKEY_ORIGIN_NOT_ALLOWED":
      return "A chave de acesso não funciona neste endereço. Abra o DZ23 pelo endereço de costume.";
    case "PASSKEY_REVIEW_EXPIRED":
      return "O tempo desta revisão acabou. Entre com a senha nova e reveja as chaves em Configurações, Segurança.";
    case "PASSKEY_VERIFICATION_REQUIRED":
      return "Esta chave não confere que é você (sem digital, rosto ou PIN). Use outro jeito de confirmar.";
    case "AUTH_EMAIL_PROOF_REQUIRED":
      return "Falta confirmar que o e-mail desta conta é seu. Saia, use Esqueci minha senha na tela de entrada ou entre com o Google, e volte aqui.";
    case "AUTH_REAUTH_REQUIRED":
      return "Para sua segurança, saia, entre de novo com o Google e faça isto em até 5 minutos.";
    case "AUTH_STEP_UP_CANCELLED":
      return ApiError.from(error).message;
    default:
      return fallback;
  }
}
