// Playback engine: hls.js for HLS, mpegts.js for raw MPEG-TS / FLV, native
// <video> for files. Engines are lazy-loaded, tried in order of likelihood,
// and live streams reconnect with backoff after drops.

import type Hls from 'hls.js';
import type Mpegts from 'mpegts.js';
import { HTTP_HELP, httpsVersion, isProxyUrl, looksLocal, proxied, proxyAvailable, proxyLocked } from './net.ts';

export type Engine = 'hls' | 'mpegts' | 'native';

export interface PlaySource {
  url: string;      // original stream URL (used for format detection + messages)
  proxied: boolean; // load it through Tuner's proxy
  pub: boolean;     // it came from an internet playlist: keep it away from local addresses
  ua?: string;
  ref?: string;
}

type Refusal = 'local' | 'blocked';
const REFUSED_LOCAL = 'Blocked by Tuner (local network)';

export type Status =
  | { kind: 'idle' }
  | { kind: 'loading'; text?: string }
  | { kind: 'playing' }
  | { kind: 'blocked' }
  | { kind: 'error'; title: string; detail: string };

export interface StreamInfo {
  engine: Engine;
  width: number;
  height: number;
  bitrate?: number;
  live: boolean;
  levels: { height: number; bitrate: number }[];
  level: number;
  auto: boolean;
}

type FailKind = 'network' | 'media' | 'unsupported';

/** How long a live MPEG-TS stream may stay silent before reconnecting. */
const STALL_MS = 20_000;
/** A live stream arrives as it plays. This much unplayed video (seconds) when it ends means it was a recording. */
const RECORDING_AHEAD = 15;

const FILE_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'mp3', 'aac', 'm4a', 'ogg', 'opus']);

function ext(url: string): string {
  try { return new URL(url).pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1] ?? ''; } catch { return ''; }
}

function engineOrder(url: string): Engine[] {
  const e = ext(url);
  if (e === 'm3u8' || e === 'm3u') return ['hls', 'native'];
  if (FILE_EXT.has(e)) return ['native'];
  if (e === 'ts' || e === 'flv' || e === 'mts') return ['mpegts', 'hls', 'native'];
  return ['hls', 'mpegts', 'native'];
}

