import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../errors';
import type { Logger } from '../../logger';

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: 'not_found',
      message: `No route for ${req.method} ${req.path}`,
      requestId: req.requestId,
    },
  });
}

export function errorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) {
      next(error);
      return;
    }

    let status = 500;
    let code = 'internal_error';
    let message = 'An unexpected error occurred';
    let details: unknown;

    if (error instanceof AppError) {
      status = error.status;
      code = error.code;
      message = error.message;
      details = error.details;
    } else if (typeof error === 'object' && error !== null) {
      const candidate = error as { type?: string; status?: number; code?: string; message?: string };
      if (candidate.type === 'entity.too.large' || candidate.status === 413) {
        status = 413;
        code = 'payload_too_large';
        message = 'Request body is too large';
      } else if (candidate.type === 'entity.parse.failed') {
        status = 400;
        code = 'invalid_json';
        message = 'Request body is not valid JSON';
      } else if (candidate.code === 'LIMIT_FILE_SIZE') {
        status = 413;
        code = 'payload_too_large';
        message = 'Request body is too large';
      }
    }

    if (status >= 500) {
      logger.error(
        { err: error, requestId: req.requestId, method: req.method, path: req.path },
        'Unhandled request error',
      );
    } else {
      logger.debug(
        { requestId: req.requestId, method: req.method, path: req.path, code },
        'Request rejected',
      );
    }

    res.status(status).json({
      error: {
        code,
        message,
        requestId: req.requestId,
        ...(details === undefined ? {} : { details }),
      },
    });
  };
}
