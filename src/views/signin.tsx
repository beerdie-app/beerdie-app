// public/app.js runs the passkey ceremony for forms marked data-webauthn="signin": it
// posts to the form's action for the options, then the passkey's answer to data-finish.
import { HttpsNotice } from "./https-notice";

export function SignInPage() {
  return (
    <>
      <h1>Sign in</h1>
      <p>Use the passkey you created when you joined this league. There's no password.</p>
      <HttpsNotice />
      <form
        method="post"
        action="/signin/options"
        data-webauthn="signin"
        data-finish="/signin/verify"
      >
        <p>
          <button type="submit">Sign in with a passkey</button>
        </p>
        <p class="status" role="status" />
      </form>
      <noscript>
        <p>Signing in with a passkey needs JavaScript.</p>
      </noscript>
      <p>No passkey on this device? Ask a league admin for a new invite link.</p>
    </>
  );
}
