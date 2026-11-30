import { ApiError } from "@/lib/api";
import { friendlyMessage } from "@/lib/http/errorMapper";

export function loginErrorMessage(err: unknown): string {
  const error = ApiError.from(err);
  if (error.code === "unauthorized") {
    return "E-mail ou senha inválidos.";
  }
  if (error.code === "network") {
    return "Não foi possível conectar à API do DZ23. Verifique sua conexão e tente novamente.";
  }
  if (error.code === "timeout") {
    return "A API do DZ23 demorou para responder. Tente novamente em instantes.";
  }
  return friendlyMessage(error);
}
