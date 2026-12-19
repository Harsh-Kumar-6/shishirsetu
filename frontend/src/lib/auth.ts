// Cognito sign-in with plain fetch (no Amplify SDK): USER_PASSWORD_AUTH + refresh tokens.
// The session lives in sessionStorage, so each browser tab can be a different role during a demo.
import type { Role } from '@shared/types';

const REGION = import.meta.env.VITE_REGION as string;
const CLIENT_ID = import.meta.env.VITE_USER_POOL_CLIENT_ID as string;
export const IS_DEMO = import.meta.env.VITE_DEMO === 'true' || import.meta.env.VITE_DEMO === '1';
const KEY = 'shishirsetu.session';

export interface User {
  username: string;
  roles: Role[];
  hospitalId: string | null;
}

export interface Session {
  idToken: string;
  refreshToken: string;
  expiresAt: number;
  user: User;
}

let current: Session | null = load();
const listeners = new Set<(s: Session | null) => void>();

function load(): Session | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function save(s: Session | null) {
  current = s;
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* private mode: session just won't survive a reload */
  }
  listeners.forEach((l) => l(s));
}

export const getSession = () => current;
export function onSession(fn: (s: Session | null) => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function decode(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(decodeURIComponent(escape(atob(part))));
}

function userFrom(idToken: string): User {
  const c = decode(idToken);
  const groups = (c['cognito:groups'] as string[] | undefined) ?? [];
  return {
    username: String(c['cognito:username'] ?? 'unknown'),
    roles: groups.filter((g): g is Role => ['Doctor', 'HospitalDesk', 'Crew', 'ControlRoom'].includes(g)),
    hospitalId: (c['custom:hospitalId'] as string | undefined) ?? null,
  };
}

async function cognito(target: string, body: unknown) {
  const res = await fetch(`https://cognito-idp.${REGION}.amazonaws.com/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.1',
      'X-Amz-Target': `AWSCognitoIdentityProviderService.${target}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = String(data.message ?? data.__type ?? 'Sign-in failed');
    throw new Error(/password|user/i.test(msg) ? 'Wrong username or password' : msg);
  }
  return data.AuthenticationResult as { IdToken: string; RefreshToken?: string; ExpiresIn: number };
}

function demoUser(username: string): User {
  const u = username.trim().toLowerCase();
  if (u === 'control') return { username: u, roles: ['ControlRoom'], hospitalId: null };
  if (/^doctor\.[a-h]$/.test(u)) return { username: u, roles: ['Doctor'], hospitalId: u.slice(-1).toUpperCase() };
  if (/^desk\.[a-h]$/.test(u)) return { username: u, roles: ['HospitalDesk'], hospitalId: u.slice(-1).toUpperCase() };
  if (/^crew\.(0[1-9]|10)$/.test(u)) return { username: u, roles: ['Crew'], hospitalId: null };
  throw new Error('Demo usernames: control, doctor.a–b, desk.a–h, crew.01–crew.10');
}

export async function signIn(username: string, password: string): Promise<Session> {
  if (IS_DEMO) {
    if (!password.trim()) throw new Error('Enter any password for local demo mode');
    const s: Session = {
      idToken: 'demo-token',
      refreshToken: 'demo-refresh',
      expiresAt: Date.now() + 24 * 3600_000,
      user: demoUser(username),
    };
    save(s);
    return s;
  }
  const r = await cognito('InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: CLIENT_ID,
    AuthParameters: { USERNAME: username.trim(), PASSWORD: password },
  });
  const s: Session = {
    idToken: r.IdToken,
    refreshToken: r.RefreshToken!,
    expiresAt: Date.now() + r.ExpiresIn * 1000,
    user: userFrom(r.IdToken),
  };
  if (!s.user.roles.length) throw new Error('This account has no role assigned');
  save(s);
  return s;
}

export function signOut() {
  save(null);
}

let refreshing: Promise<string> | null = null;

/** A valid ID token, refreshed a minute before it expires. Concurrent callers share one refresh. */
export async function idToken(force = false): Promise<string> {
  const s = current;
  if (!s) throw new Error('Not signed in');
  if (IS_DEMO) return 'demo-token';
  if (!force && s.expiresAt - 60_000 > Date.now()) return s.idToken;
  refreshing ??= cognito('InitiateAuth', {
    AuthFlow: 'REFRESH_TOKEN_AUTH',
    ClientId: CLIENT_ID,
    AuthParameters: { REFRESH_TOKEN: s.refreshToken },
  })
    .then((r) => {
      save({ ...s, idToken: r.IdToken, expiresAt: Date.now() + r.ExpiresIn * 1000, user: userFrom(r.IdToken) });
      return r.IdToken;
    })
    .catch((e) => {
      // Only a real rejection (expired / revoked) signs out. No network = keep the session.
      if (!(e instanceof TypeError)) save(null);
      throw e;
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}
