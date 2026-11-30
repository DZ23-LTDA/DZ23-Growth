export type InternalServiceIdentity = {
  serviceName: string;
  authenticatedAt: string;
  /** F0-D8b: serviço com token próprio só alcança estas rotas ("MÉTODO /caminho/:param"). */
  allowedRoutes?: readonly string[];
};

export type InternalServiceClaims = {
  serviceName: string;
};

export type InternalServiceAuthConfig = {
  token: string;
  serviceName: string;
  allowedNames: string[];
  /** Serviços com token próprio (nome -> token). Ter o token próprio é o que os libera. */
  namedTokens?: Readonly<Record<string, string>>;
  /** Rotas que cada serviço com token próprio pode chamar; fora da lista, 403. */
  routeAllowlist?: Readonly<Record<string, readonly string[]>>;
};

export type InternalServiceAuthErrorCode =
  | 'INTERNAL_SERVICE_AUTH_REQUIRED'
  | 'INTERNAL_SERVICE_UNSAFE_CONFIGURATION'
  | 'INTERNAL_SERVICE_INVALID_TOKEN'
  | 'INTERNAL_SERVICE_NOT_ALLOWED'
  | 'INTERNAL_SERVICE_ROUTE_NOT_ALLOWED';

export type InternalServiceValidationResult = {
  valid: boolean;
  identity?: InternalServiceIdentity;
  errorCode?: InternalServiceAuthErrorCode;
};
