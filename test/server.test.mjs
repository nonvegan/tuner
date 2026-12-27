import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, rewritePlaylist, classify, clientAllowed, destinationAllowed, refusal, safeType, proxyPath } from '../server.mjs';

delete process.env.TUNER_KEY; // your own setting must not change what's tested
let upstream, server, app, U, P;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const ownAddress = Object.values(networkInterfaces()).flat().find((i) => !i.internal && (i.family === 'IPv4' || i.family === 4))?.address;
const LIST = '#EXTM3U\n' + Array.from({ length: 500 }, (_, i) => `#EXTINF:-1,Ch ${i}\nhttp://x.test/${i}.ts`).join('\n');

before(async () => {
  upstream = http.createServer((req, res) => {
    const gz = (type, body) => {
      const z = zlib.gzipSync(body);
      res.writeHead(200, { 'content-type': type, 'content-encoding': 'gzip', 'content-length': z.length });
      res.end(z);
    };
    const routes = {
      '/master.m3u8': ['application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n'],
      '/low/index.m3u8': ['text/plain', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin"\n#EXTINF:4,\nseg0.ts\nhttps://cdn.test/abs.ts\n'],
      '/list.m3u': ['audio/x-mpegurl', '#EXTM3U\n#EXTINF:-1,One\nhttp://x.test/1.ts\n'],
      '/page': ['text/html', '<script>alert(1)</script>'],
      '/es': ['text/ecmascript', 'alert(document.domain)'],
      '/css': ['text/css', 'body{}'],
      '/svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
      '/seg.ts': ['video/mp2t', Buffer.alloc(188 * 10, 0x47)],
      '/comma': ['video/mp4, text/javascript', 'window.pwned = 1'],
      '/param': ['Video/MP2T; charset=utf-8', Buffer.alloc(188, 0x47)],
    };
    if (req.url === '/redirect') { res.writeHead(302, { location: '/low/index.m3u8' }); return res.end(); }
    if (req.url === '/to-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
    if (req.url === '/to-mapped') { res.writeHead(301, { location: 'http://[::ffff:a9fe:a9fe]/' }); return res.end(); }
    if (req.url === '/spoof') { res.writeHead(403, 'Blocked by Tuner (local network)'); return res.end(); }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); return res.end(); }
    if (req.url === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(req.headers)); }
    if (req.url === '/gz-list') return gz('audio/x-mpegurl', LIST);
    if (req.url === '/gz-hls') return gz('application/vnd.apple.mpegurl', '#EXTM3U\n#EXTINF:4,\nseg0.ts\n');
    const r = routes[req.url];
    if (!r) { res.writeHead(404); return res.end(); }
    if (req.url === '/seg.ts' && req.headers.range) {
      res.writeHead(206, { 'content-type': r[0], 'content-range': 'bytes 0-187/1880', 'content-length': 188 });
      return res.end(r[1].subarray(0, 188));
    }
    res.writeHead(200, { 'content-type': r[0] });
    res.end(r[1]);
  });
  U = await listen(upstream);

  const dist = mkdtempSync(join(tmpdir(), 'tuner-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(join(dist, 'assets', 'a.js'), 'export {}');
  app = createApp({ distDir: dist });
  server = http.createServer((req, res) => app.handle(req, res));
  P = await listen(server);
});

after(() => { upstream.close(); server.close(); });

const up = (p) => `http://127.0.0.1:${U}${p}`;
// A signed proxy URL, as /api/sign would mint it; `extra` is '&ua=..&pub=1'-style extra signed params.
const pxFor = (port, token, host = '127.0.0.1') => (target, extra = '') =>
  `http://${host}:${port}${proxyPath(token, { ...Object.fromEntries(new URLSearchParams(extra)), url: target })}`;
const px = (target, extra) => pxFor(P, app.token)(target, extra);
const raw = (path, headers = {}, method = 'GET', port = P) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, headers, method }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

/* ---------- access control ---------- */

