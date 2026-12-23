import { MIN_SETUP_TOKEN_DISTINCT, MIN_SETUP_TOKEN_LENGTH } from "../auth/setup";
import { HttpsNotice } from "./https-notice";

// public/app.js runs the passkey ceremony for forms marked data-webauthn="register":
// it posts the fields as JSON to the form's action, then the credential to data-finish.
export function SetupPage() {
  return (
    <>
      <h1>Set up your league</h1>
      <p>
        Enter the setup token you configured as <code>SETUP_TOKEN</code>, and the name other players
        will see (a nickname is fine). Then create a passkey on this device: you become the league's
        first admin.
      </p>
      <HttpsNotice />
      <form
        method="post"
        action="/setup/options"
        data-webauthn="register"
        data-finish="/setup/register"
      >
        <p>
          <label>
            Setup token{" "}
            <input
              type="password"
              name="token"
              required
              minlength={MIN_SETUP_TOKEN_LENGTH}
              autocomplete="off"
            />
          </label>
        </p>
        <p>
          <label>
            Display name <input name="displayName" required autocomplete="nickname" />
          </label>
        </p>
        <p>
          <button type="submit">Create admin passkey</button>
        </p>
        <p class="status" role="status" />
      </form>
      <noscript>
        <p>Creating a passkey needs JavaScript.</p>
      </noscript>
    </>
  );
}

// Setup reopened by a rotated SETUP_TOKEN (SPEC.md §3.4 "Recovery"). The page is public,
// so it never lists the players: the holder of the token types the name.
export function RecoveryPage() {
  return (
    <>
      <h1>Recover admin access</h1>
      <p>
        <code>SETUP_TOKEN</code> has changed since this league was set up, so setup is open once
        more to recover admin access. Enter the new token and the display name of the player who
        should become admin. They create a new passkey on this device, and their old passkeys and
        sessions stop working.
      </p>
      <HttpsNotice />
      <form
        method="post"
        action="/setup/options"
        data-webauthn="register"
        data-finish="/setup/register"
      >
        <p>
          <label>
            Setup token{" "}
            <input
              type="password"
              name="token"
              required
              minlength={MIN_SETUP_TOKEN_LENGTH}
              autocomplete="off"
            />
          </label>
        </p>
        <p>
          <label>
            Display name <input name="displayName" required autocomplete="off" />
          </label>
        </p>
        <p>
          <button type="submit">Recover admin passkey</button>
        </p>
        <p class="status" role="status" />
      </form>
      <noscript>
        <p>Creating a passkey needs JavaScript.</p>
      </noscript>
    </>
  );
}

export function SetupUnavailablePage() {
  return (
    <>
      <h1>Setup is not available</h1>
      <p>
        <code>SETUP_TOKEN</code> is not set, or is too weak: it needs at least{" "}
        {MIN_SETUP_TOKEN_LENGTH} characters, at least {MIN_SETUP_TOKEN_DISTINCT} of them different.
      </p>
      <p>
        Generate one with <code>openssl rand -base64 32</code>. Set it as a secret in the Cloudflare
        dashboard, or in the <code>.env</code> file next to <code>docker-compose.yml</code> followed
        by <code>docker compose up -d</code>. Then reload this page.
      </p>
    </>
  );
}
