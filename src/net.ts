// Networking: detects the optional local proxy and fetches playlists.

import { safeHttpUrl, sniffHead, SNIFF_BYTES, textEncoding } from './m3u.ts';
import type { Source } from './store.ts';

const MAX_PLAYLIST_BYTES = 200 * 1024 * 1024;
let token: string | null = null;
let locked = false;

/** locked: the server wants its access key first. throttled: too many wrong keys, so wait a minute. */
export type ProxyState = 'none' | 'locked' | 'throttled' | 'ready';

/** The proxy only exists when the page is served by server.mjs or `npm run dev`. */
export async function detectProxy(key = ''): Promise<ProxyState> {
  const usable = key !== '' && !/[^\x20-\x7e]/.test(key); // anything else can't be sent in a header, or be right
  try {
    const r = await fetch('/api/config', { headers: usable ? { 'x-tuner-key': key } : {}, cache: 'no-store', credentials: 'omit' });
    if (!(r.headers.get('content-type') ?? '').includes('json')) return 'none';
    const j: unknown = await r.json();
    if (!j || typeof j !== 'object') return 'none';
    if (r.ok && 'token' in j && typeof j.token === 'string') {
      token = j.token;
      locked = false;
      return 'ready';
    }
    if ('locked' in j && j.locked === true) {
      locked = true;
      return r.status === 429 ? 'throttled' : 'locked';
    }
  } catch { /* static hosting: no proxy */ }
  return 'none';
}

export const proxyAvailable = () => token !== null;
/** There is a proxy, but this device hasn't given its access key. */
export const proxyLocked = () => locked;

/**
 * A signed proxy URL for exactly these parameters, minted by the server. The
 * secret goes in a header, so it never appears in a URL the player or a stream
 * could see or alter. pub: the URL came from internet content, so the proxy
 * won't let it reach this computer or the local network.
 */
export async function proxied(url: string, opts: { ua?: string; ref?: string; raw?: boolean; pub?: boolean } = {}): Promise<string> {
  if (!token) return url;
  const q = new URLSearchParams({ url });
  if (opts.ua) q.set('ua', opts.ua);
  if (opts.ref) q.set('ref', opts.ref);
  if (opts.raw) q.set('raw', '1');
  if (opts.pub) q.set('pub', '1');
  let r: Response;
  try {
    r = await fetch(`/api/sign?${q}`, { headers: { 'x-tuner-token': token }, cache: 'no-store', credentials: 'omit' });
  } catch {
    throw new Error("Tuner's proxy isn't responding. Is its server (npm run serve) still running?");
  }
  if (r.status === 403) throw new Error("Tuner's local proxy was restarted. Reload this page.");
  if (!r.ok) throw new Error("This address can't be opened through the proxy.");
  const { path } = (await r.json()) as { path: string };
  // Absolute: mpegts.js fetches from a blob: worker, where relative URLs don't resolve.
  return new URL(path, location.href).href;
}

/** True for URLs the proxy signed: the only addresses the player may load while proxying. */
export function isProxyUrl(raw: string): boolean {
  try {
    const u = new URL(raw, location.href);
    return u.origin === location.origin && u.pathname === '/proxy' && u.searchParams.has('sig');
  } catch { return false; }
}

const v4Local = ([a, b]: number[]) =>
  a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);

/**
 * Best-effort check, without DNS, for addresses on this computer or the local
 * network: private/loopback IPs (any spelling the URL parser normalises),
 * localhost, .local/.lan-style names and single-label intranet names. Used for
 * what the browser fetches directly; the proxy checks resolved IPs itself.
 */
export function looksLocal(raw: string): boolean {
  let host: string;
  try { host = new URL(raw).hostname.toLowerCase(); } catch { return true; }
  if (host.startsWith('[')) {
    const a = host.slice(1, -1);
    const m = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (m) { const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16); return v4Local([hi >> 8, hi & 255, lo >> 8, lo & 255]); }
    return a === '::1' || a === '::' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  }
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) return v4Local(v4.slice(1).map(Number));
  const name = host.replace(/\.$/, '');
  return !name.includes('.') || /(^|\.)(localhost|local|lan|home|internal|intranet|corp|private|home\.arpa)$/.test(name);
}

