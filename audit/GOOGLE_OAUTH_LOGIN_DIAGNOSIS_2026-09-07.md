# Google OAuth login diagnosis — 2026-09-07

## Symptom

Clicking Google sign-in on `https://app.dz23.com.br/auth/login` reaches
`accounts.google.com`, which returns:

- `Acesso bloqueado: erro de autorizacao`
- `no registered origin`
- `Erro 401: invalid_client`

## Live evidence

- `GET https://api.dz23.com.br/api/auth/google/config`
  - `enabled: true`
  - `clientId: 638003907971-t78se62fg1vhrqg12402fsk7j1st3b1g.apps.googleusercontent.com`
- `GET https://app.dz23.com.br/auth/login`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Content-Security-Policy` allows `https://accounts.google.com`
- The web login implementation uses Google Identity Services:
  - it loads `https://accounts.google.com/gsi/client`
  - it initializes the button with `client_id` from `/api/auth/google/config`
  - it posts the returned Google credential to `POST /api/auth/google`

## Root cause

The application-side flow is already origin-safe and fail-closed. The failure is
at Google OAuth client registration for the live web client.

The production web client is using a Google OAuth client whose web registration
is not currently accepted for the login origin.

## Exact runtime values

- Origin used by the login surface: `https://app.dz23.com.br`
- Login surface path: `/auth/login`
- No explicit redirect URI is used by this web login flow; this is a Google
  Identity Services button flow, not a backend authorization-code redirect
  login.

## Masked client fingerprint

- `638003907971-…3b1g.apps.googleusercontent.com`

## Required operator action

In the already authorized Google Cloud Console account for project `638003907971`:

1. Open the existing OAuth web client used by production.
2. Add exactly this authorized JavaScript origin:

   - `https://app.dz23.com.br`

3. Verify the client is a web application client.
4. Save and wait for propagation.
5. Re-test Google sign-in on `https://app.dz23.com.br/auth/login`.

## Post-change verification

- The login page should still fetch the client ID from
  `/api/auth/google/config`.
- The Google button should initialize without the origin/client error.
- A successful consent/login should then proceed to the app session boundary
  without weakening nonce/state/session handling.

## Notes

- Do not create a new OAuth client if the current production client can be
  repaired.
- Do not add wildcards or unrelated domains.
- Do not change auth-origin, CSP, nonce, PKCE, or session protections.
