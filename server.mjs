#!/usr/bin/env node
// Tuner local server: serves dist/ and a locked-down stream proxy so the
// browser can play IPTV streams that don't send CORS headers.
//
// Who may use it:
//  - binds 127.0.0.1 by default; when bound wider ("exposed"), only clients
//    from private networks (LAN, VPN, loopback) are served, and the proxy also
//    needs an access key: TUNER_KEY, or a random one printed at startup
//  - Host header must be localhost or an IP literal (blocks DNS rebinding)
//  - cross-site browser requests rejected (Sec-Fetch-Site)
//  - every /proxy URL is signed (HMAC with a random per-run secret) for exactly
//    one url/ua/ref/pub/raw combination; the page mints them via /api/sign with
//    the secret it reads same-origin from /api/config. The secret never appears
//    in a URL, so the player and the streams it plays can neither read it nor
//    alter a parameter (e.g. drop pub=1) without breaking the signature
//
// What it will fetch:
//  - http(s) GET only; no client cookies/credentials forwarded
//  - destinations are checked on the *resolved* IP of every hop, including
//    redirects: link-local (cloud metadata), multicast, reserved and
//    "this network" addresses are always refused; this machine itself (loopback
//    and its own LAN addresses) is refused too when the server is exposed
//  - provenance: a URL that came from the public internet (a public playlist's
//    channels, an HLS child URI or redirect served by a public host) may not
//    reach this machine or the private network, so remote content can't drive
//    requests at local services (the SSRF -> local-RCE chain)
//
// What it returns:
//  - bodies are sandboxed (CSP sandbox, nosniff, attachment) and only
//    media-ish content types pass; everything else is application/octet-stream
//  - no request logging (playlist URLs often contain credentials)

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import zlib from 'node:zlib';
import { pipeline, Readable } from 'node:stream';
import { randomBytes, randomInt, timingSafeEqual, createHmac } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { join, relative, isAbsolute, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 8917;
const DEFAULT_UA = process.env.TUNER_UA || 'VLC/3.0.21 LibVLC/3.0.21';
const PLAYLIST_CAP = 8 * 1024 * 1024;
// Every link in a playlist grows into a long signed URL, so a few KB of gzipped one-letter
// lines could otherwise expand to gigabytes and take the server down.
const MAX_LINKS = 100_000;
const MAX_LINK_BYTES = 32 * 1024 * 1024;
const HEADERS_TIMEOUT_MS = 15_000;
const BODY_IDLE_MS = 30_000;
const MAX_REDIRECTS = 5;

export const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'",
  "img-src 'self' https: http: data:", "media-src 'self' https: http: blob:",
  "connect-src 'self' https: http:", "worker-src blob:",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'",
  // DOM sinks (innerHTML, script URLs, javascript: navigations) refuse plain strings;
  // src/tt.ts only lets the video libraries start workers from same-origin blob: URLs.
  "require-trusted-types-for 'script'", "trusted-types default",
  "frame-ancestors 'none'",
].join('; ');

// Headers for the app's own files; the page also gets PAGE_HEADERS. The build
// writes both into dist/_headers too, so static hosts like Cloudflare send them.
export const STATIC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};
export const PAGE_HEADERS = {
  'content-security-policy': CSP,
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), browsing-topics=(), usb=(), serial=(), hid=(), payment=(), midi=(), display-capture=(), clipboard-read=()',
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

const PROXY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'content-disposition': 'attachment',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
};

// Only types a player needs survive; anything a browser could execute or
// render as a document (HTML, SVG, XML, JS, CSS...) becomes opaque bytes.
// Only the bare essence is forwarded: browsers take the *last* type in a
// comma-joined value, so "video/mp4, text/javascript" would run as script.
const SAFE_TYPE = /^(?:(?:video|audio)\/[a-z0-9.+-]+|image\/(?!svg)[a-z0-9.+-]+|text\/plain|application\/(?:octet-stream|vnd\.apple\.mpegurl|x-mpegurl|mp2t|mp4))$/;
export function safeType(t) {
  if (typeof t !== 'string' || t.includes(',')) return 'application/octet-stream';
  const essence = t.split(';')[0].trim().toLowerCase();
  return SAFE_TYPE.test(essence) ? essence : 'application/octet-stream';
}

/* ---------------- Signed proxy URLs ---------------- */

