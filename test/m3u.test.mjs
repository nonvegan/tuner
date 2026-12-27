import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseM3U, safeHttpUrl, singleStream, sniffHead, textEncoding } from '../src/m3u.ts';

test('parses attributes, commas in quoted values and titles', () => {
  const { channels } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="bbc1" tvg-logo="https://img.test/bbc.png" group-title="News, World",BBC One, HD',
    'http://x.test/bbc.m3u8',
  ].join('\n'));
  assert.equal(channels.length, 1);
  assert.deepEqual(
    { name: channels[0].name, group: channels[0].group, logo: channels[0].logo, tvgId: channels[0].tvgId },
    { name: 'BBC One, HD', group: 'News, World', logo: 'https://img.test/bbc.png', tvgId: 'bbc1' },
  );
});

test('drops non-http(s) streams and logos', () => {
  const { channels, skipped } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 tvg-logo="javascript:alert(1)",Evil logo',
    'https://ok.test/1.ts',
    '#EXTINF:-1,Local file',
    'file:///etc/passwd',
    '#EXTINF:-1,Script',
    'javascript:alert(1)',
    '#EXTINF:-1,RTMP',
    'rtmp://x.test/live',
  ].join('\r\n'));
  assert.equal(channels.length, 1);
  assert.equal(channels[0].logo, undefined);
  assert.equal(skipped, 3);
});

test('EXTGRP, EXTVLCOPT and channel numbers', () => {
  const { channels } = parseM3U([
    '#EXTM3U',
    '#EXTINF:-1 tvg-chno="7",Seven',
    '#EXTGRP:Sports',
    '#EXTVLCOPT:http-user-agent=MyPlayer/1.0',
    '#EXTVLCOPT:http-referrer=https://ref.test/',
    'http://x.test/7.ts',
    '#EXTINF:-1,Eight',
    'http://x.test/8.ts',
  ].join('\n'));
  assert.equal(channels[0].chno, 7);
  assert.equal(channels[0].group, 'Sports');
  assert.equal(channels[0].ua, 'MyPlayer/1.0');
  assert.equal(channels[0].ref, 'https://ref.test/');
  // options must not leak into the next channel
  assert.equal(channels[1].group, 'Ungrouped');
  assert.equal(channels[1].ua, undefined);
});

test('resolves relative URLs against the playlist URL and handles BOM', () => {
  const { channels } = parseM3U('﻿#EXTM3U\n#EXTINF:-1,Rel\nlive/1.m3u8\n', 'https://p.test/lists/main.m3u');
  assert.equal(channels[0].url, 'https://p.test/lists/live/1.m3u8');
});

test('a bare HLS stream becomes a single channel', () => {
  const { channels } = parseM3U('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n', 'https://s.test/master.m3u8');
  assert.equal(channels.length, 1);
  assert.equal(channels[0].url, 'https://s.test/master.m3u8');
});

test('caps very long names', () => {
  const { channels } = parseM3U(`#EXTM3U\n#EXTINF:-1,${'A'.repeat(5000)}\nhttp://x.test/a\n`);
  assert.equal(channels[0].name.length, 300);
});

test('safeHttpUrl', () => {
  assert.equal(safeHttpUrl(' https://a.test/x '), 'https://a.test/x');
  assert.equal(safeHttpUrl('data:text/html,hi'), undefined);
  assert.equal(safeHttpUrl('//a.test/x'), undefined);
  assert.equal(safeHttpUrl('http://' + 'a'.repeat(5000)), undefined);
});

test('parses 50k channels quickly', () => {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < 50_000; i++) lines.push(`#EXTINF:-1 tvg-id="c${i}" tvg-logo="https://l.test/${i}.png" group-title="G${i % 40}",Channel ${i}`, `http://x.test/${i}.ts`);
  const t = performance.now();
  const { channels } = parseM3U(lines.join('\n'));
  const ms = performance.now() - t;
  assert.equal(channels.length, 50_000);
  assert.ok(ms < 1500, `took ${ms.toFixed(0)}ms`);
});

test('a crafted attribute line cannot freeze the parser', () => {
  const t = performance.now();
  const { channels } = parseM3U(`#EXTM3U\n#EXTINF:-1 ${'a'.repeat(1_000_000)} tvg-id="x" ${'b="'.repeat(100_000)},T\nhttp://x.test/a\n`);
  const ms = performance.now() - t;
  assert.equal(channels[0].tvgId, 'x');
  assert.ok(ms < 1000, `took ${ms.toFixed(0)}ms`);
});

