// Vite's `?raw` suffix imports a file's text. Tests run inside workerd, which has no
// filesystem, so repo files they inspect (docker/config.capnp, wrangler.jsonc) come in
// this way at transform time.
declare module "*?raw" {
  const content: string;
  export default content;
}