export function xtreamUrl(s: Extract<Source, { kind: 'xtream' }>): string {
  const base = normalizeServer(s.server);
  if (!base) throw new Error('Enter the server address, e.g. http://provider.example:8080');
  const u = new URL('get.php', base);
  u.searchParams.set('username', s.username);
  u.searchParams.set('password', s.password);
  u.searchParams.set('type', 'm3u_plus');
  u.searchParams.set('output', s.output);
  return u.href;
}

export function normalizeServer(raw: string): string | undefined {
  let s = raw.trim();
  if (!s) return undefined;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const u = safeHttpUrl(s);
  if (!u) return undefined;
  const url = new URL(u);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/(get|player_api)\.php$/i, '/');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

const pageIsHttps = () => globalThis.location?.protocol === 'https:';

/**
 * Browsers refuse plain-http requests from an https page (mixed content), and Firefox's
 * HTTPS-Only Mode quietly rewrites them to https. Only the proxy gets around it.
 */
export const httpBlocked = (useProxy: boolean) => pageIsHttps() && !(useProxy && token !== null);

/**
 * The https twin of a plain-http address, worth trying when the browser would block http. Only
 * for the default port: a custom port like :8080 speaks one protocol, and for IPTV that's http.
 */
export function httpsVersion(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' || u.port !== '') return null; // the URL parser drops a default :80
    u.protocol = 'https:';
    return u.href;
  } catch {
    return null;
  }
}

/** What to tell someone whose http playlist or stream the browser blocked. */
export const HTTP_HELP = 'To watch it, run Tuner with its proxy (npm run serve) and open http://127.0.0.1:8917.';

const concat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/**
 * local: the playlist was served from this computer or the local network. The proxy reports it from
 * the IP it connected to; without the proxy, the address and where it redirected must both look local.
 * media: the address is a video/audio file or stream rather than a channel list. Only its first
 * few KB are downloaded, and text is empty.
 */
export async function fetchText(url: string, useProxy: boolean, onProgress?: (bytes: number) => void): Promise<{ text: string; local: boolean; media: boolean }> {
  const viaProxy = useProxy && token !== null;
  const blocked = !viaProxy && pageIsHttps() && url.startsWith('http:');
  const upgraded = blocked ? httpsVersion(url) : null; // the browser would refuse http, so try https
  const target = viaProxy ? await proxied(url, { raw: true }) : upgraded ?? url;
  let res: Response;
  try {
    res = await fetch(target, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
  } catch {
    if (viaProxy) throw new Error("Couldn't reach the playlist server.");
    if (blocked) {
      throw new Error(`This playlist is plain http, which browsers block on an https page${upgraded ? ", and its server doesn't offer https" : ''}. ${HTTP_HELP}`);
    }
    throw new Error(token
      ? 'The server blocks browser requests. Turn on the local proxy in settings.'
      : locked ? 'The server blocks browser requests. Enter the access key in settings to use the proxy.'
      : 'The server blocks browser requests (CORS). Run Tuner with its proxy (npm run serve) to get around it.');
  }
  if (!res.ok) {
    throw new Error(res.status === 401 || res.status === 403
      ? `Access denied (HTTP ${res.status}). Check the URL or your login.`
      : `The server answered HTTP ${res.status}.`);
  }
  const local = viaProxy ? res.headers.get('x-tuner-scope') === 'local' : looksLocal(url) && looksLocal(res.url || url);
  if (!res.body) return { text: '', local, media: false };

  const reader = res.body.getReader();
  const stop = () => reader.cancel().catch(() => {});
  let head = new Uint8Array(0);
  let decoder: TextDecoder | null = null; // created once the first bytes say this is text
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      bytes += value.byteLength;
      if (bytes > MAX_PLAYLIST_BYTES) {
        await stop();
        throw new Error('That playlist is larger than 200 MB.');
      }
      onProgress?.(bytes);
    }
    if (!decoder) {
      if (value) head = concat(head, value);
      if (head.length < SNIFF_BYTES && !done) continue;
      const kind = sniffHead(head);
      if (kind) {
        await stop(); // don't download a whole video, or keep reading a live stream forever
        if (kind === 'media') return { text: '', local, media: true };
        throw new Error("That address isn't a channel list: it's a binary file, not text.");
      }
      decoder = new TextDecoder(textEncoding(head));
      text = decoder.decode(head, { stream: true });
    } else if (value) {
      text += decoder.decode(value, { stream: true });
    }
    if (done) break;
  }
  return { text: text + (decoder?.decode() ?? ''), local, media: false };
}
