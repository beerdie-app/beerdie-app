// @ts-check
// The app's one script (SPEC.md §3.8): the passkey ceremonies, registration and sign-in,
// and the invite link's fragment. Pages work as plain forms otherwise; there is no inline
// script.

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

/**
 * Signs in with a discoverable passkey from the server's JSON request options.
 * @param {any} options
 */
async function getCredential(options) {
  const credential = /** @type {PublicKeyCredential | null} */ (
    await navigator.credentials.get({
      publicKey: { ...options, challenge: fromBase64url(options.challenge) },
    })
  );
  if (!credential) throw new Error("no passkey was chosen");
  const response = /** @type {AuthenticatorAssertionResponse} */ (credential.response);
  if (!response.userHandle) throw new Error("this passkey doesn't belong to this league");
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      userHandle: toBase64url(response.userHandle),
    },
  };
}

/**
 * @typedef {object} Ceremony
 * @property {(options: any) => Promise<unknown>} run
 * @property {string} prompt
 * @property {string} unsupported
 */

/** @type {Record<string, Ceremony>} */
const CEREMONIES = {
  register: {
    run: createCredential,
    prompt: "Follow your device's prompt to create the passkey.",
    unsupported: "This browser can't create passkeys.",
  },
  signin: {
    run: getCredential,
    prompt: "Follow your device's prompt to sign in.",
    unsupported: "This browser can't use passkeys.",
  },
};

// Posts the form's fields as JSON to its action for options, runs the ceremony, and
// posts the result to data-finish.
/**
 * @param {HTMLFormElement} form
 * @param {Ceremony} ceremony
 */
function ceremonyForm(form, ceremony) {
  const status = form.querySelector(".status");
  /** @param {string} message */
  const show = (message) => {
    if (status) status.textContent = message;
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!window.PublicKeyCredential) {
      show(ceremony.unsupported);
      return;
    }
    const submit = form.querySelector("button");
    if (submit) submit.disabled = true;
    try {
      show("Checking…");
      const options = await postJson(form.action, Object.fromEntries(new FormData(form)));
      show(ceremony.prompt);
      const credential = await ceremony.run(options);
      const reply = await postJson(form.dataset.finish ?? "", credential);
      window.location.assign(reply.redirect);
    } catch (error) {
      show(error instanceof Error ? error.message : String(error));
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

// An invite link carries its token in the fragment, which the browser never sends to the
// server (SPEC.md §3.4). Copied into the form, it is posted with the other fields.
for (const input of document.querySelectorAll("input[data-from-fragment]")) {
  /** @type {HTMLInputElement} */ (input).value = window.location.hash.slice(1);
}

for (const form of document.querySelectorAll("form[data-webauthn]")) {
  const element = /** @type {HTMLFormElement} */ (form);
  const ceremony = Object.hasOwn(CEREMONIES, element.dataset.webauthn ?? "")
    ? CEREMONIES[element.dataset.webauthn ?? ""]
    : undefined;
  if (ceremony) ceremonyForm(element, ceremony);
}
