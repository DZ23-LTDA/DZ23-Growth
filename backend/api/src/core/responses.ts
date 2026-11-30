export type SuccessResponse<TData> = {
  success: true;
  data: TData;
  error: null;
  meta: Record<string, unknown>;
  requestId: string;
  timestamp: string;
};

export type ErrorResponse = {
  success: false;
  data: null;
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
  meta: Record<string, unknown>;
  /**
   * Legacy aliases retained until frontend contracts migrate fully to error.code/message/details.
   */
  code: string;
  message: string;
  requestId: string;
  timestamp: string;
  details: Record<string, unknown>;
};

export function successResponse<TData>(
  data: TData,
  requestId: string,
  meta: Record<string, unknown> = {},
): SuccessResponse<TData> {
  return {
    success: true,
    data,
    error: null,
    meta,
    requestId,
    timestamp: new Date().toISOString(),
  };
}

export function errorResponse(params: {
  code: string;
  message: string;
  requestId: string;
  details?: Record<string, unknown>;
}): ErrorResponse {
  return {
    success: false,
    data: null,
    error: {
      code: params.code,
      message: params.message,
      details: params.details ?? {},
    },
    meta: {},
    code: params.code,
    message: params.message,
    requestId: params.requestId,
    timestamp: new Date().toISOString(),
    details: params.details ?? {},
  };
}