test('config hands out the token same-origin only', async () => {
  const ok = await fetch(`http://127.0.0.1:${P}/api/config`);
  assert.equal((await ok.json()).token, app.token);
  assert.equal(ok.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal((await raw('/api/config', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await raw('/api/config', { 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await raw('/api/config', { 'sec-fetch-site': 'same-origin' })).status, 200);
});

test('rejects DNS-rebinding Host headers, allows localhost and IP literals', async () => {
  assert.equal((await raw('/api/config', { host: `evil.example:${P}` })).status, 403);
  assert.equal((await raw('/api/config', { host: `127.0.0.1.nip.io:${P}` })).status, 403);
  assert.equal((await raw('/api/config', { host: `localhost:${P}` })).status, 200);
  assert.equal((await raw('/api/config', { host: `[::1]:${P}` })).status, 200);
});

test('an exposed server gives the secret only to devices with the access key', async () => {
  assert.equal(app.key, '', 'not needed when only this machine can connect');
  const exposed = createApp({ exposed: true });
  assert.match(exposed.key, /^[a-z2-9]{4}-[a-z2-9]{4}$/);
  assert.notEqual(exposed.key, createApp({ exposed: true }).key);
  const s = http.createServer((req, res) => exposed.handle(req, res, { staticFiles: false }));
  const port = await listen(s);
  const ask = (key) => raw('/api/config', key === undefined ? {} : { 'x-tuner-key': key }, 'GET', port);
  try {
    const none = await ask();
    assert.equal(none.status, 401);
    assert.deepEqual(JSON.parse(none.body), { proxy: true, locked: true });
    assert.ok(!(await ask('wrong-key')).body.includes(exposed.token));
    assert.equal(JSON.parse((await ask(exposed.key)).body).token, exposed.token);
    assert.equal((await ask(` ${exposed.key.toUpperCase().replace('-', ' ')}`)).status, 200, 'case, spaces and dashes are forgiven');
    for (let i = 0; i < 9; i++) assert.equal((await ask(`guess-${i}`)).status, 401);
    const limited = await ask(exposed.key);
    assert.equal(limited.status, 429, 'after 10 wrong keys even the right one has to wait');
    assert.ok(!limited.body.includes(exposed.token));
  } finally { s.close(); }
});

test('TUNER_KEY is used when set, and too-weak keys are refused', () => {
  assert.equal(createApp({ exposed: true, key: 'my own key 1' }).key, 'my own key 1');
  for (const key of ['short', 'a - b - c - d', 'contraseña-larga']) assert.throws(() => createApp({ key }), /at least 8/, key);
});

test('proxy URLs are signed for exactly their parameters', async () => {
  assert.equal((await fetch(`http://127.0.0.1:${P}/proxy?url=${encodeURIComponent(up('/seg.ts'))}`)).status, 403, 'unsigned');
  assert.equal((await fetch(px(up('/seg.ts')).replace(/sig=[^&]+/, 'sig=nope'))).status, 403, 'forged');
  const signed = px(up('/seg.ts'), '&pub=1');
  assert.equal((await fetch(signed.replace('&pub=1', ''))).status, 403, 'dropping pub=1 breaks it');
  assert.equal((await fetch(signed.replace('pub=1', 'pub=0'))).status, 403, 'changing pub breaks it');
  assert.equal((await fetch(px(up('/seg.ts')).replace(encodeURIComponent('/seg.ts'), encodeURIComponent('/echo')))).status, 403, 'changing url breaks it');
  assert.equal((await fetch(px(up('/seg.ts')) + '&_HLS_msn=4')).status, 200, 'extra unsigned params are ignored');
  assert.equal((await fetch(`http://127.0.0.1:${P}/proxy?t=${app.token}&url=${encodeURIComponent(up('/seg.ts'))}`)).status, 403, 'the raw secret is no longer a credential in URLs');
});

test('the page mints signed URLs with the secret in a header, never in a URL', async () => {
  const q = `/api/sign?url=${encodeURIComponent(up('/seg.ts'))}&pub=1`;
  assert.equal((await raw(q)).status, 403, 'no token');
  assert.equal((await raw(q, { 'x-tuner-token': 'nope' })).status, 403, 'wrong token');
  assert.equal((await raw(q, { 'x-tuner-token': app.token, 'sec-fetch-site': 'cross-site' })).status, 403, 'cross-site');
  const ok = await raw(q, { 'x-tuner-token': app.token });
  assert.equal(ok.status, 200);
  const { path } = JSON.parse(ok.body);
  assert.match(path, /^\/proxy\?url=.*&pub=1&sig=/);
  assert.ok(!path.includes(app.token));
  assert.equal((await fetch(`http://127.0.0.1:${P}${path}`)).status, 403, 'pub=1 still refuses loopback');
  const trusted = JSON.parse((await raw(`/api/sign?url=${encodeURIComponent(up('/seg.ts'))}`, { 'x-tuner-token': app.token })).body).path;
  assert.equal((await fetch(`http://127.0.0.1:${P}${trusted}`)).status, 200);
  for (const bad of ['url=javascript%3Aalert(1)', `url=${encodeURIComponent(up('/x'))}&ua=a%0d%0aX-Evil%3A1`, `url=${encodeURIComponent(up('/x'))}&ref=file%3A%2F%2F%2Fetc`]) {
    assert.equal((await raw(`/api/sign?${bad}`, { 'x-tuner-token': app.token })).status, 400, bad);
  }
});

test('rewritten playlists never contain the secret', async () => {
  const body = await (await fetch(px(up('/master.m3u8')))).text();
  assert.ok(body.includes('sig='));
  assert.ok(!body.includes(app.token));
});

test('proxy only fetches http(s), and only with GET', async () => {
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x.test/', 'not a url']) {
    assert.equal((await fetch(px(bad))).status, 400, bad);
  }
  assert.equal((await fetch(px(up('/seg.ts')), { method: 'POST', body: 'x' })).status, 405);
  assert.equal((await raw(new URL(px(up('/seg.ts'))).pathname + new URL(px(up('/seg.ts'))).search, {}, 'HEAD')).status, 405);
});

/* ---------- destination policy (SSRF) ---------- */

test('address classification unwraps IPv4-in-IPv6', () => {
  const cases = {
    '8.8.8.8': 'public', '2001:4860::8888': 'public', '::ffff:8.8.8.8': 'public',
    '192.168.1.20': 'private', '10.0.0.5': 'private', '172.20.1.1': 'private', '100.101.1.1': 'private', 'fd12::1': 'private',
    '::ffff:192.168.0.1': 'private', '64:ff9b::c0a8:101': 'private',
    '127.0.0.1': 'loopback', '127.9.9.9': 'loopback', '::1': 'loopback', '::ffff:127.0.0.1': 'loopback', '::ffff:7f00:1': 'loopback',
    '169.254.169.254': 'blocked', '::ffff:169.254.169.254': 'blocked', '::ffff:a9fe:a9fe': 'blocked', '64:ff9b::a9fe:a9fe': 'blocked',
    '0.0.0.0': 'blocked', '::': 'blocked', 'fe80::1': 'blocked', 'fd00:ec2::254': 'blocked', '224.0.0.1': 'blocked',
    '255.255.255.255': 'blocked', '100.100.100.200': 'blocked', '[::ffff:169.254.169.254]': 'blocked', 'not-an-ip': 'blocked',
  };
  for (const [addr, want] of Object.entries(cases)) assert.equal(classify(addr), want, addr);
  assert.equal(destinationAllowed('127.0.0.1'), true);
  assert.equal(destinationAllowed('127.0.0.1', { exposed: true }), false);
  assert.equal(destinationAllowed('192.168.1.20', { exposed: true }), true);
});

test('public-internet content may only reach public addresses', () => {
  for (const a of ['127.0.0.1', '::1', '192.168.1.1', '10.0.0.1', 'fd00::1', '::ffff:10.0.0.1', '100.64.0.1']) {
    assert.equal(refusal(a, { pub: true }), 'local', a);
  }
  assert.equal(refusal('8.8.8.8', { pub: true }), null);
  assert.equal(refusal('169.254.169.254', { pub: true }), 'blocked');
  assert.equal(refusal('192.168.1.1'), null, 'trusted content may reach the LAN');
});

test('pub=1 refuses this machine and the LAN, with a recognisable reason', async () => {
  for (const t of [up('/seg.ts'), `http://localhost:${U}/seg.ts`, 'http://192.168.1.1/', 'http://[::ffff:10.0.0.1]/']) {
    const r = await fetch(px(t, '&pub=1'));
    assert.equal(r.status, 403, t);
    assert.equal(r.statusText, 'Blocked by Tuner (local network)', t);
  }
});

test('a pooled keep-alive socket from trusted content is never reused for public content', async () => {
  const t = `http://localhost:${U}/seg.ts`;
  assert.equal((await fetch(px(t))).status, 200);
  assert.equal((await fetch(px(t, '&pub=1'))).status, 403);
});

test('playlists served from this machine or the LAN keep their children trusted', async () => {
  const local = await fetch(px(up('/low/index.m3u8')));
  assert.equal(local.headers.get('x-tuner-scope'), 'local');
  assert.ok(!(await local.text()).includes('pub=1'));
});

test('a playlist from the internet cannot aim the proxy at local services', async () => {
  // 127.0.0.3 plays "the internet"; the usual upstream on 127.0.0.1 is the local service under attack.
  const local = up('/seg.ts');
  const internet = http.createServer((req, res) => {
    if (req.url === '/to-local.m3u8') { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(`#EXTM3U\n#EXTINF:2,\n${local}\n`); }
    if (req.url === '/to-loopback') { res.writeHead(302, { location: local.replace('127.0.0.1', 'localhost') }); return res.end(); }
    res.writeHead(200, { 'content-type': 'video/mp2t' }); res.end(Buffer.alloc(188, 0x47));
  });
  const iport = await new Promise((r) => internet.listen(0, '127.0.0.3', () => r(internet.address().port)));
  const net = createApp({ kind: (a) => (a === '127.0.0.3' ? 'public' : classify(a)) });
  const s = http.createServer((req, res) => net.handle(req, res, { staticFiles: false }));
  const port = await listen(s);
  const pn = pxFor(port, net.token);
  const ext = (p) => `http://127.0.0.3:${iport}${p}`;
  try {
    // The user trusts the URL they play, but what that public host serves is not trusted.
    const r = await fetch(pn(ext('/to-local.m3u8')));
    assert.equal(r.headers.get('x-tuner-scope'), 'public');
    const child = (await r.text()).split('\n').find((l) => l.startsWith('/proxy'));
    assert.match(child, /&pub=1&sig=/, 'children inherit public provenance, under the signature');
    const seg = await fetch(`http://127.0.0.1:${port}${child}`);
    assert.equal(seg.status, 403, 'segment URI pointing at localhost is refused');
    assert.equal(seg.statusText, 'Blocked by Tuner (local network)');
    assert.equal((await fetch(`http://127.0.0.1:${port}${child.replace('&pub=1', '')}`)).status, 403, "and pub=1 can't be stripped");
    assert.equal((await fetch(pn(ext('/to-loopback')))).status, 403, 'so is a redirect into localhost');
    assert.equal((await fetch(pn(ext('/live.ts'), '&pub=1'))).status, 200, 'public content itself still plays');
  } finally { s.close(); internet.close(); }
});

test('exposed mode only serves private-network clients', () => {
  for (const a of ['127.0.0.1', '::1', '192.168.1.9', '10.1.2.3', '172.20.0.4', '100.101.102.103', '::ffff:192.168.0.2', 'fd12::1', 'fe80::1']) assert.ok(clientAllowed(a), a);
  for (const a of ['8.8.8.8', '1.1.1.1', '2001:4860::8888', '::ffff:8.8.8.8', '172.32.0.1', undefined]) assert.ok(!clientAllowed(a), String(a));
});

test('never connects to cloud-metadata / link-local / unspecified addresses', async () => {
  for (const t of ['http://169.254.169.254/latest/meta-data/', 'http://[::ffff:a9fe:a9fe]/', 'http://[fd00:ec2::254]/', `http://0.0.0.0:${U}/seg.ts`, 'http://[::]/']) {
    const r = await fetch(px(t));
    assert.equal(r.status, 403, t);
  }
});

test('redirects are re-checked on every hop', async () => {
  assert.equal((await fetch(px(up('/to-metadata')))).status, 403);
  assert.equal((await fetch(px(up('/to-mapped')))).status, 403);
  assert.equal((await fetch(px(up('/loop')))).status, 502);
});

test("exposed mode refuses this machine's loopback, including via DNS names", async () => {
  const exposed = createApp({ exposed: true });
  const s = http.createServer((req, res) => exposed.handle(req, res, { staticFiles: false }));
  const port = await listen(s);
  const pe = pxFor(port, exposed.token);
  try {
    for (const t of [up('/seg.ts'), `http://localhost:${U}/seg.ts`, `http://[::ffff:127.0.0.1]:${U}/seg.ts`, `http://127.1:${U}/seg.ts`]) {
      assert.equal((await fetch(pe(t))).status, 403, t);
    }
  } finally { s.close(); }
});

test("exposed mode refuses this machine's own network addresses too", { skip: !ownAddress && 'no network' }, async () => {
  assert.equal(classify(ownAddress), 'loopback');
  assert.equal(destinationAllowed(ownAddress), true, 'fine when only this machine can use the proxy');
  assert.equal(refusal(ownAddress, { pub: true }), 'local');
  const exposed = createApp({ exposed: true });
  const s = http.createServer((req, res) => exposed.handle(req, res, { staticFiles: false }));
  const service = http.createServer((req, res) => res.end('private'));
  const port = await listen(s);
  const own = await new Promise((r) => service.listen(0, ownAddress, () => r(service.address().port)));
  try {
    assert.equal((await fetch(pxFor(port, exposed.token)(`http://${ownAddress}:${own}/`))).status, 403);
  } finally { s.close(); service.close(); }
});

test('IPv6 tunnel addresses that carry an IPv4 address are refused', () => {
  for (const a of ['2002:7f00:1::', '2002:c0a8:101::1', '2001:0:1::']) assert.equal(classify(a), 'blocked', a);
  assert.equal(classify('2001:4860::8888'), 'public');
});

/* ---------- content handling ---------- */

test('rewrites HLS playlists so every URI goes through the proxy', async () => {
  const body = await (await fetch(px(up('/master.m3u8')))).text();
  assert.ok(body.includes(`url=${encodeURIComponent(up('/low/index.m3u8'))}`));
  const variant = await (await fetch(px(up('/low/index.m3u8')))).text();
  assert.ok(variant.includes('URI="/proxy?url='), 'key URI rewritten');
  assert.ok(variant.includes(encodeURIComponent(up('/key.bin'))), 'key resolved relative to playlist');
  assert.ok(variant.includes(encodeURIComponent(up('/low/seg0.ts'))));
  assert.ok(variant.includes(encodeURIComponent('https://cdn.test/abs.ts')));
});

test('resolves relative URIs against the final URL after redirects', async () => {
  const body = await (await fetch(px(up('/redirect')))).text();
  assert.ok(body.includes(encodeURIComponent(up('/low/seg0.ts'))));
});

test('raw=1 passes channel lists through untouched', async () => {
  const body = await (await fetch(px(up('/list.m3u'), '&raw=1'))).text();
  assert.equal(body, '#EXTM3U\n#EXTINF:-1,One\nhttp://x.test/1.ts\n');
});

test('gzip-encoded upstreams arrive complete (no stale content-length)', async () => {
  const r = await fetch(px(up('/gz-list'), '&raw=1'));
  assert.equal(r.headers.get('content-encoding'), null);
  assert.equal(await r.text(), LIST);
  const hls = await (await fetch(px(up('/gz-hls')))).text();
  assert.ok(hls.includes(encodeURIComponent(up('/seg0.ts'))), 'gzipped HLS is still rewritten');
});

test('only media-ish content types pass; everything is sandboxed', async () => {
  for (const p of ['/page', '/es', '/css', '/svg', '/echo']) {
    const r = await fetch(px(up(p)));
    assert.equal(r.headers.get('content-type'), 'application/octet-stream', p);
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    assert.equal(r.headers.get('content-disposition'), 'attachment');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await fetch(px(up('/seg.ts')))).headers.get('content-type'), 'video/mp2t');
});

test('comma-joined content types cannot smuggle a script type', async () => {
  assert.equal((await fetch(px(up('/comma')))).headers.get('content-type'), 'application/octet-stream');
  assert.equal((await fetch(px(up('/param')))).headers.get('content-type'), 'video/mp2t', 'only the bare essence is forwarded');
  for (const t of ['video/mp4,text/javascript', 'video/mp4;x=",text/javascript"', 'image/svg+xml', 'IMAGE/SVG+XML', 'text/plain;,text/html', 'video/', 'audio/x\u0000', 42]) {
    assert.equal(safeType(t), 'application/octet-stream', String(t));
  }
  assert.equal(safeType(' audio/AAC '), 'audio/aac');
});

test('forwards Range, sets UA/referer, and never forwards cookies', async () => {
  const seg = await fetch(px(up('/seg.ts')), { headers: { range: 'bytes=0-187' } });
  assert.equal(seg.status, 206);
  assert.equal(seg.headers.get('content-range'), 'bytes 0-187/1880');
  assert.equal((await seg.arrayBuffer()).byteLength, 188);
  const echoed = JSON.parse(await (await fetch(px(up('/echo'), `&ua=TestUA&ref=${encodeURIComponent('https://ref.test/')}`), { headers: { cookie: 'secret=1', authorization: 'Bearer x' } })).text());
  assert.equal(echoed['user-agent'], 'TestUA');
  assert.equal(echoed.referer, 'https://ref.test/');
  assert.equal(echoed.cookie, undefined);
  assert.equal(echoed.authorization, undefined);
});

test('passes upstream status codes through', async () => {
  assert.equal((await fetch(px(up('/missing')))).status, 404);
  const spoof = await fetch(px(up('/spoof')));
  assert.equal(spoof.status, 403);
  assert.equal(spoof.statusText, 'Forbidden', "an upstream can't fake Tuner's own refusal");
});

test('client disconnect mid-stream tears down the upstream', async () => {
  let closed;
  const done = new Promise((r) => (closed = r));
  const endless = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    const t = setInterval(() => res.write(Buffer.alloc(64 * 1024, 0x47)), 5);
    res.on('close', () => { clearInterval(t); closed(); });
  });
  const port = await listen(endless);
  const ac = new AbortController();
  const r = await fetch(px(`http://127.0.0.1:${port}/live.ts`), { signal: ac.signal });
  const reader = r.body.getReader();
  await reader.read();
  ac.abort();
  await Promise.race([done, new Promise((_, j) => setTimeout(() => j(new Error('upstream left open')), 3000))]);
  endless.close();
});