/** Peek at the first bytes of an extensionless stream to pick the right engine fast. */
async function sniff(url: string): Promise<'hls' | 'mpegts' | 'flv' | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ac.signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!r.ok || !r.body) return null;
    const reader = r.body.getReader();
    const { value } = await reader.read();
    if (!value?.length) return null;
    const head = new TextDecoder().decode(value.subarray(0, 64)).replace(/^﻿/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return 'hls';
    if (head.startsWith('FLV')) return 'flv';
    if (value[0] === 0x47 || value[4] === 0x47) return 'mpegts';
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

/**
 * The proxy marks its own policy refusals with a reason phrase, so they aren't mistaken for the provider's 403.
 * Only meaningful for responses from Tuner's own proxy: any other server can send the same words.
 */
function refusedBy(text: string | undefined): Refusal | null {
  if (!text?.startsWith('Blocked by Tuner')) return null;
  return text.includes('local network') ? 'local' : 'blocked';
}

const plainHttp = (triedHttps: boolean) => ({
  title: 'Plain-http channel',
  detail: `Browsers block plain-http streams on an https page like this one${triedHttps ? ", and this server doesn't offer https either" : ''}. ${HTTP_HELP}`,
});

function explain(kind: FailKind, code: number | undefined, src: PlaySource, refused: 'local' | 'blocked' | null = null, upgraded = false): { title: string; detail: string } {
  if (upgraded && kind === 'network') return plainHttp(true); // the https twin failed, whatever it answered
  if (refused === 'local') {
    return { title: 'Local address blocked', detail: "This stream points at your computer or local network, but its playlist came from the internet, so Tuner won't connect to it. If you trust this playlist, allow local network for it in Settings." };
  }
  if (refused) return { title: 'Address blocked', detail: "Tuner's proxy doesn't connect to this kind of address." };
  if (kind === 'network' && code) {
    if (code === 401 || code === 403) return { title: 'Access denied', detail: `The provider refused this stream (HTTP ${code}). The subscription may have expired, or it allows only one stream at a time.` };
    if (code === 404 || code === 410) return { title: 'Stream not found', detail: `The provider says this channel doesn't exist (HTTP ${code}). It may be offline or moved.` };
    if (code === 429) return { title: 'Too many connections', detail: 'The provider is limiting connections. Close other players and try again.' };
    if (code >= 500) return { title: 'Provider error', detail: `The stream server failed (HTTP ${code}). Try again in a moment.` };
    return { title: 'Stream unavailable', detail: `The stream server answered HTTP ${code}.` };
  }
  if (kind === 'network') {
    if (src.proxied) return { title: "Can't reach this stream", detail: "The stream server didn't respond. The channel may be offline." };
    if (location.protocol === 'https:' && src.url.startsWith('http:')) return plainHttp(false);
    if (proxyLocked()) return { title: "Can't play directly", detail: 'This provider blocks in-browser playback. Enter the access key in settings to use the proxy.' };
    return proxyAvailable()
      ? { title: "Can't play directly", detail: 'This provider blocks in-browser playback. Turn on the local proxy in settings.' }
      : { title: "Can't play directly", detail: 'This provider blocks in-browser playback (CORS). Run Tuner with its proxy (npm run serve) to get around it.' };
  }
  if (kind === 'media') return { title: "Can't decode this stream", detail: "It probably uses a codec this browser doesn't support, such as HEVC, MPEG-2 or AC-3." };
  return { title: 'Unsupported stream', detail: "This browser can't play this kind of stream." };
}

export class Player {
  readonly video: HTMLVideoElement;
  onStatus: (s: Status) => void = () => {};
  onInfo: (i: StreamInfo | null) => void = () => {};

  private hls: Hls | null = null;
  private ts: Mpegts.Player | null = null;
  private engine: Engine | null = null;
  private src: PlaySource | null = null;
  private playUrl = '';
  private order: Engine[] = [];
  private step = 0;
  private session = 0;
  private played = false;
  private retries = 0;
  private recovered = false;
  private blockedByCors = false;
  private guardHit: Refusal | null = null; // the player's own URL guard refused something this session
  private viaHttps = false;
  private tsType: 'mpegts' | 'flv' = 'mpegts';
  private timer = 0;
  private stall = 0;
  private recording = false; // the MPEG-TS "stream" is a finite file, so its end is really the end
  private stats = 0;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    video.addEventListener('playing', () => {
      if (!this.engine) return;
      clearTimeout(this.stall);
      this.played = true;
      this.retries = 0;
      this.onStatus({ kind: 'playing' });
      this.emitInfo();
      if (!this.stats) this.stats = window.setInterval(() => this.emitInfo(), 3000);
    });
    video.addEventListener('waiting', () => {
      if (!this.engine || !this.played) return;
      this.onStatus({ kind: 'loading', text: 'Buffering…' });
      if (this.engine !== 'mpegts') return; // hls.js has its own timeouts; mpegts.js would wait forever
      clearTimeout(this.stall);
      this.stall = window.setTimeout(() => { if (!video.paused) this.fail('network'); }, STALL_MS);
    });
    // Servers often close a live stream cleanly (a restart, a time limit), which isn't an error to mpegts.js.
    video.addEventListener('ended', () => { if (this.engine === 'mpegts' && !this.recording) this.fail('network'); });
    video.addEventListener('resize', () => { if (this.engine) this.emitInfo(); });
    video.addEventListener('error', () => {
      if (this.engine !== 'native' || !video.getAttribute('src')) return;
      this.fail(video.error?.code === MediaError.MEDIA_ERR_NETWORK ? 'network' : 'media');
    });
  }

  get source(): PlaySource | null { return this.src; }
  /** This plain-http channel is being played over https, because the page couldn't use http. */
  get upgraded(): boolean { return this.viaHttps; }

  async play(src: PlaySource): Promise<void> {
    const id = ++this.session;
    this.teardown();
    this.src = src;
    this.played = false;
    this.retries = 0;
    this.step = 0;
    this.blockedByCors = false;
    this.guardHit = null;
    this.tsType = ext(src.url) === 'flv' ? 'flv' : 'mpegts';
    this.onStatus({ kind: 'loading' });
    this.onInfo(null);

    // Direct playback can't ask the proxy, so refuse obviously local addresses here.
    if (!src.proxied && src.pub && looksLocal(src.url)) return this.fail('network', 403, 'local');

    // An https page can't use plain http. Try the https twin, or say so now rather than after a
    // timeout (Firefox's HTTPS-Only Mode would retry the same address over https on its own).
    this.viaHttps = false;
    let direct = src.url;
    if (!src.proxied && location.protocol === 'https:' && src.url.startsWith('http:')) {
      const twin = httpsVersion(src.url);
      if (!twin) {
        this.session++;
        this.onStatus({ kind: 'error', ...plainHttp(false) });
        return;
      }
      direct = twin;
      this.viaHttps = true;
    }
    try {
      this.playUrl = src.proxied ? await proxied(src.url, { ua: src.ua, ref: src.ref, pub: src.pub }) : direct;
    } catch (e) {
      if (id !== this.session) return;
      this.session++;
      this.onStatus({ kind: 'error', title: "Can't use the proxy", detail: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (id !== this.session) return;

    let order = engineOrder(src.url);
    if (order.length === 3 && ext(src.url) === '') {
      const kind = await sniff(this.playUrl);
      if (id !== this.session) return;
      if (kind === 'flv') this.tsType = 'flv';
      const first: Engine | null = kind === 'hls' ? 'hls' : kind ? 'mpegts' : null;
      if (first) order = [first, ...order.filter((e) => e !== first)];
    }
    this.order = order;
    this.start();
  }

  retry(): void { if (this.src) void this.play(this.src); }

  stop(): void {
    this.session++;
    this.teardown();
    this.src = null;
    this.played = false;
    this.onStatus({ kind: 'idle' });
    this.onInfo(null);
  }

  setLevel(index: number): void {
    if (!this.hls) return;
    this.hls.currentLevel = index;
    this.emitInfo();
  }

  private start(): void {
    const id = ++this.session;
    this.teardown();
    const engine = this.order[this.step];
    if (!engine || !this.src) return;
    this.engine = engine;
    const run = engine === 'hls' ? this.startHls(id) : engine === 'mpegts' ? this.startTs(id) : this.startNative(id);
    run.catch(() => { if (id === this.session) this.fail('unsupported'); });
  }

  private async startHls(id: number): Promise<void> {
    const { default: HlsCtor } = await import('hls.js');
    if (id !== this.session || !this.src) return;
    if (!HlsCtor.isSupported()) return this.fail('unsupported');
    // Everything hls.js fetches must be a URL the proxy signed (or, playing
    // directly, not an obviously local one). That catches any playlist feature
    // that builds its own URLs, on top of switching the known ones off below.
    const src = this.src;
    const refuse = (url: string): string | null => {
      if (/^data:/i.test(url)) return null; // inline keys/init data: no network involved
      const why = src.proxied ? (isProxyUrl(url) ? null : 'Blocked by Tuner') : src.pub && looksLocal(url) ? REFUSED_LOCAL : null;
      if (why) this.guardHit = why === REFUSED_LOCAL ? 'local' : 'blocked';
      return why;
    };
    const hls = new HlsCtor({
      contentSteeringController: undefined, // steering manifests can rewrite hosts and query params
      interstitialsController: undefined,   // interstitial asset lists are more URLs to fetch
      enableInterstitialPlayback: false,
      xhrSetup: (_xhr, url) => { const why = refuse(url); if (why) throw new Error(why); },
      fetchSetup: (ctx, init) => { const why = refuse(ctx.url); if (why) throw new Error(why); return new Request(ctx.url, init); },
      enableWorker: true,
      backBufferLength: 30,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      liveDurationInfinity: true,
    });
    this.hls = hls;
    hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
      if (id !== this.session) return;
      this.autoplay(id);
      this.emitInfo();
    });
    hls.on(HlsCtor.Events.LEVEL_SWITCHED, () => { if (id === this.session) this.emitInfo(); });
    hls.on(HlsCtor.Events.ERROR, (_e, data) => {
      if (id !== this.session) return;
      // hls.js retries a refused fragment as if the network blipped; a refusal won't change, so stop now.
      const refusal = this.refusal(data.response?.text);
      if (refusal) { this.fail('network', data.response?.code, refusal); return; }
      if (!data.fatal) return;
      if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && !this.recovered) {
        this.recovered = true;
        hls.recoverMediaError();
        return;
      }
      this.fail(data.type === HlsCtor.ErrorTypes.NETWORK_ERROR ? 'network' : 'media', data.response?.code);
    });
    hls.loadSource(this.playUrl);
    hls.attachMedia(this.video);
  }

  private async startTs(id: number): Promise<void> {
    const mpegts = (await import('mpegts.js')).default;
    if (id !== this.session || !this.src) return;
    if (!mpegts.getFeatureList().mseLivePlayback) return this.fail('unsupported');
    const p = mpegts.createPlayer(
      { type: this.tsType, isLive: true, url: this.playUrl },
      {
        enableWorker: true,
        enableStashBuffer: true,
        stashInitialSize: 384 * 1024,
        lazyLoad: false,
        autoCleanupSourceBuffer: true,
        liveSync: true,
        liveSyncMaxLatency: 6,
        liveSyncTargetLatency: 3,
        liveSyncPlaybackRate: 1.1,
      },
    );
    this.ts = p;
    p.on(mpegts.Events.ERROR, (type: string, _detail: string, info?: { code?: number; msg?: string }) => {
      if (id !== this.session) return;
      this.fail(type === mpegts.ErrorTypes.NETWORK_ERROR ? 'network' : 'media', info?.code, this.refusal(info?.msg));
    });
    p.on(mpegts.Events.LOADING_COMPLETE, () => {
      if (id !== this.session) return;
      const b = this.video.buffered;
      this.recording = b.length > 0 && b.end(b.length - 1) - this.video.currentTime > RECORDING_AHEAD;
    });
    p.on(mpegts.Events.MEDIA_INFO, () => { if (id === this.session) this.emitInfo(); });
    p.attachMediaElement(this.video);
    p.load();
    this.autoplay(id);
  }

  private async startNative(id: number): Promise<void> {
    if (id !== this.session || !this.src) return;
    this.video.src = this.playUrl;
    this.autoplay(id);
  }

  private autoplay(id: number): void {
    this.video.play().catch((e: unknown) => {
      if (id === this.session && e instanceof DOMException && e.name === 'NotAllowedError') this.onStatus({ kind: 'blocked' });
    });
  }

  /** A refusal by Tuner itself: the proxy's reason phrase when proxying, else only the player's own guard. */
  private refusal(statusText: string | undefined): Refusal | null {
    return this.src?.proxied ? refusedBy(statusText) : this.guardHit;
  }

  private fail(kind: FailKind, rawCode?: number, policy: Refusal | null = null): void {
    const src = this.src;
    if (!src) return;
    const code = rawCode && rawCode > 0 ? rawCode : undefined; // engines use 0 / -1 for "no HTTP status"
    const refused = policy !== null || (kind === 'network' && !!code && code >= 400);
    if (kind === 'network' && !code && !src.proxied) this.blockedByCors = true;

    // Not started yet: the format guess may be wrong, so try the next engine.
    if (!this.played && !refused && this.step < this.order.length - 1) {
      this.step++;
      this.start();
      return;
    }
    // Was playing: live streams drop; reconnect with backoff.
    if (this.played && kind !== 'unsupported' && this.retries < 4) {
      this.retries++;
      this.teardown();
      this.onStatus({ kind: 'loading', text: 'Reconnecting…' });
      const id = this.session;
      this.timer = window.setTimeout(() => { if (id === this.session) this.start(); }, 800 * 2 ** (this.retries - 1));
      return;
    }
    this.session++;
    this.teardown();
    // A CORS failure on an earlier engine is the real cause, not native's "unsupported".
    const why = this.blockedByCors && kind !== 'network'
      ? explain('network', undefined, src, null, this.viaHttps)
      : explain(kind, code, src, policy, this.viaHttps);
    this.onStatus({ kind: 'error', ...why });
    this.onInfo(null);
  }

  private emitInfo(): void {
    if (!this.engine) return;
    const v = this.video;
    let levels: StreamInfo['levels'] = [];
    let level = -1;
    let auto = true;
    let bitrate: number | undefined;
    if (this.hls) {
      levels = this.hls.levels.map((l) => ({ height: l.height, bitrate: l.bitrate }));
      auto = this.hls.autoLevelEnabled;
      level = this.hls.currentLevel;
      bitrate = this.hls.levels[level]?.bitrate || undefined;
    } else if (this.ts) {
      const speed = (this.ts.statisticsInfo as { speed?: number } | undefined)?.speed;
      if (speed) bitrate = speed * 8 * 1024;
    }
    this.onInfo({
      engine: this.engine,
      width: v.videoWidth,
      height: v.videoHeight,
      bitrate,
      live: this.engine === 'mpegts' || !Number.isFinite(v.duration),
      levels,
      level,
      auto,
    });
  }

  private teardown(): void {
    clearTimeout(this.timer);
    clearTimeout(this.stall);
    clearInterval(this.stats);
    this.stats = 0;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    if (this.ts) {
      const p = this.ts;
      this.ts = null;
      try { p.pause(); p.unload(); p.detachMediaElement(); p.destroy(); } catch { /* already torn down */ }
    }
    this.engine = null;
    this.recovered = false;
    this.recording = false;
    if (this.video.getAttribute('src')) {
      this.video.removeAttribute('src');
      this.video.load();
    }
  }
}
