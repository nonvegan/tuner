// M3U / M3U8 playlist parser. Treats all input as untrusted: only http(s)
// URLs are kept, and every string is length-capped before it reaches the DOM.

export interface Channel {
  id: number;
  name: string;
  url: string;
  group: string;
  logo?: string;
  tvgId?: string;
  chno?: number;
  ua?: string;
  ref?: string;
}

export interface ParseResult {
  channels: Channel[];
  skipped: number;
}

const MAX_NAME = 300;
const MAX_GROUP = 200;
const MAX_URL = 4096;

export function safeHttpUrl(raw: string | undefined, base?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s || s.length > MAX_URL) return undefined;
  try {
    const u = new URL(s, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s).trim();

/** How many leading bytes sniffHead and textEncoding need to decide. */
export const SNIFF_BYTES = 4096;

/** A byte-order mark picks the decoder; M3U8 is UTF-8, but Windows tools sometimes save M3U as UTF-16. */
export function textEncoding(b: Uint8Array): 'utf-8' | 'utf-16le' | 'utf-16be' {
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  return 'utf-8';
}

/**
 * What a "playlist" really is, from its first bytes. Playlists are text: split into lines, a video
 * file would turn every newline-separated chunk of bytes into a fake channel. 'media' means a
 * video/audio file or stream someone pasted instead of a channel list; 'binary' is anything else
 * that isn't text. null means text.
 */
export function sniffHead(b: Uint8Array): 'media' | 'binary' | null {
  if (textEncoding(b) !== 'utf-8') return null;
  const at = (i: number, s: string) => s.length + i <= b.length && [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  // MP4 / MOV / fMP4: a box size (first byte 0 for any first box under 16 MB), then its type.
  if (b[0] === 0 && ['ftyp', 'styp', 'moov', 'moof', 'mdat', 'free', 'skip', 'wide'].some((box) => at(4, box))) return 'media';
  // MPEG-TS / M2TS: a sync byte (ASCII "G") at the start of every packet, around bytes that aren't text.
  const sync = (from: number, size: number) => b.length > from + 2 * size && [0, 1, 2].every((k) => b[from + k * size] === 0x47);
  if ((sync(0, 188) || sync(4, 192)) && !isText(b)) return 'media';
  if (at(0, 'FLV\x01') || at(0, 'OggS') || at(0, 'ID3') || at(0, 'RIFF') || at(0, 'fLaC')) return 'media';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'media'; // Matroska / WebM
  if (b[0] === 0xff && b.length > 1 && (b[1] & 0xe0) === 0xe0) return 'media'; // MP3 / AAC frame sync (0xFF never occurs in UTF-8)
  return b.subarray(0, SNIFF_BYTES).includes(0) ? 'binary' : null; // text never contains NUL
}

/** Valid UTF-8 with no control characters other than tab and line breaks. */
function isText(b: Uint8Array): boolean {
  if (b.some((x) => x < 0x09 || (x > 0x0d && x < 0x20) || x === 0x7f)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: true }); // stream: a cut-off last character is fine
    return true;
  } catch {
    return false;
  }
}

/** A playlist of one: a single stream or file someone pasted where a channel list was expected. */
export function singleStream(url: string): ParseResult {
  const u = safeHttpUrl(url);
  return { channels: u ? [{ id: 0, name: 'Stream', url: u, group: 'Ungrouped' }] : [], skipped: u ? 0 : 1 };
}

// Control characters and U+FFFD (what invalid UTF-8 decodes to) never belong in a URL line.
const NOT_TEXT = /[\x00-\x08\x0e-\x1f\x7f�]/;

/** Split `#EXTINF:-1 a="x, y" b="z",Title, with comma` into attrs + title. */
function parseExtinf(line: string): { attrs: Record<string, string>; title: string } {
  const body = line.slice(line.indexOf(':') + 1);
  let inQuote = false;
  let comma = -1;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ',' && !inQuote) { comma = i; break; }
  }
  const head = comma === -1 ? body : body.slice(0, comma);
  const title = comma === -1 ? '' : body.slice(comma + 1);
  const attrs: Record<string, string> = Object.create(null); // keys come from the playlist
  // The value is optional in the pattern so that a word without one is stepped over whole. Retrying
  // from each of its letters takes quadratic time, and a crafted line could freeze the page.
  for (const m of head.matchAll(/([A-Za-z0-9_-]+)(?:="([^"]*)")?/g)) if (m[2] !== undefined) attrs[m[1].toLowerCase()] = m[2];
  return { attrs, title };
}

export function parseM3U(text: string, baseUrl?: string): ParseResult {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  // A single HLS stream pasted as a "playlist": treat it as one channel.
  if (/^#EXT-X-(STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE)/m.test(src) && baseUrl) return singleStream(baseUrl);

  const channels: Channel[] = [];
  let skipped = 0;
  let pending: { attrs: Record<string, string>; title: string } | null = null;
  let grp = '';
  let ua: string | undefined;
  let ref: string | undefined;

  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const upper = line.slice(0, 12).toUpperCase();
      if (upper.startsWith('#EXTINF')) { pending = parseExtinf(line); grp = ''; ua = ref = undefined; }
      else if (upper.startsWith('#EXTGRP:')) grp = line.slice(8);
      else if (upper.startsWith('#EXTVLCOPT:')) {
        const opt = line.slice(11);
        const eq = opt.indexOf('=');
        if (eq > 0) {
          const k = opt.slice(0, eq).trim().toLowerCase();
          const v = opt.slice(eq + 1).trim();
          if (k === 'http-user-agent') ua = clip(v.replace(/[^\x20-\x7e]/g, ''), 300) || undefined; // header-safe ASCII only
          else if (k === 'http-referrer' || k === 'http-referer') ref = safeHttpUrl(v);
        }
      }
      continue;
    }
    const url = NOT_TEXT.test(line) ? undefined : safeHttpUrl(line, baseUrl);
    if (!url) { skipped++; pending = null; continue; }
    const a = pending?.attrs ?? {};
    const name = clip(pending?.title || a['tvg-name'] || url.split('/').pop() || 'Channel', MAX_NAME);
    const chno = Number.parseInt(a['tvg-chno'] ?? a['channel-number'] ?? '', 10);
    channels.push({
      id: channels.length,
      name: name || 'Channel',
      url,
      group: clip(a['group-title'] || grp || 'Ungrouped', MAX_GROUP) || 'Ungrouped',
      logo: safeHttpUrl(a['tvg-logo'] || a['logo']),
      tvgId: a['tvg-id'] ? clip(a['tvg-id'], 200) : undefined,
      chno: Number.isFinite(chno) && chno > 0 ? chno : undefined,
      ua,
      ref,
    });
    pending = null;
    grp = '';
    ua = ref = undefined;
  }
  return { channels, skipped };
}