/* ---------- robustness ---------- */

/** Runs fn against a one-off upstream and a proxy in front of it. */
async function withUpstream(handler, fn, opts = {}) {
  const u = http.createServer(handler);
  const a = createApp(opts);
  const s = http.createServer((req, res) => a.handle(req, res, { staticFiles: false }));
  const [uport, port] = [await listen(u), await listen(s)];
  try {
    return await fn((path) => pxFor(port, a.token)(`http://127.0.0.1:${uport}${path}`));
  } finally { for (const x of [u, s]) { x.close(); x.closeAllConnections(); } }
}

test('a tiny playlist cannot expand into gigabytes of signed links', async () => {
  const bomb = zlib.gzipSync('#EXTM3U\n' + 'a\n'.repeat(4_000_000)); // under 8 KB on the wire
  await withUpstream((req, res) => { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(bomb); }, async (p) => {
    const r = await fetch(p(`/${'x'.repeat(3000)}/a.m3u8`));
    assert.equal(r.status, 502);
    assert.equal(await r.text(), 'playlist too large');
  });
  const long = (u) => `/proxy?url=${'x'.repeat(8000)}${u}`;
  assert.throws(() => rewritePlaylist('URI="a",'.repeat(10_000).replace(/^/, '#EXT-X-KEY:'), 'http://a.test/', long), /too large/, 'many links on one line');
  assert.throws(() => rewritePlaylist('x:\n'.repeat(100_001), 'http://a.test/', () => null), /too large/, 'links that are left alone still count');
  const day = rewritePlaylist('#EXTINF:2,\nseg.ts\n'.repeat(43_200), 'http://a.test/', (u) => `/proxy?url=${'x'.repeat(300)}${u}`);
  assert.equal(day.match(/proxy/g).length, 43_200, 'a full day of 2-second segments is fine');
});

