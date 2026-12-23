// The page an invite link opens. Its token is in the link's fragment, which the browser
// never sends: public/app.js copies it into the hidden field, then runs the passkey
// ceremony as for setup, posting the fields to the form's action and the passkey to
// data-finish.
import { HttpsNotice } from "./https-notice";

export function InvitePage() {
  return (
    <>
      <h1>Join the league</h1>
      <p>
        You've been invited to this league. Create a passkey on this device to join: there's no
        password. The admin who invited you chose the name other players will see.
      </p>
      <p>
        If an admin sent you this link because you lost your device, the passkey you create here
        replaces your old ones, which stop working.
      </p>
      <HttpsNotice />
      <form
        method="post"
        action="/invite/options"
        data-webauthn="register"
        data-finish="/invite/register"
      >
        <input type="hidden" name="token" data-from-fragment="" />
        <p>
          <button type="submit">Create passkey and join</button>
        </p>
        <p class="status" role="status" />
      </form>
      <noscript>
        <p>Creating a passkey needs JavaScript.</p>
      </noscript>
    </>
  );
}
