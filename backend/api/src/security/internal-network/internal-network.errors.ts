import type { InternalNetworkErrorCode } from './internal-network.types.js';

export class InternalNetworkError extends Error {
  constructor(
    readonly code: InternalNetworkErrorCode,
    message: string,
    readonly statusCode = code === 'INTERNAL_NETWORK_INVALID_IP' ? 400 : 403,
  ) {
    super(message);
    this.name = 'InternalNetworkError';
  }

  toJSON(): { name: string; code: InternalNetworkErrorCode; message: string; statusCode: number } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
    };
  }
}
