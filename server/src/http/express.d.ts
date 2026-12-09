import type { ApiKeyAuth, SessionAuth } from '../services/auth';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      sessionAuth?: SessionAuth;
      apiKeyAuth?: ApiKeyAuth;
    }
  }
}

export {};
