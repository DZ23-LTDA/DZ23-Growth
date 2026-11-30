// Espelha no navegador a regra do backend (integration-base-url.security.ts > assertSafeIntegrationBaseUrl)
// para a URL do servidor informada pela empresa (Evolution API): HTTPS, host público, sem usuário,
// senha, parâmetros ou fragmento. O backend continua sendo a autoridade; aqui é só para orientar
// antes de enviar.

import { isDeniedIpLiteral } from "./ip-address-policy";

function isPrivateHost(hostname: string): boolean {
  // F0-B7: "localhost." (nome absoluto, com ponto final) resolve para o mesmo host que "localhost".
  const normalized = hostname.toLowerCase().replace(/\.+$/u, "");
  return normalized === "localhost" || normalized.endsWith(".localhost") || isDeniedIpLiteral(normalized);
}

/** Devolve a mensagem de erro em português, ou `undefined` quando a URL é aceitável. */
export function integrationBaseUrlError(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Informe um endereço completo, como https://evolution.suaempresa.com.br.";
  }
  if (url.protocol !== "https:") return "O endereço precisa começar com https://.";
  if (url.username || url.password || url.search || url.hash || trimmed.includes("?") || trimmed.includes("#")) {
    return "Não inclua usuário, senha, parâmetros (?) ou âncora (#) no endereço.";
  }
  if (isPrivateHost(url.hostname)) return "Use um endereço público: localhost e redes internas são recusados.";
  return undefined;
}
