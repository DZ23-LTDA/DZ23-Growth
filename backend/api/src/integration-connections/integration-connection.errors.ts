export class IntegrationConnectionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "IntegrationConnectionError";
  }
}

export function connectionErrorCode(error: unknown): string {
  return error instanceof IntegrationConnectionError
    ? error.code
    : "INTEGRATION_UNEXPECTED_ERROR";
}

export function normalizeIntegrationProviderError(error: unknown, timedOut = false): IntegrationConnectionError {
  if (error instanceof IntegrationConnectionError) return error;
  if (timedOut || errorName(error) === 'AbortError' || errorCode(error) === 'ETIMEDOUT') {
    return new IntegrationConnectionError('INTEGRATION_VALIDATION_TIMEOUT', 'Integration validation timed out.', 504);
  }
  const code = errorCode(error);
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL'].includes(code)) {
    return new IntegrationConnectionError('INTEGRATION_PROVIDER_DNS_FAILED', 'Integration provider DNS lookup failed.', 502);
  }
  if (isTlsErrorCode(code)) {
    return new IntegrationConnectionError('INTEGRATION_PROVIDER_TLS_FAILED', 'Integration provider TLS validation failed.', 502);
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) {
    return new IntegrationConnectionError('INTEGRATION_PROVIDER_UNREACHABLE', 'Integration provider could not be reached.', 502);
  }
  return new IntegrationConnectionError('INTEGRATION_PROVIDER_UNAVAILABLE', 'Integration provider is temporarily unavailable.', 502);
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const direct = 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (direct) return direct.toUpperCase();
  return 'cause' in error ? errorCode(error.cause) : '';
}

function errorName(error: unknown): string { return error instanceof Error ? error.name : ''; }
function isTlsErrorCode(code: string): boolean {
  return code.startsWith('ERR_TLS_') || code.startsWith('CERT_') || code.startsWith('UNABLE_TO_VERIFY_')
    || ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_SSL_WRONG_VERSION_NUMBER'].includes(code);
}
