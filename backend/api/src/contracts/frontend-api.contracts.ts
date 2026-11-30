export const frontendApiModules = [
  'Auth',
  'Users',
  'Companies',
  'Membership',
  'Tenant',
  'Workspace',
  'Notifications',
  'Contracts',
  'Storage',
  'AI',
  'Sofia',
] as const;

export const frontendApiEnvelopeFields = [
  'success',
  'data',
  'error',
  'meta',
  'requestId',
  'timestamp',
] as const;

export const frontendApiPaginationFields = [
  'page',
  'pageSize',
  'totalItems',
  'totalPages',
  'hasNextPage',
  'hasPreviousPage',
] as const;

export const frontendApiPublicEndpoints = [
  { method: 'POST', path: '/api/auth/login', module: 'Auth', auth: 'public' },
  { method: 'GET', path: '/api/auth/google/config', module: 'Auth', auth: 'public' },
  { method: 'POST', path: '/api/auth/google', module: 'Auth', auth: 'public' },
  { method: 'POST', path: '/api/auth/refresh', module: 'Auth', auth: 'public' },
  { method: 'POST', path: '/api/auth/logout', module: 'Auth', auth: 'bearer' },
  { method: 'GET', path: '/api/auth/me', module: 'Auth', auth: 'bearer' },
  { method: 'POST', path: '/api/auth/password/change', module: 'Auth', auth: 'bearer' },
  { method: 'GET', path: '/api/auth/sessions', module: 'Auth', auth: 'bearer' },
  { method: 'POST', path: '/api/auth/sessions/revoke-others', module: 'Auth', auth: 'bearer' },
  { method: 'PATCH', path: '/api/auth/sessions/{sessionId}', module: 'Auth', auth: 'bearer' },
  { method: 'DELETE', path: '/api/auth/sessions/{sessionId}', module: 'Auth', auth: 'bearer' },
  { method: 'GET', path: '/api/health', module: 'System', auth: 'public' },
  { method: 'GET', path: '/api/live', module: 'System', auth: 'public' },
  { method: 'GET', path: '/api/ready', module: 'System', auth: 'public' },
  { method: 'GET', path: '/api/version', module: 'System', auth: 'public' },
] as const;

export type FrontendApiModule = typeof frontendApiModules[number];
export type FrontendApiEnvelopeField = typeof frontendApiEnvelopeFields[number];
