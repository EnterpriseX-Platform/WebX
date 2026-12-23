// webx-control's signed acting token, for the tests of the routes that place a workspace's own service account by it (C4 step 8 and 10):
// a key made for the test, tokens signed as webx-control signs them (EdDSA over base64url(header).base64url(claims), kid = the first 8
// bytes of the public key), and the key set served to the engine's own wiring (src/utils/webx-token.ts) through `fetch`, as webx-control
// serves it. Nothing here is a mock of the engine: the route reads the headers and checks the token with the code it runs.
import crypto from 'node:crypto';

const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync('ed25519');
const { privateKey: OTHER } = crypto.generateKeyPairSync('ed25519');
const JWK = PUB.export({ format: 'jwk' }) as { x: string };
const KID = Buffer.from(JWK.x, 'base64url').subarray(0, 8).toString('base64url');
const SET = { keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: KID, x: JWK.x }] };

export const CONTROL = 'http://control.acting.test';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A token for `email` acting in `tenant` with `role`, valid now; `over` changes any claim, `signedBy: 'other'` signs it with a key
 * webx-control did not publish. */
export function actingToken(tenant: string, role: string | null = 'editor', over: Record<string, unknown> = {}, signedBy: 'control' | 'other' = 'control'): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'webx-control', aud: 'engine', sub: 'ann@' + tenant + '.test', uid: '12', sid: 'S1', tid: tenant, role, crole: null, sa: false,
    iat: now, nbf: now - 1, exp: now + 60, jti: 'j' + Math.random().toString(36).slice(2), ...over,
  };
  const h = b64({ alg: 'EdDSA', typ: 'JWT', kid: KID });
  const c = b64(claims);
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), signedBy === 'other' ? OTHER : KEY).toString('base64url')}`;
}

/** The headers Studio sends with a call for someone: the token, and the unsigned headers beside it (strapi-cms/src/index.ts reads both). */
export function actingHeaders(tenant: string, role: string | null = 'editor', over: Record<string, unknown> = {}) {
  const email = String(over.sub ?? 'ann@' + tenant + '.test');
  return { 'x-webx-acting': actingToken(tenant, role, over), 'x-webx-acting-email': email, 'x-webx-acting-tenant': tenant };
}

/** For the length of a test file: the engine checks acting tokens (WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN) against the key set
 * that webx-control serves, which `fetch` answers here. Returns what puts things back. */
export function engineChecksActingTokens(): () => void {
  const was = { url: process.env.WEBX_CONTROL_URL, engine: process.env.WEBX_CONTROL_ENGINE_TOKEN, service: process.env.WEBX_CONTROL_SERVICE_TOKEN, fetch: globalThis.fetch };
  process.env.WEBX_CONTROL_URL = CONTROL;
  process.env.WEBX_CONTROL_ENGINE_TOKEN = 'engine-token-for-the-tests';
  delete process.env.WEBX_CONTROL_SERVICE_TOKEN; // the dashboard then reads nothing from webx-control but the key set
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === CONTROL + '/.well-known/jwks.json') return new Response(JSON.stringify(SET), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error('the test did not expect a call to ' + url);
  }) as typeof fetch;
  return () => {
    for (const [k, v] of [['WEBX_CONTROL_URL', was.url], ['WEBX_CONTROL_ENGINE_TOKEN', was.engine], ['WEBX_CONTROL_SERVICE_TOKEN', was.service]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    globalThis.fetch = was.fetch;
  };
}
