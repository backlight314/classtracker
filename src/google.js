// "Sign in with Google" (OAuth 2.0 / OpenID Connect authorization-code flow).
// Enabled when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set.
const { baseUrl } = require('./util');

const AUTH_URL = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';

const enabled = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${baseUrl()}/auth/google/callback`;
const allowedDomains = () => (process.env.ALLOWED_EMAIL_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);

function authUrl(state) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  const d = allowedDomains();
  if (d.length === 1) p.set('hd', d[0]); // hint Google to show only school accounts
  return `${AUTH_URL}?${p}`;
}

// Exchange the code for an ID token. The token comes straight from Google over TLS,
// so its claims can be trusted after checking audience, issuer and expiry.
async function profileFromCode(code) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
    }),
  });
  if (!r.ok) throw new Error(`Google token exchange failed (${r.status})`);
  const { id_token } = await r.json();
  const claims = JSON.parse(Buffer.from(String(id_token).split('.')[1], 'base64url').toString());
  if (claims.aud !== process.env.GOOGLE_CLIENT_ID) throw new Error('Google token has the wrong audience');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new Error('Google token has the wrong issuer');
  if (claims.exp * 1000 < Date.now()) throw new Error('Google token expired');
  if (!claims.email || claims.email_verified === false) throw new Error('Google account email is not verified');
  return { email: claims.email.toLowerCase(), name: claims.name || claims.email.split('@')[0] };
}

const domainAllowed = (email) => {
  const d = allowedDomains();
  return !d.length || d.includes(email.split('@').pop().toLowerCase());
};

module.exports = { enabled, authUrl, profileFromCode, domainAllowed, allowedDomains };
