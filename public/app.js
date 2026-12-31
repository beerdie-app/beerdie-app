// @ts-check
// The app's one script (SPEC.md §3.8): the passkey ceremonies, registration and sign-in,
// the export a setup imports, the invite link's fragment, the service worker and what
// goes with it (the offline banner, write forms disabled offline, sign-out clearing every
// cache), and the app badge. Pages work as plain forms otherwise; there is no inline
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

// The form's fields, for posting as JSON. A file input's file is read here and posted parsed,
// with the other fields: the export, at setup (SPEC.md §3.9). The server checks it in full.
/** @param {HTMLFormElement} form */
async function formFields(form) {
  /** @type {Record<string, unknown>} */
  const fields = {};
  for (const [name, value] of new FormData(form)) {
    if (typeof value === "string") {
      fields[name] = value;
      continue;
    }
    try {
      fields[name] = JSON.parse(await value.text());
    } catch {
      throw new Error("That file isn't an export: it can't be read as JSON.");
    }
  }
  return fields;
}

// Posts the form's fields as JSON to its action for options, runs the ceremony, and
// posts the result to data-finish. With data-carry, the named field goes with the result
// as { credential, <field> }: the server keeps nothing between the steps.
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
      const fields = await formFields(form);
      const options = await postJson(form.action, fields);
      show(ceremony.prompt);
      const credential = await ceremony.run(options);
      const carry = form.dataset.carry;
      const finished = carry ? { credential, [carry]: fields[carry] } : credential;
      const reply = await postJson(form.dataset.finish ?? "", finished);
      window.location.assign(reply.redirect);
    } catch (error) {
      show(error instanceof Error ? error.message : String(error));
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

// An invite link carries its token in the fragment, which the browser never sends to the
// server (SPEC.md §3.4). Copied into the form, it is posted with the other fields. Then it
// leaves the address bar and the tab's back/forward history, so it can't be read or copied
// from there. The browser's history list still keeps the link as it was opened. Retrying
// in the form still works; a reload needs the link.
const fragmentInputs = document.querySelectorAll("input[data-from-fragment]");
for (const input of fragmentInputs) {
  /** @type {HTMLInputElement} */ (input).value = window.location.hash.slice(1);
}
if (fragmentInputs.length > 0 && window.location.hash !== "") {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

for (const form of document.querySelectorAll("form[data-webauthn]")) {
  const element = /** @type {HTMLFormElement} */ (form);
  const ceremony = Object.hasOwn(CEREMONIES, element.dataset.webauthn ?? "")
    ? CEREMONIES[element.dataset.webauthn ?? ""]
    : undefined;
  if (ceremony) ceremonyForm(element, ceremony);
}

// Passkeys need a secure context (HTTPS, or localhost). Without one, the pages that use
// them show why in place of a form that can't work.
if (!window.isSecureContext) {
  for (const notice of document.querySelectorAll("[data-needs-https]")) {
    /** @type {HTMLElement} */ (notice).hidden = false;
  }
  for (const form of document.querySelectorAll("form[data-webauthn]")) {
    /** @type {HTMLElement} */ (form).hidden = true;
  }
}

// The service worker keeps member pages for reading offline (public/sw.js). Browsers
// offer it only in a secure context. Without it the app works as before, online.
if (window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

// Offline, a member page shows how old it is (the banner holds the time the server
// rendered it), and every form that writes is disabled until the connection is back.
// GET forms, such as the season picker, only read, so they stay usable.
const offlineBanner = document.getElementById("offline");
const writeForms = [...document.forms].filter((form) => form.method === "post");

function showConnection() {
  const offline = !navigator.onLine;
  if (offlineBanner) offlineBanner.hidden = !offline;
  for (const form of writeForms) {
    // Only buttons disabled here are enabled again: a passkey form disables its own
    // while it runs.
    for (const button of form.querySelectorAll("button")) {
      if (offline && !button.disabled) {
        button.disabled = true;
        button.dataset.offline = "";
      } else if (!offline && button.dataset.offline !== undefined) {
        button.disabled = false;
        delete button.dataset.offline;
      }
    }
    const note = form.querySelector(".needs-connection");
    if (offline && !note) {
      const added = document.createElement("span");
      added.className = "needs-connection";
      added.textContent = "Needs a connection";
      form.append(added);
    } else if (!offline && note) {
      note.remove();
    }
  }
}
window.addEventListener("online", showConnection);
window.addEventListener("offline", showConnection);
showConnection();

// Sign-out clears every cache, so the member pages kept for offline reading don't stay
// on a shared device. Then the form posts as usual, which ends the session: it does even
// if clearing failed.
for (const form of document.querySelectorAll('form[action="/signout"]')) {
  const signOut = /** @type {HTMLFormElement} */ (form);
  signOut.addEventListener("submit", (event) => {
    if (!("caches" in window)) return;
    event.preventDefault();
    caches
      .keys()
      .then((names) => Promise.all(names.map((name) => caches.delete(name))))
      .catch(() => {})
      .finally(() => signOut.submit());
  });
}

// A page rendered without a session (sign-in, invite, setup) means the session that kept
// member pages here has ended: signed out, lapsed or revoked, since its next page lands on
// /signin. Its kept pages go, so the next player on the device can't read them offline.
// Every sign-in starts on such a page. "pages" is public/sw.js's cache of member pages.
if (!document.querySelector("[data-waiting]") && "caches" in window) {
  caches.delete("pages").catch(() => {});
}

// The app badge shows the count of games waiting for you, as the nav bar does. A page
// without the count (signed out) clears it.
if ("setAppBadge" in navigator) {
  const count = Number(document.querySelector("[data-waiting]")?.getAttribute("data-waiting"));
  const badge = count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge();
  badge.catch(() => {});
}
