// Tiny API client for scripts: logs in through Cognito like the web app does.
import { CognitoIdentityProviderClient, InitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import type { StackOutputs } from './stack';

export async function login(out: StackOutputs, username: string, password = process.env.SEED_PASSWORD) {
  if (!password) throw new Error('SEED_PASSWORD is not set. Run `npm run seed` first (it creates backend/.env).');
  const c = new CognitoIdentityProviderClient({ region: out.Region });
  const res = await c.send(
    new InitiateAuthCommand({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: out.UserPoolClientId,
      AuthParameters: { USERNAME: username, PASSWORD: password },
    }),
  );
  const idToken = res.AuthenticationResult?.IdToken;
  if (!idToken) throw new Error(`Login failed for ${username}`);
  return idToken;
}

export function client(out: StackOutputs, token: string, retryThrottles = false) {
  return async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    for (let i = 0; ; i++) {
      const res = await fetch(out.ApiUrl + path, {
        method,
        headers: { authorization: token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const throttled = res.status === 429 || res.status === 503 || (res.status === 500 && !(await peekIsOurs(res)));
      if (retryThrottles && throttled && i < 30) {
        await new Promise((r) => setTimeout(r, Math.random() * Math.min(4000, 100 * 2 ** i)));
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as T;
      return { status: res.status, data };
    }
  };
}

/** Our handlers always return a JSON body with a code; a bare 500 means Lambda was throttled. */
async function peekIsOurs(res: Response): Promise<boolean> {
  try {
    const j = (await res.clone().json()) as { code?: string };
    return !!j.code;
  } catch {
    return false;
  }
}
