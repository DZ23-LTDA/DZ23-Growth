/**
 * Host público do Admin Master em produção (PLANO-MESTRE, D12).
 * F0-B7: constante única, usada pelo app (src/config/runtime.ts) e pelo build (vite.config.ts).
 * Sem `import.meta.env` aqui: o vite.config.ts roda no Node e importa este arquivo.
 */
export const DEFAULT_ADMIN_MASTER_HOST = "adm.dz23.com.br";

/** Rótulo de hostname: letras, dígitos e hífen, sem hífen nas pontas, até 63 caracteres. */
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * F3-FIX8/F3-FIX9: hostname PURO (sem esquema, porta, caminho, consulta, âncora, usuário nem espaço), em minúsculas e
 * com pelo menos dois rótulos; qualquer outra coisa → `null`. Usado pelo app (runtime.ts) e pelo build (vite.config.ts).
 */
export function pureAdminHostname(raw: string | undefined): string | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value.length === 0 || value.length > 253) return null;
  const labels = value.split(".");
  if (labels.length < 2 || !labels.every((label) => HOSTNAME_LABEL.test(label))) return null;
  return value;
}

/**
 * Host do Admin Master a partir de `VITE_ADMIN_HOST`: válido → ele; vazio ou ausente → o de produção (calado);
 * INVÁLIDO → o de produção e um aviso (o redirect monta `https://<host>`, então "evil.example/x", "https://…" ou
 * "host:porta" nunca passam). O aviso não repete o valor recebido.
 */
export function resolveAdminMasterHost(raw: string | undefined, warn: (message: string) => void = (message) => console.warn(message)): string {
  const host = pureAdminHostname(raw);
  if (host) return host;
  if ((raw ?? "").trim().length > 0) {
    warn(`VITE_ADMIN_HOST inválido (use só o nome do host, sem https://, porta ou caminho); usando ${DEFAULT_ADMIN_MASTER_HOST}.`);
  }
  return DEFAULT_ADMIN_MASTER_HOST;
}