const SIGNED = ['url', 'ua', 'ref', 'pub', 'raw'];
const mac = (key, p) => createHmac('sha256', key).update(JSON.stringify(SIGNED.map((k) => p[k] ?? ''))).digest('base64url');

/** A /proxy URL that is good for exactly these parameters. */
export function proxyPath(key, p) {
  const q = new URLSearchParams();
  for (const k of SIGNED) if (p[k]) q.set(k, p[k]);
  q.set('sig', mac(key, p));
  return `/proxy?${q}`;
}

/* ---------------- Access key ---------------- */

const KEY_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o or 1/i/l: it gets typed on TVs
const KEY_MIN = 8;
const KEY_TRIES = 10; // wrong keys allowed per address per minute
const newKey = () => Array.from({ length: 8 }, () => KEY_CHARS[randomInt(KEY_CHARS.length)]).join('').replace(/^.{4}/, '$&-');
const normKey = (k) => String(k).toLowerCase().replace(/[\s-]/g, '');

/* ---------------- Network policy ---------------- */

function subnets(list, type, cidrs) {
  for (const c of cidrs) {
    const [addr, prefix] = c.split('/');
    list.addSubnet(addr, Number(prefix), type);
  }
  return list;
}
const blockList = (v4, v6) => subnets(subnets(new BlockList(), 'ipv4', v4), 'ipv6', v6);

// Never proxied to. 169.254.0.0/16 holds the AWS/GCP/Azure/OCI metadata services.
const BLOCKED = blockList(
  ['0.0.0.0/8', '169.254.0.0/16', '192.0.0.0/24', '224.0.0.0/4', '240.0.0.0/4', '100.100.100.200/32'],
  // 2002::/16 (6to4) and 2001::/32 (Teredo) are retired tunnels that carry an IPv4 address inside.
  ['::/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128', '2002::/16', '2001::/32'],
);
const LOOPBACK = blockList(['127.0.0.0/8'], ['::1/128']);
// Private-network destinations: fine for content the user trusts, refused for
// content that came from the public internet.
const PRIVATE_NETS = blockList(
  ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10'],
  ['fc00::/7', 'fec0::/10', '64:ff9b:1::/48'],
);
// This machine's own subnets count as private too, so its global IPv6
// addresses (and LAN neighbours on them, like a router at prefix::1) aren't
// mistaken for "public". Its own addresses count as loopback: they reach the same
// services, from the inside of any firewall. Refreshed every few seconds as networks change.
let ownNets = { at: 0, onLink: new BlockList(), self: new BlockList() };
function ownNetworks() {
  if (Date.now() - ownNets.at < 5000) return ownNets;
  const onLink = new BlockList(), self = new BlockList();
  for (const ifs of Object.values(networkInterfaces())) {
    for (const i of ifs ?? []) {
      if (i.internal || !i.cidr) continue;
      const [cidrAddr, prefix] = i.cidr.split('/');
      const addr = cidrAddr.replace(/%.*$/, '');
      const type = i.family === 'IPv6' || i.family === 6 ? 'ipv6' : 'ipv4';
      try { onLink.addSubnet(addr, Number(prefix), type); self.addAddress(addr, type); } catch { /* odd interface */ }
    }
  }
  return (ownNets = { at: Date.now(), onLink, self });
}
// Clients allowed when the server is exposed beyond loopback.
const PRIVATE = blockList(
  ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'],
  ['::1/128', 'fc00::/7', 'fe80::/10'],
);

/** Canonicalize, unwrapping IPv4 embedded in IPv6 (mapped, compatible, NAT64) so it can't dodge the v4 rules. */
function canon(addr) {
  const a = String(addr ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (isIP(a) === 4) return { a, t: 'ipv4' };
  if (isIP(a) !== 6) return null;
  const m = a.match(/^(?:::ffff:(?:0:)?|::|64:ff9b::)([0-9a-f.:]+)$/);
  if (m) {
    if (isIP(m[1]) === 4) return { a: m[1], t: 'ipv4' };
    const hx = m[1].match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hx) {
      const hi = parseInt(hx[1], 16), lo = parseInt(hx[2], 16);
      return { a: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, t: 'ipv4' };
    }
  }
  return { a, t: 'ipv6' };
}

