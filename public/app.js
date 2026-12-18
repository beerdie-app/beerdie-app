// @ts-check
// The app's one script (SPEC.md §3.8): the passkey ceremonies. Pages work as plain forms
// otherwise; there is no inline script.

/** @param {ArrayBuffer} buffer */
function toBase64url(buffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** @param {string} text */
function fromBase64url(text) {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "===".slice((base64.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/**
 * POSTs JSON and returns the parsed reply; a non-2xx reply throws its `error` message.
 * @param {string} url
 * @param {unknown} body
 */
async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  const reply = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(reply.error ?? `request failed (${response.status})`);
  return reply;
}

/**
 * Creates a passkey from the server's JSON creation options.
 * @param {any} options
 */
async function createCredential(options) {
  const credential = /** @type {PublicKeyCredential | null} */ (
    await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: fromBase64url(options.challenge),
        user: { ...options.user, id: fromBase64url(options.user.id) },
      },
    })
  );
  if (!credential) throw new Error("no passkey was created");
  const response = /** @type {AuthenticatorAttestationResponse} */ (credential.response);
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
    },
  };
}

/** @param {HTMLFormElement} form */
function registrationForm(form) {
  const status = form.querySelector(".status");
  /** @param {string} message */
  const show = (message) => {
    if (status) status.textContent = message;
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!window.PublicKeyCredential) {
      show("This browser can't create passkeys.");
      return;
    }
    const submit = form.querySelector("button");
    if (submit) submit.disabled = true;
    try {
      show("Checking…");
      const options = await postJson(form.action, Object.fromEntries(new FormData(form)));
      show("Follow your device's prompt to create the passkey.");
      const credential = await createCredential(options);
      const reply = await postJson(form.dataset.finish ?? "", credential);
      window.location.assign(reply.redirect);
    } catch (error) {
      show(error instanceof Error ? error.message : String(error));
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

for (const form of document.querySelectorAll('form[data-webauthn="register"]')) {
  registrationForm(/** @type {HTMLFormElement} */ (form));
}
