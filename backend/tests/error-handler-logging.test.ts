import { describe, expect, it, vi } from 'vitest';

import { logHandledRequestError } from '../api/src/plugins/error-handler.js';

describe('error handler logging', () => {
  it('records controlled client rejections once without serializing the original error', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const original = new Error('sensitive request detail');

    logHandledRequestError(logger, {
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      message: 'Request validation failed.',
      details: {},
    }, original);

    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith({
      event: 'request_failed',
      code: 'VALIDATION_ERROR',
      statusCode: 400,
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(original.message);
  });

  it('keeps server failures at error level with diagnostic context', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const original = new Error('database unavailable');

    logHandledRequestError(logger, {
      code: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
      message: 'Internal server error.',
      details: {},
    }, original);

    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith({
      event: 'request_failed',
      code: 'INTERNAL_SERVER_ERROR',
      statusCode: 500,
      error: original,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