test('attribute names from the playlist cannot touch object prototypes', () => {
  const { channels } = parseM3U('#EXTM3U\n#EXTINF:-1 __proto__="x" constructor="y" tvg-name="Safe",\nhttp://x.test/a\n');
  assert.equal(channels[0].name, 'Safe');
  assert.equal(({}).x, undefined);
});

test('user agents from playlists are reduced to header-safe ASCII', () => {
  const { channels } = parseM3U('#EXTM3U\n#EXTINF:-1,A\n#EXTVLCOPT:http-user-agent=Mozilla\t5.0 \u00e9\u0000x\n#EXTVLCOPT:http-referrer=javascript:alert(1)\nhttp://x.test/a.ts\n');
  assert.equal(channels[0].ua, 'Mozilla5.0 x');
  assert.equal(channels[0].ref, undefined);
});

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const tsPackets = (n, size = 188, prefix = 0) => new Uint8Array(n * size).map((_, i) => ((i - prefix) % size === 0 ? 0x47 : 0xaa));

test('sniffHead spots video/audio files and streams pasted as playlists', () => {
  assert.equal(sniffHead(bytes([0, 0, 0, 0x20], 'ftypisom', [0, 0, 2, 0])), 'media'); // MP4
  assert.equal(sniffHead(bytes([0, 0, 0, 0x08], 'wide', [0, 0, 0, 9], 'mdat')), 'media'); // QuickTime
  assert.equal(sniffHead(tsPackets(4)), 'media'); // MPEG-TS
  assert.equal(sniffHead(new Uint8Array(4 + 192 * 3).map((_, i) => (i % 192 === 4 ? 0x47 : 0xaa))), 'media'); // M2TS
  assert.equal(sniffHead(bytes('FLV', [1, 5, 0, 0, 0, 9])), 'media');
  assert.equal(sniffHead(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f])), 'media'); // Matroska / WebM
  assert.equal(sniffHead(bytes('ID3', [4, 0, 0])), 'media');
  assert.equal(sniffHead(bytes([0xff, 0xf1, 0x50, 0x80])), 'media'); // AAC ADTS
  assert.equal(sniffHead(bytes('OggS', [0, 2])), 'media');
  assert.equal(sniffHead(bytes([0x89], 'PNG\r\n', [0x1a, 0x0a, 0, 0, 0, 0x0d], 'IHDR')), 'binary');
});

test('sniffHead leaves text alone, including lookalikes and UTF-16', () => {
  for (const t of ['#EXTM3U\n#EXTINF:-1,A\nhttp://x.test/a.ts\n', 'http://x.test/a.ts\n', 'Get free channels\n', 'G'.repeat(600)]) {
    assert.equal(sniffHead(new TextEncoder().encode(t)), null, t.slice(0, 20));
  }
  const utf16 = new Uint8Array([0xff, 0xfe, ...[...'#EXTM3U\n'].flatMap((c) => [c.charCodeAt(0), 0])]);
  assert.equal(sniffHead(utf16), null);
  assert.equal(textEncoding(utf16), 'utf-16le');
  assert.equal(textEncoding(new Uint8Array([0xfe, 0xff, 0, 0x23])), 'utf-16be');
  assert.equal(textEncoding(new TextEncoder().encode('#EXTM3U')), 'utf-8');
});

test('lines with control characters or invalid UTF-8 never become channels', () => {
  const junk = ['\u0001\u0002', 'ab�cd', 'x\u007fy', 'ok/relative.ts'].join('\n');
  const { channels, skipped } = parseM3U(junk, 'https://cdn.test/clip/index.mp4');
  assert.deepEqual(channels.map((c) => c.url), ['https://cdn.test/clip/ok/relative.ts']);
  assert.equal(skipped, 3);
});

test('singleStream makes a playlist of one, or nothing for a bad URL', () => {
  assert.deepEqual(singleStream('https://cdn.test/v/index.mp4?token=a').channels.map((c) => [c.name, c.url]), [['Stream', 'https://cdn.test/v/index.mp4?token=a']]);
  assert.deepEqual(singleStream('javascript:alert(1)'), { channels: [], skipped: 1 });
});
