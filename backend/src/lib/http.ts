import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { ZodError, type z, type ZodTypeAny } from 'zod';
import { ROLES, type Role } from '../shared/types';

export type Ev = APIGatewayProxyEventV2WithJWTAuthorizer;
export type Res = APIGatewayProxyStructuredResultV2;

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface Auth {
  sub: string;
  username: string;
  roles: Role[];
  hospitalId: string | null;
}

/** HTTP API passes Cognito groups either as an array or as the string "[A B]". */
export function parseGroups(raw: unknown): Role[] {
  const list = Array.isArray(raw)
    ? raw.map(String)
    : String(raw ?? '')
        .replace(/^\[|\]$/g, '')
        .split(/[\s,]+/)
        .filter(Boolean);
  return list.filter((g): g is Role => (ROLES as readonly string[]).includes(g));
}

export function authOf(ev: Ev): Auth {
  const c = ev.requestContext.authorizer?.jwt?.claims ?? {};
  return {
    sub: String(c.sub ?? ''),
    username: String(c['cognito:username'] ?? c.username ?? c.sub ?? 'unknown'),
    roles: parseGroups(c['cognito:groups']),
    hospitalId: c['custom:hospitalId'] ? String(c['custom:hospitalId']) : null,
  };
}

export function parseBody<S extends ZodTypeAny>(ev: Ev, schema: S): z.output<S> {
  if (!ev.body) throw new HttpError(400, 'BAD_REQUEST', 'Request body is required');
  let raw: unknown;
  try {
    raw = JSON.parse(ev.isBase64Encoded ? Buffer.from(ev.body, 'base64').toString() : ev.body);
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'Body is not valid JSON');
  }
  return schema.parse(raw);
}

export function pathParam(ev: Ev, name: string): string {
  const v = ev.pathParameters?.[name];
  if (!v) throw new HttpError(400, 'BAD_REQUEST', `Missing path parameter ${name}`);
  return v;
}

const json = (statusCode: number, data: unknown): Res => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(data),
});

type RouteFn = (ev: Ev, auth: Auth) => Promise<unknown>;

/** One Lambda serves several routes; ev.routeKey is e.g. "POST /hospitals/{id}/capacity". */
export function router(routes: Record<string, RouteFn>) {
  return async (ev: Ev): Promise<Res> => {
    const fn = routes[ev.routeKey];
    if (!fn) return json(404, { code: 'NO_ROUTE', message: ev.routeKey });
    try {
      const out = await fn(ev, authOf(ev));
      return json(200, out ?? { ok: true });
    } catch (err) {
      if (err instanceof HttpError) {
        return json(err.status, { code: err.code, message: err.message, ...err.extra });
      }
      if (err instanceof ZodError) {
        return json(400, { code: 'VALIDATION', message: 'Invalid request', issues: err.issues });
      }
      console.error('Unhandled error', { routeKey: ev.routeKey, err });
      return json(500, { code: 'INTERNAL', message: 'Something went wrong' });
    }
  };
}