test('a playlist that arrives a few bytes at a time is still recognised', async () => {
  await withUpstream((req, res) => { res.write('#EX'); setTimeout(() => res.end('TM3U\n#EXTINF:4,\nseg0.ts\n'), 30); }, async (p) => {
    assert.match(await (await fetch(p('/a.m3u8'))).text(), /^\/proxy\?url=.*seg0\.ts/m);
  });
  await withUpstream((req, res) => res.end('tiny'), async (p) => assert.equal(await (await fetch(p('/k.bin'))).text(), 'tiny'));
});

test('an upstream that goes silent is dropped, before or during the body', async () => {
  await withUpstream((req, res) => { res.writeHead(200); if (req.url === '/mid') res.write(Buffer.alloc(1880, 0x47)); else res.flushHeaders(); }, async (p) => {
    assert.equal((await fetch(p('/start'))).status, 502);
    const r = await fetch(p('/mid'));
    assert.equal(r.status, 200);
    await assert.rejects(r.arrayBuffer());
  }, { idleMs: 150 });
});

test('a viewer who pauses for longer than the silence limit keeps the stream', async () => {
  const size = 24 * 1024 * 1024; // more than the sockets and streams in between can buffer
  await withUpstream((req, res) => res.end(Buffer.alloc(size, 0x47)), (p) => new Promise((resolve, reject) => {
    http.get(p('/live.ts'), (res) => {
      let n = 0;
      res.once('data', (c) => { n += c.length; res.pause(); setTimeout(() => { res.on('data', (d) => (n += d.length)); res.resume(); }, 500); });
      res.on('end', () => (n === size ? resolve() : reject(new Error(`got ${n} bytes`))));
      res.on('error', reject);
    }).on('error', reject);
  }), { idleMs: 150 });
});

