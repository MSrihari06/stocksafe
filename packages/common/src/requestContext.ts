import type { UserRole } from './auth.js';
import type { TraceContext } from './telemetry.js';

export interface AuthContext {
  readonly userId: string;
  readonly role: UserRole;
}

declare global {
  // Express extends Request via global namespace merging.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      traceContext?: TraceContext;
      auth?: AuthContext;
    }
  }
}
