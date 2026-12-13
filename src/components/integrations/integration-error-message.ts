import { ApiError } from "@/lib/api";

function supportSuffix(error: ApiError): string {
  return error.requestId ? ` Código da tentativa: ${error.requestId}.` : "";
}

export function integrationConnectionErrorMessage(error: unknown): string {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : "";
  const suffix = supportSuffix(apiError);

  if (serverCode === "INTEGRATION_RNTRC_INVALID") {
    return `RNTRC inválido: informe os 8 dígitos do registro da ANTT.${suffix}`;
  }
  if (serverCode.includes("BASE_URL") || serverCode.includes("STORE_URL")) {
    return `O endereço informado não é válido para este serviço. Use a URL HTTPS principal mostrada no painel oficial.${suffix}`;
  }
  if (serverCode.endsWith("REQUEST_REJECTED") || serverCode.endsWith("PROVIDER_REJECTED")) {
    return `O provedor respondeu, mas recusou os dados ou as permissões desta conexão. Revise o cadastro no painel oficial.${suffix}`;
  }
  if (serverCode.includes("PERMISSION_DENIED") || serverCode.includes("ACCESS_REJECTED")) {
    return `A chave é válida, mas não possui a permissão necessária. Libere os acessos indicados no painel oficial e tente novamente.${suffix}`;
  }
  if (serverCode.includes("CREDENTIAL") || serverCode.includes("API_KEY") || serverCode.includes("API_TOKEN") || serverCode.includes("BEARER_TOKEN")) {
    return `A credencial ou uma permissão foi recusada. Confira se a chave está completa e se possui os acessos pedidos.${suffix}`;
  }
  if (serverCode.includes("RATE_LIMITED") || apiError.code === "rate_limited") {
    return `O limite de consultas do provedor foi atingido. Aguarde o prazo informado pelo provedor e tente novamente.${suffix}`;
  }
  if (serverCode.includes("ENDPOINT_REJECTED")) {
    return `O provedor respondeu, mas o endereço de validação foi recusado. Não altere a chave; informe este erro ao suporte.${suffix}`;
  }
  if (serverCode.includes("TIMEOUT") || apiError.code === "timeout" || apiError.httpStatus === 504) {
    return `A validação demorou mais que o esperado. A conexão não foi salva; tente novamente em alguns minutos.${suffix}`;
  }
  if (serverCode.includes("UNREACHABLE") || apiError.code === "network") {
    return `Não foi possível alcançar o provedor. Verifique sua internet e tente novamente; se persistir, informe o código ao suporte.${suffix}`;
  }
  if (serverCode.includes("DNS_FAILED")) {
    return `O endereço do serviço não foi encontrado. Confira se a URL foi digitada corretamente e se o domínio está ativo.${suffix}`;
  }
  if (serverCode.includes("TLS_FAILED")) {
    return `O certificado de segurança do serviço não pôde ser validado. Confira o HTTPS no painel oficial antes de tentar novamente.${suffix}`;
  }
  if (serverCode.includes("UNAVAILABLE") || apiError.httpStatus === 502) {
    return `O serviço do provedor está indisponível no momento. A conexão não foi salva; tente novamente mais tarde.${suffix}`;
  }
  if (apiError.code === "unauthorized") return "Sua sessão expirou. Entre novamente antes de conectar a integração.";
  if (apiError.code === "forbidden") return "Seu usuário não tem permissão para alterar integrações desta empresa.";
  if (apiError.httpStatus === 400) return `Revise os campos informados e siga os exemplos exibidos antes de tentar novamente.${suffix}`;
  return `Não foi possível validar a integração. Nenhuma credencial foi salva; informe o código ao suporte.${suffix}`;
}
