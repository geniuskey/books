import { createRemoteJWKSet, jwtVerify } from 'jose';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
export const ADMIN_EMAIL = 'geniuskey@gmail.com';
export const isAdminAccount = payload => payload?.email === ADMIN_EMAIL;

// Any Google account with a verified email address.
export async function verifyGoogleToken(token, clientId, keys = googleKeys) {
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ['RS256'],
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: clientId,
    requiredClaims: ['exp', 'iat', 'sub', 'email', 'email_verified'],
    maxTokenAge: '2 hours',
  });
  if (payload.email_verified !== true || typeof payload.sub !== 'string' || !payload.sub) throw new Error('Unverified account');
  return payload;
}

export async function verifyAdminToken(token, clientId, keys = googleKeys) {
  const payload = await verifyGoogleToken(token, clientId, keys);
  if (!isAdminAccount(payload)) throw new Error('Not an administrator');
  return payload;
}

// No credentials means an anonymous reader; supplied credentials must be a valid Google sign-in.
export async function authorIdentity(request, env) {
  const authorization = request.headers.get('Authorization');
  if (authorization === null) return null;
  const token = authorization.match(/^Bearer ([^\s]+)$/)?.[1];
  if (!env.GOOGLE_CLIENT_ID || !token || token.length > 8192) throw new Error('Invalid credentials');
  const payload = await verifyGoogleToken(token, env.GOOGLE_CLIENT_ID);
  return { sub: payload.sub, admin: isAdminAccount(payload) };
}