/** 'public' | 'private' | 'loopback' | 'blocked' */
export function classify(addr) {
  const c = canon(addr);
  if (!c) return 'blocked';
  if (BLOCKED.check(c.a, c.t)) return 'blocked';
  const own = ownNetworks();
  if (LOOPBACK.check(c.a, c.t) || own.self.check(c.a, c.t)) return 'loopback';
  return PRIVATE_NETS.check(c.a, c.t) || own.onLink.check(c.a, c.t) ? 'private' : 'public';
}

/**
 * Why a destination is refused, or null if allowed.
 * exposed: server reachable from the LAN, so this machine itself is off limits.
 * pub: the URL came from public-internet content, so only public addresses.
 */
export function refusal(addr, { exposed = false, pub = false, kind = classify } = {}) {
  const k = kind(addr);
  if (k === 'blocked') return 'blocked';
  if (pub && k !== 'public') return 'local';
  if (k === 'loopback' && exposed) return 'blocked';
  return null;
}
export const destinationAllowed = (addr, policy) => refusal(addr, policy) === null;

export function clientAllowed(addr) {
  const c = canon(addr);
  return !!c && PRIVATE.check(c.a, c.t);
}

const blocked = (what, why) => Object.assign(new Error(`destination not allowed: ${what}`), { code: 'EBLOCKED', why });

/** DNS lookup that drops disallowed addresses, so the socket can only connect to a checked IP. */
function guardedLookup(policy) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'object' && options ? options : { family: options };
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const ok = addresses.filter((x) => destinationAllowed(x.address, policy));
      if (!ok.length) return callback(blocked(hostname, addresses.length ? refusal(addresses[0].address, policy) : 'blocked'));
      if (opts.all) callback(null, ok);
      else callback(null, ok[0].address, ok[0].family);
    });
  };
}

/**
 * Fetch with redirects, re-checking every hop. Provenance is sticky: once a hop
 * is served from a public address, whatever it points to (Location, and later
 * the playlist's child URIs) is treated as public content. res.pub reports it.
 */
function openUpstream(url, headers, { exposed, pub, signal, agents, kind }, hops = 0) {
  return new Promise((resolve, reject) => {
    const policy = { exposed, pub, kind };
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const why = isIP(host) ? refusal(host, policy) : null; // literals skip DNS
    if (why) return reject(blocked(host, why));
    const proto = url.protocol === 'https:' ? 'https' : 'http';
    const mod = proto === 'https' ? https : http;
    let timer, answered = false;
    // Separate keep-alive pools per policy: a pooled socket skips DNS, so one
    // opened for trusted content must never be reused for public content.
    const agent = agents[pub ? 'pub' : 'trusted'][proto];
    const req = mod.request(url, { method: 'GET', headers, signal, agent, lookup: guardedLookup(policy) }, (res) => {
      clearTimeout(timer);
      answered = true;
      const remote = res.socket?.remoteAddress;
      const nextPub = pub || !remote || kind(remote) === 'public';
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && res.statusCode !== 304 && loc) {
        // Finish a small body to keep the connection reusable; don't download an endless one.
        if (Number(res.headers['content-length']) <= 65536) res.resume(); else res.destroy();
        const next = httpUrl(loc, url);
        if (!next || hops >= MAX_REDIRECTS) return reject(Object.assign(new Error('bad redirect'), { code: 'EREDIRECT' }));
        return openUpstream(next, headers, { exposed, pub: nextPub, signal, agents, kind }, hops + 1).then(resolve, reject);
      }
      res.finalUrl = url.href;
      res.pub = nextPub;
      resolve(res);
    });
    timer = setTimeout(() => req.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })), HEADERS_TIMEOUT_MS);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    // Closed without a response or an 'error' event, e.g. after a 101 upgrade.
    req.on('close', () => { clearTimeout(timer); if (!answered) reject(new Error('connection closed')); });
    req.end();
  });
}

/** Undo content-encoding so playlists can be inspected and lengths stay truthful. */
function decode(res) {
  const enc = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') return { body: res, encoded: false };
  const d = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
    : enc === 'deflate' ? zlib.createInflate()
    : enc === 'br' ? zlib.createBrotliDecompress()
    : null;
  if (!d) return null;
  res.on('error', (e) => d.destroy(e));
  res.pipe(d);
  return { body: d, encoded: true };
}


/* ---------------- Helpers ---------------- */

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let host;
  try { host = new URL(`http://${hostHeader}`).hostname; } catch { return false; }
  host = host.replace(/^\[|\]$/g, '');
  return host === 'localhost' || isIP(host) !== 0;
}