test("a redirect's endless body is not downloaded", async () => {
  let closed;
  const dropped = new Promise((r) => (closed = r));
  await withUpstream((req, res) => {
    if (req.url === '/next') { res.writeHead(200, { 'content-type': 'video/mp2t' }); res.write(Buffer.alloc(188, 0x47)); return; }
    res.writeHead(302, { location: '/next' });
    const t = setInterval(() => res.write(Buffer.alloc(65536)), 5);
    res.on('close', () => { clearInterval(t); closed('dropped'); });
  }, async (p) => {
    const r = await fetch(p('/start'));
    assert.equal(await Promise.race([dropped, new Promise((done) => setTimeout(done, 1500, 'still downloading'))]), 'dropped');
    assert.equal(r.status, 200); // used after the wait: an unreferenced response is garbage-collected, which cancels it
    await r.body.cancel();
  });
});

test('a protocol upgrade from upstream is an error, not a hang', async () => {
  const s = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => c.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')); });
  const port = await listen(s);
  try {
    assert.equal((await fetch(px(`http://127.0.0.1:${port}/`), { signal: AbortSignal.timeout(3000) })).status, 502);
  } finally { s.close(); }
});

test('ranges are requested uncompressed, since part of a gzip body is useless', async () => {
  const enc = async (headers) => JSON.parse(await (await fetch(px(up('/echo')), { headers })).text())['accept-encoding'];
  assert.equal(await enc({ range: 'bytes=0-' }), 'identity');
  assert.match(await enc({}), /gzip/);
});

