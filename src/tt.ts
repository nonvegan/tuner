// Trusted Types. The CSP (require-trusted-types-for 'script') makes DOM sinks
// such as innerHTML, script URLs and javascript: navigations refuse plain
// strings, so an injection bug fails loudly instead of running code. Tuner
// never uses those sinks; the one legitimate case is hls.js and mpegts.js
// starting their workers from same-origin blob: URLs, allowed here.
// Imported first by main.ts so it exists before either library loads.

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL?: (input: string) => string }): unknown;
}

const tt = (globalThis as unknown as { trustedTypes?: TrustedTypesLike }).trustedTypes;

tt?.createPolicy('default', {
  createScriptURL(input) {
    if (input.startsWith(`blob:${location.origin}/`)) return input;
    throw new TypeError('Tuner blocked a script URL');
  },
});
