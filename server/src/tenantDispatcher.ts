import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express, Request, Response } from 'express';

export interface TenantRoute {
  host: string;
  app: Express;
}

/**
 * Host-based multi-tenancy: each tenant hostname is served by its own
 * Express app instance backed by its own SQLite database file
 * (database-per-tenant). A tenant with host `*` is the fallback for
 * unmatched hosts (single-tenant deployments and local development).
 */
export function tenantDispatcher(routes: TenantRoute[]) {
  const fallback = routes.find((route) => route.host === '*');
  return (req: IncomingMessage, res: ServerResponse): void => {
    const host = (req.headers.host ?? '').split(':')[0]!.toLowerCase();
    const route = routes.find((candidate) => candidate.host.toLowerCase() === host) ?? fallback;
    if (!route) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          error: { code: 'tenant_not_found', message: 'Unknown tenant host', requestId: null },
        }),
      );
      return;
    }
    route.app(req as Request, res as Response);
  };
}