function crossSite(req) {
  const s = req.headers['sec-fetch-site'];
  return s !== undefined && s !== 'same-origin' && s !== 'none';
}

function httpUrl(raw, base) {
  if (!raw || raw.length > 4096) return null;
  try {
    const u = new URL(raw, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch { return null; }
}

function send(res, status, body, type = 'text/plain; charset=utf-8', reason = undefined) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, reason, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
  });
  res.end(body);
}

// Tags that make a player build or fetch URLs on its own, outside this rewrite:
// content steering (pathway clones rewrite hosts/params), and interstitials
// (asset lists of further URLs). Tuner doesn't use them, so they're dropped.
const DROP_TAG = /^#EXT-X-(?:CONTENT-STEERING\b|DATERANGE:.*\bX-ASSET-(?:URI|LIST)=)/i;

/**
 * Rewrite every URI in an HLS playlist so segments/keys/variants also go through the proxy.
 * Throws if the result would be unreasonably large (see MAX_LINKS).
 */
export function rewritePlaylist(text, baseUrl, proxify) {
  let links = 0, bytes = 0;
  const link = (u) => {
    const p = ++links > MAX_LINKS ? null : proxify(u, baseUrl);
    if (links > MAX_LINKS || (bytes += p?.length ?? 0) > MAX_LINK_BYTES) throw new Error('playlist too large');
    return p;
  };
  return text.split(/\r?\n/).flatMap((line) => {
    const t = line.trim();
    if (!t) return [line];
    if (t.startsWith('#')) {
      if (DROP_TAG.test(t)) return [];
      return [line.replace(/URI="([^"]+)"/g, (m, u) => `URI="${link(u) ?? u}"`)];
    }
    return [link(t) ?? line];
  }).join('\n');
}

/* ---------------- App ---------------- */

