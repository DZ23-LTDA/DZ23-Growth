/*
 * Confirmação extra (chave de acesso): ponte entre o cliente HTTP e o diálogo único.
 * O cliente reconhece o 403, chama quem estiver registrado e, confirmado, repete o mesmo pedido uma vez.
 */
import type { ApiError } from "@/lib/http/ApiError";

export type StepUpMethod = "passkey" | "totp" | "recovery_code";

export interface StepUpChallenge {
  code: "AUTH_STEP_UP_REQUIRED" | "AUTH_REAUTH_REQUIRED";
  methods: StepUpMethod[];
  reauthentication: "password" | "recent_login";
}

export type StepUpOutcome = "confirmed" | "cancelled";
type StepUpHandler = (challenge: StepUpChallenge) => Promise<StepUpOutcome>;

let handler: StepUpHandler | null = null;
let pending: Promise<StepUpOutcome> | null = null;
let answered = 0;
let lastOutcome: StepUpOutcome = "cancelled";

export function setStepUpHandler(next: StepUpHandler | null): void {
  handler = next;
  pending = null;
}

/** Tirada antes de cada envio: diz depois se a janela já foi respondida enquanto o pedido estava no ar. */
export function stepUpMark(): number {
  return answered;
}

/**
 * Uma janela por vez. `own` é falso quando o pedido aproveita a resposta dada a outro: se ainda assim o
 * servidor recusar, ele pode abrir a janela de novo.
 */
export async function askStepUp(challenge: StepUpChallenge, sentAt: number): Promise<{ outcome: StepUpOutcome; own: boolean } | null> {
  if (!handler) return null;
  if (sentAt !== answered) return { outcome: lastOutcome, own: false };
  if (pending) return { outcome: await pending, own: false };
  pending = handler(challenge).then((outcome) => {
    answered += 1;
    lastOutcome = outcome;
    pending = null;
    return outcome;
  });
  return { outcome: await pending, own: true };
}

/** `undefined` quando o erro não é um pedido de confirmação que o diálogo saiba atender. */
export function stepUpChallengeFrom(error: ApiError, path: string): StepUpChallenge | undefined {
  if (error.httpStatus !== 403) return undefined;
  const { serverCode, methods, reauthentication } = error.details ?? {};
  const how = reauthentication === "recent_login" ? "recent_login" : "password";
  // Mexer nos próprios métodos e encerrar as outras sessões: sem método cadastrado, a senha basta e o mesmo pedido é repetido.
  const passwordEnough = /^\/api\/auth\/(passkeys\/(?!step-up\/|authentication\/|review\/)|recovery-codes|sessions\/revoke-others)\b/u.test(path);
  if (serverCode === "AUTH_STEP_UP_REQUIRED" && Array.isArray(methods)) {
    const firstMethod = passwordEnough && methods.length === 0 && how === "password";
    return { code: firstMethod ? "AUTH_REAUTH_REQUIRED" : serverCode, methods: methods as StepUpMethod[], reauthentication: how };
  }
  // Conta sem senha só resolve entrando de novo: a própria tela explica.
  if (serverCode === "AUTH_REAUTH_REQUIRED" && how === "password" && passwordEnough) {
    return { code: serverCode, methods: [], reauthentication: how };
  }
  return undefined;
}
