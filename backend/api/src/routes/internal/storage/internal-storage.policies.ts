import type { ProtectedRoutePolicy } from '../../../security/index.js';

export const internalStorageUploadPolicy: ProtectedRoutePolicy = {
  method: 'POST',
  path: '/api/internal/storage/upload',
  mode: 'permission',
  description: 'Internal storage upload contract. Not registered publicly by default.',
  permission: {
    permission: 'storage:upload',
    context: (request) => {
      const body = request.body as { tenantId?: string; companyId?: string };

      return {
        tenantId: body.tenantId ?? '',
        ...(body.companyId ? { companyId: body.companyId } : {}),
      };
    },
  },
};