// kind (address classifier) is injectable so tests can stand a loopback address in for "the internet",
// and idleMs so they don't have to wait for a real timeout.
// key: what a page must send to get the signing secret. Always set when exposed; empty means not needed.
export function createApp({
  distDir, exposed = false, token = randomBytes(24).toString('base64url'), kind = classify, idleMs = BODY_IDLE_MS,
  key = process.env.TUNER_KEY || (exposed ? newKey() : ''),
} = {}) {
  if (key && (normKey(key).length < KEY_MIN || /[^\x20-\x7e]/.test(key))) {
    throw new Error(`TUNER_KEY must be at least ${KEY_MIN} plain letters, digits or symbols (spaces and dashes don't count).`);
  }
  let tries = { at: 0, by: new Map() };
  /** 200 if the request may have the secret, 401 if it needs the right key, 429 after too many wrong ones. */
  function keyStatus(req) {
    if (!key) return 200;
    const given = req.headers['x-tuner-key'];
    if (!given) return 401;
    if (Date.now() - tries.at > 60_000) tries = { at: Date.now(), by: new Map() };
    const from = req.socket.remoteAddress;
    const wrong = tries.by.get(from) ?? 0;
    if (wrong >= KEY_TRIES) return 429;
    const digest = (k) => createHmac('sha256', token).update(normKey(k)).digest(); // equal lengths to compare
    if (timingSafeEqual(digest(given), digest(key))) return 200;
    tries.by.set(from, wrong + 1);
    return 401;
  }
  const tokenBuf = Buffer.from(token);
  const tokenOk = (t) => {
    const b = Buffer.from(String(t ?? ''));
    return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
  };
  const sigOk = (p, sig) => {
    const want = Buffer.from(mac(token, p));
    const got = Buffer.from(String(sig ?? ''));
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const pool = (mod) => new mod.Agent({ keepAlive: true });

  /** The page asks for a signed proxy URL; the secret travels in a header, never in a URL. */
  function mint(req, res, q) {
    if (!tokenOk(req.headers['x-tuner-token'])) return send(res, 403, 'bad token');
    const target = httpUrl(q.get('url'));
    if (!target) return send(res, 400, 'url must be http(s)');
    const ua = q.get('ua') ?? '';
    if (ua.length > 300 || /[^\x20-\x7e]/.test(ua)) return send(res, 400, 'bad user agent');
    const refRaw = q.get('ref');
    const ref = refRaw ? httpUrl(refRaw)?.href : '';
    if (ref === undefined) return send(res, 400, 'bad referer');
    const flag = (k) => (q.get(k) === '1' ? '1' : '');
    const path = proxyPath(token, { url: target.href, ua, ref, pub: flag('pub'), raw: flag('raw') });
    send(res, 200, JSON.stringify({ path }), 'application/json');
  }
  const agents = { trusted: { http: pool(http), https: pool(https) }, pub: { http: pool(http), https: pool(https) } };

  async function proxy(req, res, q) {
    if (req.method !== 'GET') return send(res, 405, 'method not allowed');
    const p = Object.fromEntries(SIGNED.map((k) => [k, q.get(k) ?? '']));
    if (!sigOk(p, q.get('sig'))) return send(res, 403, 'bad signature');
    const target = httpUrl(p.url);
    if (!target) return send(res, 400, 'url must be http(s)');
    const uaParam = p.ua;
    const ref = p.ref ? httpUrl(p.ref)?.href : undefined;
    const raw = p.raw === '1';
    const pub = p.pub === '1';

    const headers = { 'user-agent': uaParam || DEFAULT_UA, accept: '*/*', 'accept-encoding': 'gzip, deflate, br' };
    const range = req.headers.range;
    if (typeof range === 'string' && range.length < 200) {
      headers.range = range;
      headers['accept-encoding'] = 'identity'; // part of a compressed body can't be decompressed
    }
    if (ref) headers.referer = ref;

    const ac = new AbortController();
    res.on('close', () => ac.abort());
    let up;
    try {
      up = await openUpstream(target, headers, { exposed, pub, signal: ac.signal, agents, kind });
    } catch (e) {
      if (e?.code !== 'EBLOCKED') return send(res, 502, 'upstream unreachable');
      // The reason phrase lets the player tell a policy refusal from an upstream 403.
      return e.why === 'local'
        ? send(res, 403, 'local address refused for public content', undefined, 'Blocked by Tuner (local network)')
        : send(res, 403, 'destination not allowed', undefined, 'Blocked by Tuner');
    }
    const scope = { 'x-tuner-scope': up.pub ? 'public' : 'local' };

    const dec = decode(up);
    if (!dec) { up.destroy(); return send(res, 502, 'unsupported content-encoding'); }
    // One iterator for the whole body: peek at the first chunk, then either buffer or stream the rest.
    const it = dec.body[Symbol.asyncIterator]();
    // Drops an upstream that goes silent, so the player can reconnect. Only runs while the
    // player wants data: a paused one doesn't pull.
    const pull = () => {
      const idle = setTimeout(() => ac.abort(), idleMs);
      return it.next().finally(() => clearTimeout(idle));
    };
    let first = null;
    try {
      // Some servers flush a few bytes at a time, so wait for enough to recognise a playlist.
      while (first === null || first.length < 64) {
        const r = await pull();
        if (r.done) break;
        first = first ? Buffer.concat([first, r.value]) : r.value;
      }
    } catch { return send(res, 502, 'upstream error'); }
    const isPlaylist = !raw && first !== null && /^﻿?\s*#EXTM3U/.test(first.subarray(0, 64).toString('utf8'));

    if (isPlaylist) {
      const chunks = [first];
      let size = first.length;
      try {
        for (let r = await pull(); !r.done; r = await pull()) {
          size += r.value.length;
          if (size > PLAYLIST_CAP) { ac.abort(); return send(res, 502, 'playlist too large'); }
          chunks.push(r.value);
        }
      } catch { return send(res, 502, 'upstream error'); }
      // Children keep the parent's ua/ref and are public content if anything upstream was.
      const proxify = (u, base) => {
        const abs = httpUrl(u, base);
        return abs ? proxyPath(token, { url: abs.href, ua: p.ua, ref: p.ref, pub: up.pub ? '1' : '' }) : null;
      };
      let body;
      try { body = rewritePlaylist(Buffer.concat(chunks).toString('utf8'), up.finalUrl, proxify); } catch { return send(res, 502, 'playlist too large'); }
      if (res.destroyed) return;
      res.writeHead(up.statusCode, { ...PROXY_HEADERS, ...scope, 'content-type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }

    const out = { ...PROXY_HEADERS, ...scope, 'content-type': safeType(up.headers['content-type']) };
    if (!dec.encoded) {
      for (const h of ['content-length', 'content-range', 'accept-ranges']) if (up.headers[h]) out[h] = up.headers[h];
    }
    if (res.destroyed) return;
    res.writeHead(up.statusCode, out);
    if (first === null) return res.end();
    async function* rest() {
      try {
        yield first;
        for (let r = await pull(); !r.done; r = await pull()) yield r.value;
      } finally {
        await it.return?.();
      }
    }
    // pipeline handles backpressure and tears both sides down on client close or upstream error.
    pipeline(Readable.from(rest(), { objectMode: false }), res, () => ac.abort());
  }

  function serveStatic(req, res, pathname) {
    if (!distDir) return send(res, 404, 'not found');
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'bad path'); }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = join(distDir, rel);
    const within = relative(distDir, file);
    if (!within || within.startsWith('..') || isAbsolute(within)) return send(res, 403, 'forbidden');
    let st;
    try { st = statSync(file); } catch { return send(res, 404, 'not found'); }
    if (!st.isFile()) return send(res, 404, 'not found');
    const isHtml = extname(file) === '.html';
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...STATIC_HEADERS,
      ...(isHtml && PAGE_HEADERS),
    });
    if (req.method === 'HEAD') return res.end();
    pipeline(createReadStream(file), res, () => {});
  }

  /** Returns true if handled (so it can also run as Vite dev middleware). */
  function handle(req, res, opts) {
    try {
      return route(req, res, opts);
    } catch {
      send(res, 500, 'server error'); // never let one bad request take the server down
      return true;
    }
  }

  function route(req, res, { staticFiles = true } = {}) {
    let url;
    try { url = new URL(req.url || '/', 'http://x'); } catch { send(res, 400, 'bad request'); return true; }
    const isApi = url.pathname === '/proxy' || url.pathname.startsWith('/api/');
    if (!isApi && !staticFiles) return false;
    if (exposed && !clientAllowed(req.socket.remoteAddress)) { send(res, 403, 'only local-network clients are allowed'); return true; }
    if (!hostAllowed(req.headers.host)) { send(res, 403, 'host not allowed'); return true; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'method not allowed'); return true; }
    if (isApi && crossSite(req)) { send(res, 403, 'cross-site request blocked'); return true; }

    if (url.pathname === '/api/config') {
      const status = keyStatus(req);
      send(res, status, JSON.stringify(status === 200 ? { proxy: true, token } : { proxy: true, locked: true }), 'application/json');
    } else if (url.pathname === '/api/sign') {
      mint(req, res, url.searchParams);
    } else if (url.pathname === '/proxy') {
      proxy(req, res, url.searchParams).catch(() => send(res, 502, 'proxy error'));
    } else if (isApi) {
      send(res, 404, 'not found');
    } else {
      serveStatic(req, res, url.pathname);
    }
    return true;
  }

  return { handle, token, key };
}