/** Starts server.mjs as a user would and returns the first line it prints, or its error. */
const start = (file, args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, HOST: '', PORT: '', ...env } });
  let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; if (s === p.stdout) p.kill(); });
  p.on('close', (code) => resolve({ out: out.trim(), code }));
});
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));

test('the command line: symlinked folders, --name=value, and clear errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tuner-link-'));
  const link = join(dir, 'app');
  symlinkSync(join(SERVER, '..'), link, 'junction');
  try {
    const [linked, equals, busy, typo, port, weak] = await Promise.all([
      start(join(link, 'server.mjs'), ['--port', '0']),
      start(SERVER, ['--port=0', '--host=127.0.0.1'], { HOST: '0.0.0.0' }),
      start(SERVER, ['--port', String(P)]),
      start(SERVER, ['--hots', '127.0.0.1']),
      start(SERVER, ['--port', 'abc']),
      start(SERVER, ['--port', '0'], { TUNER_KEY: 'short' }),
    ]);
    assert.match(linked.out, /^Tuner running at/);
    assert.match(equals.out, /^Tuner running at http:\/\/127\.0\.0\.1:0$/, '--host= wins over HOST');
    assert.match(busy.out, /^Port \d+ is already in use/);
    assert.match(typo.out, /--hots/);
    assert.match(port.out, /^The port must be a number/);
    assert.match(weak.out, /^TUNER_KEY must be at least 8/);
    assert.deepEqual([busy.code, typo.code, port.code, weak.code], [1, 1, 1, 1]);
  } finally { rmSync(dir, { recursive: true }); }
});

