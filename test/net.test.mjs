import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchText, httpBlocked, httpsVersion, looksLocal } from '../src/net.ts';

test('looksLocal spots local addresses in any spelling the URL parser normalises', () => {
  for (const u of [
    'http://127.0.0.1/', 'http://127.1/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/',
    'http://10.0.0.5/', 'http://172.20.1.1/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://100.100.1.1/', 'http://0.0.0.0/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:c0a8:101]/', 'http://[fd12::1]/', 'http://[fe80::1]/',
    'http://localhost:9000/', 'http://app.localhost/', 'http://LOCALHOST./', 'http://nas.local/', 'http://router.lan/',
    'http://printer.home.arpa/', 'http://router/', 'not a url',
  ]) assert.equal(looksLocal(u), true, u);
  for (const u of ['https://cdn.example.com/x.png', 'http://8.8.8.8/', 'http://172.32.0.1/', 'http://[2001:4860::8888]/', 'http://localhost.example.com/']) {
    assert.equal(looksLocal(u), false, u);
  }
});

/** Serves body chunks through a stubbed fetch, counting how many the caller pulled. */
function serve(chunks, { endless = false } = {}) {
  const seen = { pulls: 0, cancelled: false };
  const next = typeof chunks === 'function' ? chunks : (i) => chunks[i];
  const body = new ReadableStream({
    pull(c) {
      const chunk = next(seen.pulls++);
      if (chunk) c.enqueue(chunk);
      else if (!endless) c.close();
    },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  globalThis.fetch = async () => new Response(body, { status: 200 });
  return seen;
}

test('fetchText stops after the first bytes of a video and reports it as media', async () => {
  // A fake 20 MB MP4: an ftyp box, then binary data full of newline bytes.
  const chunk = (i) => (i >= 320 ? null : new Uint8Array(65536).map((_, k) => (i === 0 && k < 12 ? [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d][k] : (k * 7 + i) % 256)));
  const seen = serve(chunk);
  const r = await fetchText('https://cdn.test/clip/index.mp4?token=x', false);
  assert.deepEqual(r, { text: '', local: false, media: true });
  assert.equal(seen.cancelled, true);
  assert.ok(seen.pulls <= 2, `pulled ${seen.pulls} chunks of a 20 MB file`);
});

test('fetchText returns at once for an endless live MPEG-TS stream', async () => {
  const packets = new Uint8Array(188 * 64).map((_, i) => (i % 188 === 0 ? 0x47 : 0x10));
  const seen = serve(() => packets, { endless: true });
  const r = await fetchText('http://live.test/channel/1001', false);
  assert.equal(r.media, true);
  assert.equal(seen.cancelled, true);
});

test('fetchText refuses other binary files without downloading them', async () => {
  const png = new Uint8Array(8192);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const seen = serve((i) => (i < 1000 ? png : null));
  await assert.rejects(fetchText('https://img.test/logo.png', false), /binary file/);
  assert.equal(seen.cancelled, true);
  assert.ok(seen.pulls <= 2);
});

test('fetchText decodes text split across chunks, in UTF-8 and UTF-16', async () => {
  const list = '#EXTM3U\n#EXTINF:-1,Çanal Ü\nhttp://x.test/a.ts\n';
  const utf8 = new TextEncoder().encode(list);
  serve([utf8.slice(0, 20), utf8.slice(20, 21), utf8.slice(21)]); // splits "Ç" mid-character
  assert.equal((await fetchText('https://x.test/list.m3u', false)).text, list);

  const le = new Uint8Array([0xff, 0xfe, ...[...list].flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])]);
  serve([le.slice(0, 7), le.slice(7)]);
  const r = await fetchText('https://x.test/list.m3u', false);
  assert.equal(r.text, list);
  assert.equal(r.media, false);
});

test('without the proxy, a playlist from a local address is local unless it redirected elsewhere', async () => {
  const from = async (url, finalUrl = '') => {
    globalThis.fetch = async () => Object.defineProperty(new Response('#EXTM3U\n'), 'url', { value: finalUrl });
    return (await fetchText(url, false)).local;
  };
  assert.equal(await from('http://192.168.1.5:9981/playlist', 'http://192.168.1.5:9981/playlist'), true);
  assert.equal(await from('http://192.168.1.5:9981/playlist', 'https://cdn.example.com/list.m3u'), false);
  assert.equal(await from('https://cdn.example.com/list.m3u', 'http://192.168.1.5/list.m3u'), false);
  assert.equal(await from('https://cdn.example.com/list.m3u'), false);
});

test('httpsVersion only offers an https twin on the default port', () => {
  assert.equal(httpsVersion('http://cdn.test/live/a.m3u8?t=1'), 'https://cdn.test/live/a.m3u8?t=1');
  assert.equal(httpsVersion('http://cdn.test:80/a.ts'), 'https://cdn.test/a.ts');
  assert.equal(httpsVersion('http://provider.test:8080/live/u/p/1.ts'), null); // Xtream ports speak http
  assert.equal(httpsVersion('https://cdn.test/a.ts'), null);
  assert.equal(httpsVersion('not a url'), null);
});

test('plain http is only blocked on an https page without the proxy', () => {
  const saved = globalThis.location;
  try {
    globalThis.location = { protocol: 'https:' };
    assert.equal(httpBlocked(true), true); // no proxy was detected in this process
    assert.equal(httpBlocked(false), true);
    globalThis.location = { protocol: 'http:' };
    assert.equal(httpBlocked(false), false);
  } finally {
    globalThis.location = saved;
  }
});

test('on an https page, fetchText fetches the https twin of an http playlist, or explains', async () => {
  const saved = globalThis.location;
  globalThis.location = { protocol: 'https:' };
  try {
    let asked = '';
    globalThis.fetch = async (u) => { asked = String(u); return new Response('#EXTM3U\n#EXTINF:-1,A\nhttps://x.test/a.m3u8\n'); };
    const r = await fetchText('http://lists.test/tv.m3u', false);
    assert.equal(asked, 'https://lists.test/tv.m3u');
    assert.match(r.text, /#EXTINF/);

    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await assert.rejects(fetchText('http://lists.test/tv.m3u', false), /plain http.*doesn't offer https.*npm run serve/);
    await assert.rejects(fetchText('http://provider.test:8080/get.php?type=m3u_plus', false), (e) => /plain http/.test(e.message) && !/offer https/.test(e.message));
  } finally {
    globalThis.location = saved;
  }
});
