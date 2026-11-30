export type StorageErrorCode =
  | 'STORAGE_UNAVAILABLE'
  | 'BUCKET_NOT_FOUND'
  | 'OBJECT_NOT_FOUND'
  | 'STORAGE_PERMISSION_DENIED'
  | 'SIGNED_URL_ERROR';

export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

type AwsLikeError = {
  name?: string;
  Code?: string;
  code?: string;
  $metadata?: {
    httpStatusCode?: number;
  };
};

export function normalizeStorageError(error: unknown, fallback: StorageErrorCode): StorageError {
  if (error instanceof StorageError) {
    return error;
  }

  const awsError = error as AwsLikeError;
  const name = awsError.name ?? awsError.Code ?? awsError.code ?? '';
  const statusCode = awsError.$metadata?.httpStatusCode;

  if (statusCode === 403 || name === 'AccessDenied' || name === 'Forbidden') {
    return new StorageError('STORAGE_PERMISSION_DENIED', 'Storage permission denied.');
  }

  if (fallback === 'BUCKET_NOT_FOUND' || name === 'NoSuchBucket') {
    return new StorageError('BUCKET_NOT_FOUND', 'Storage bucket was not found.');
  }

  if (
    fallback === 'OBJECT_NOT_FOUND'
    || statusCode === 404
    || name === 'NoSuchKey'
    || name === 'NotFound'
    || name === 'NoSuchBucket'
  ) {
    return new StorageError('OBJECT_NOT_FOUND', 'Storage object was not found.');
  }

  if (fallback === 'SIGNED_URL_ERROR') {
    return new StorageError('SIGNED_URL_ERROR', 'Could not create storage signed URL.');
  }

  return new StorageError('STORAGE_UNAVAILABLE', 'Storage service is unavailable.');
}
