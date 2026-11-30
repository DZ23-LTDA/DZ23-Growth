export class WorkspaceRecordRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 404) {
    super(message);
    this.name = 'WorkspaceRecordRouteError';
  }
}