export const isLoopbackHost = (host) => {
  const c = canon(host);
  return host === 'localhost' || (!!c && LOOPBACK.check(c.a, c.t));
};

// CLI. Compares real paths, so it also starts from a symlinked folder (like /tmp on macOS).
const realPath = (p) => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  const fail = (msg) => { console.error(msg); process.exit(1); };
  const str = { type: 'string' };
  let args = {};
  try { args = parseArgs({ options: { host: str, port: str } }).values; } catch (e) { fail(e.message); }
  const host = args.host ?? (process.env.HOST || '127.0.0.1');
  const port = Number(args.port ?? (process.env.PORT || DEFAULT_PORT));
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail('The port must be a number from 0 to 65535.');
  const exposed = !isLoopbackHost(host);
  const distDir = join(dirname(fileURLToPath(import.meta.url)), 'dist');
  let app;
  try { app = createApp({ distDir, exposed }); } catch (e) { fail(e.message); }
  const server = http.createServer((req, res) => app.handle(req, res));
  server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Is Tuner already running? Otherwise pick another with --port.` : e.message));
  server.listen(port, host, () => {
    console.log(`Tuner running at http://${host.includes(':') ? `[${host}]` : host}:${port}`);
    if (app.key) console.log(process.env.TUNER_KEY ? 'Access key: the one set in TUNER_KEY' : `Access key: ${app.key} (new at every start; set TUNER_KEY to choose your own)`);
    if (exposed) {
      console.warn('Exposed beyond localhost: devices on your private network can open the player, and use its proxy with the access key.');
      console.warn("Public-internet clients are refused, and the proxy won't reach services on this machine.");
    }
  });
}