test('malformed requests and header injection attempts do not crash the server', async () => {
  const line = await new Promise((resolve) => {
    const s = net.connect(P, '127.0.0.1', () => s.end(`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${P}\r\n\r\n`));
    let d = '';
    s.on('data', (c) => (d += c));
    s.on('close', () => resolve(d.split('\r\n')[0]));
    s.on('error', () => resolve(d.split('\r\n')[0]));
  });
  assert.match(line, /^HTTP\/1\.1 400/);
  const inj = await fetch(px(up('/echo'), '&ua=' + encodeURIComponent('a\r\nX-Injected: 1')));
  assert.equal(inj.status, 502);
  assert.equal((await raw('/')).status, 200, 'still serving');
});

/* ---------- static ---------- */

test('static files: security headers, no traversal', async () => {
  const r = await raw('/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(r.headers['content-security-policy'], /require-trusted-types-for 'script'; trusted-types default/);
  assert.match(r.headers['content-security-policy'], /worker-src blob:;/);
  assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.match((await raw('/assets/a.js')).headers['cache-control'], /immutable/);
  for (const p of ['/../server.mjs', '/..%2fserver.mjs', '/%2e%2e/%2e%2e/etc/passwd', '/assets/../../package.json', '/assets%2f..%2f..%2fpackage.json']) {
    assert.ok([403, 404].includes((await raw(p)).status), p);
  }
});

test('rewritePlaylist drops tags that let a player build URLs on its own', () => {
  const out = rewritePlaylist([
    '#EXTM3U',
    '#EXT-X-CONTENT-STEERING:SERVER-URI="steer.json",PATHWAY-ID="."',
    '#EXT-X-DATERANGE:ID="ad",CLASS="com.apple.hls.interstitial",START-DATE="2026-01-01T00:00:00Z",X-ASSET-LIST="http://127.0.0.1:9/list.json"',
    '#EXT-X-DATERANGE:ID="ok",START-DATE="2026-01-01T00:00:00Z",DURATION=1',
    'seg.ts',
  ].join('\n'), 'https://cdn.test/a.m3u8', (u, b) => `P(${new URL(u, b).href})`);
  assert.ok(!out.includes('STEERING') && !out.includes('X-ASSET'));
  assert.ok(out.includes('ID="ok"'), 'ordinary date ranges stay');
  assert.ok(out.includes('P(https://cdn.test/seg.ts)'));
});

test('rewritePlaylist leaves non-http URIs alone', () => {
  const out = rewritePlaylist('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"\nseg.ts', 'http://a.test/x.m3u8', (u, b) => {
    const abs = new URL(u, b);
    return abs.protocol.startsWith('http') ? `P(${abs.href})` : null;
  });
  assert.equal(out, '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"\nP(http://a.test/seg.ts)');
});
