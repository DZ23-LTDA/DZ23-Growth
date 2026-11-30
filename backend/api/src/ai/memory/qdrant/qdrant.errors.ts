export type QdrantErrorCode =
  | 'QDRANT_UNAVAILABLE'
  | 'QDRANT_TIMEOUT'
  | 'QDRANT_PERMISSION_DENIED'
  | 'QDRANT_COLLECTION_NOT_FOUND'
  | 'QDRANT_INVALID_RESPONSE'
  | 'QDRANT_OPERATION_FAILED';

export class QdrantError extends Error {
  constructor(
    readonly code: QdrantErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'QdrantError';
  }
}

export function normalizeQdrantHttpError(status: number, fallback: QdrantErrorCode): QdrantError {
  if (status === 401 || status === 403) {
    return new QdrantError('QDRANT_PERMISSION_DENIED', 'Qdrant permission denied.');
  }

  if (status === 404) {
    return new QdrantError('QDRANT_COLLECTION_NOT_FOUND', 'Qdrant collection was not found.');
  }

  if (status >= 500) {
    return new QdrantError('QDRANT_UNAVAILABLE', 'Qdrant service is unavailable.');
  }

  return new QdrantError(fallback, 'Qdrant operation failed.');
}
