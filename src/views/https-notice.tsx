// Browsers only offer passkeys in a secure context: HTTPS, or localhost. Over plain HTTP
// on a LAN address the passkey pages can't work, so public/app.js shows this in place
// of their form when `window.isSecureContext` is false (SPEC.md §3.8). Only the browser
// knows, so the server always sends it, hidden.
export const HTTPS_RECIPES =
  "https://github.com/beerdie-app/beerdie-app/blob/main/docs/self-hosting.md#https";

export function HttpsNotice() {
  return (
    <section data-needs-https="" hidden>
      <h2>Passkeys need HTTPS</h2>
      <p>
        This browser only creates and uses passkeys on a page served over HTTPS (or from localhost),
        so you can't set up, join or sign in from this address. Ask whoever runs this league to put
        it behind HTTPS: see <a href={HTTPS_RECIPES}>the HTTPS recipes</a>.
      </p>
    </section>
  );
}
