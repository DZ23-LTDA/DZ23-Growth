import { ApiError, api } from "@/lib/api";
import type { AuthResponseData } from "./auth-api-client";

/*
 * F1-E3: verificação em duas etapas (TOTP). O navegador nunca guarda o segredo: a URL otpauth
 * chega uma vez na configuração e os códigos de recuperação uma vez na confirmação.
 */

type Envelope<T> = { data: T };

/**
 * F1-FIX3: `reauthentication` diz como a pessoa se reautentica para LIGAR o 2FA: `password` (digita
 * a senha atual) ou `recent_login` (conta só com Google: vale o login feito há menos de 5 minutos).
 */
export type TotpReauthentication = "password" | "recent_login";
export type TotpStatus = {
  enabled: boolean;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
  reauthentication?: TotpReauthentication;
};

/** O que a pessoa já provou ao dizer que não reconhece o segundo fator: a senha (ou Google) certa ou o link do e-mail. */
export type SecondFactorProof = { challengeId: string } | { resetToken: string; currentPassword?: string };

export type TotpChallenge = { status: "totp_required"; challengeId: string; expiresAt: string };

/** Senha (ou Google) certa de quem tem 2FA: falta o código do aplicativo. */
export class TotpRequiredError extends Error {
  readonly challengeId: string;
  readonly expiresAt: string;

  constructor(challenge: TotpChallenge) {
    super("Digite o código do seu aplicativo autenticador.");
    this.name = "TotpRequiredError";
    this.challengeId = challenge.challengeId;
    this.expiresAt = challenge.expiresAt;
  }
}

export function isTotpChallenge(value: unknown): value is TotpChallenge {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.status === "totp_required" && typeof record.challengeId === "string" && record.challengeId.length > 0;
}

/** Código do servidor (TOTP_CODE_INVALID, TOTP_CHALLENGE_INVALID, TOTP_LOCKED...) ou `undefined`. */
export function totpServerCode(err: unknown): string | undefined {
  const code = ApiError.from(err).details?.serverCode;
  return typeof code === "string" && code.startsWith("TOTP_") ? code : undefined;
}

/** Mensagem em pt-BR com a próxima ação para cada falha do 2FA. */
export function totpErrorMessage(err: unknown): string {
  // F1-FIX1: ligar/desligar o 2FA pede reautenticação com a senha atual.
  const serverCode = ApiError.from(err).details?.serverCode;
  if (serverCode === "AUTH_PASSWORD_CURRENT_INVALID") {
    return "A senha atual não confere. Digite a senha que você usa para entrar.";
  }
  // F1-FIX3: conta só com Google precisa de login recente (menos de 5 minutos) para ligar.
  if (serverCode === "AUTH_REAUTH_REQUIRED") {
    return "Para sua segurança, saia e entre de novo com o Google; depois ligue a verificação em até 5 minutos.";
  }
  if (serverCode === "AUTH_EMAIL_PROOF_REQUIRED") {
    return "Antes, confirme que o e-mail da conta é seu: use Esqueci minha senha na tela de entrada ou entre com o Google.";
  }
  if (serverCode === "AUTH_SECOND_FACTOR_REQUEST_INVALID") {
    return "Este pedido não vale mais. Entre de novo ou peça outro link de redefinição.";
  }
  if (serverCode === "AUTH_SECOND_FACTOR_REQUEST_RECENT") {
    return "O último pedido foi recusado há menos de 24 horas. Espere esse prazo, entre com o Google ou use Esqueci minha senha e peça pelo link do e-mail.";
  }
  if (serverCode === "AUTH_LAST_SIGN_IN_METHOD") {
    return "Esta é a única forma de entrar nesta conta. Crie uma senha ou cadastre uma chave de acesso antes de desligar.";
  }
  if (serverCode === "AUTH_STEP_UP_CANCELLED") return ApiError.from(err).message;
  switch (totpServerCode(err)) {
    case "TOTP_CODE_INVALID":
      return "Código incorreto. Confira o aplicativo autenticador e digite o código que aparece agora.";
    case "TOTP_CHALLENGE_INVALID":
      return "Esta verificação expirou. Entre com sua senha de novo.";
    case "TOTP_LOCKED":
      return "Muitas tentativas com código errado. Espere 15 minutos e tente de novo.";
    case "TOTP_ALREADY_ENABLED":
      return "A verificação em duas etapas já está ligada.";
    case "TOTP_NOT_ENABLED":
      return "A verificação em duas etapas não está ligada.";
    case "TOTP_SETUP_REQUIRED":
      return "Comece a configuração de novo para gerar um código.";
    case "TOTP_UNAVAILABLE":
      return "A verificação em duas etapas está indisponível agora. Tente de novo em alguns minutos.";
    default:
      return "Não foi possível concluir agora. Tente de novo em instantes.";
  }
}

/** Segredo em base32 para digitar à mão no aplicativo (quando não dá para ler o QR). */
export function secretFromOtpauthUrl(otpauthUrl: string): string {
  try {
    return new URL(otpauthUrl).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
}

const publicOptions = { skipAuth: true, skipTenant: true, skipGlobalErrorHandler: true, retry: false } as const;
const privateOptions = { skipGlobalErrorHandler: true, retry: false } as const;

export const TotpApiClient = {
  async status(): Promise<TotpStatus> {
    return (await api.get<Envelope<TotpStatus>>("/api/auth/totp/status", privateOptions)).data;
  },
  /** F1-FIX1: senha atual. F1-FIX3: conta só com Google manda sem senha (vale o login recente). */
  async setup(currentPassword?: string, extra: { skipStepUp?: boolean } = {}): Promise<{ otpauthUrl: string }> {
    const body = currentPassword ? { currentPassword } : {};
    return (await api.post<Envelope<{ otpauthUrl: string }>>("/api/auth/totp/setup", body, { ...privateOptions, ...extra })).data;
  },
  async confirm(code: string, extra: { skipStepUp?: boolean } = {}): Promise<{ recoveryCodes: string[] }> {
    return (await api.post<Envelope<{ recoveryCodes: string[] }>>("/api/auth/totp/confirm", { code }, { ...privateOptions, ...extra })).data;
  },
  /** F1-FIX3: só com um código do aplicativo ou de recuperação (a senha sozinha não desliga). */
  async disable(code: string): Promise<void> {
    await api.post<Envelope<{ enabled: false }>>("/api/auth/totp/disable", { code }, privateOptions);
  },
  /**
   * Quem não reconhece ou perdeu o segundo fator: registra o pedido; não libera a entrada. Com o link do e-mail e a senha atual,
   * `waitUntil` é a hora em que a própria pessoa pode concluir.
   */
  async requestReview(proof: SecondFactorProof): Promise<{ waitUntil: string | null }> {
    const { data } = await api.post<Envelope<{ accepted: true; waitUntil?: string | null }>>("/api/auth/second-factor-requests", proof, publicOptions);
    return { waitUntil: data?.waitUntil ?? null };
  },
  /** "Não fui eu" ou "não preciso mais": a recuperação em andamento da própria conta deixa de valer. */
  async cancelRecovery(): Promise<void> {
    await api.post<Envelope<{ cancelled: boolean }>>("/api/auth/second-factor-requests/cancel", {}, privateOptions);
  },
  async login(challengeId: string, code: string): Promise<AuthResponseData> {
    return (await api.post<Envelope<AuthResponseData>>("/api/auth/login/totp", { challengeId, code }, publicOptions)).data;
  },
};
