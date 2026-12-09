import type { Request } from 'express';
import { badRequest } from '../errors';

/** Express 5 types allow string[] for params in some contexts; routes define scalar params. */
export function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw badRequest(`Invalid route parameter: ${name}`);
  }
  return value;
}
