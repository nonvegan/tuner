import './tt.ts'; // first: the Trusted Types policy must exist before anything else runs
import './styles.css';
import { parseM3U, safeHttpUrl, singleStream, sniffHead, SNIFF_BYTES, textEncoding, type Channel } from './m3u.ts';
import * as store from './store.ts';
import type { PlaylistMeta, Prefs, Source } from './store.ts';
import { detectProxy, fetchText, httpBlocked, httpsVersion, looksLocal, normalizeServer, proxyAvailable, proxyLocked, xtreamUrl } from './net.ts';
import { Player, type Status, type StreamInfo } from './player.ts';
import { VirtualList } from './vlist.ts';
import { $, clock, fmt, h, icon, plural, setIcon, setLogo, timeAgo, toast, uid } from './dom.ts';

/** host: set for plain-http channels only, to look up hosts known to serve https too. */
interface Ch extends Channel { n: number; key: string; host: string }
type View = { kind: 'all' } | { kind: 'fav' } | { kind: 'recent' } | { kind: 'group'; name: string };
type Xtream = Extract<Source, { kind: 'xtream' }>;

const ROW_H = 58;
const MAX_FILE = 200 * 1024 * 1024;
const SAMPLE = { name: 'iptv-org (public)', url: 'https://iptv-org.github.io/iptv/index.m3u' };

const prefs: Prefs = { proxy: true, logos: false, volume: 1, muted: false, theater: false, hideHttp: false, ...store.getJSON<Partial<Prefs>>('prefs', {}) };
const savePrefs = () => store.setJSON('prefs', prefs);

// Plain-http hosts that turned out to serve the same streams over https, so they play here after all.
const httpsHosts = new Set(store.getJSON<string[]>('https-hosts', []));
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return ''; } };

/** A plain-http channel this page can't play: an https page without the proxy, and no known https twin. */
const needsProxy = (c: Ch) => c.host !== '' && httpBlocked(prefs.proxy) && !httpsHosts.has(c.host);

const S = {
  playlists: [] as PlaylistMeta[],
  active: null as PlaylistMeta | null,
  channels: [] as Ch[],
  byUrl: new Map<string, Ch>(),
  groups: [] as { name: string; count: number }[],
  view: { kind: 'all' } as View,
  query: '',
  visible: [] as Ch[],
  sel: -1,
  playing: null as Ch | null,
  favs: new Set<string>(),
  recents: [] as string[],
  info: null as StreamInfo | null,
  status: { kind: 'idle' } as Status,
  httpCount: 0, // channels of the active playlist that need the proxy here
};

const el = {
  app: $('app'), nav: $('nav'), groups: $('groups'), groupFilter: $<HTMLInputElement>('groupFilter'),
  playlistName: $('playlistName'), countAll: $('countAll'), countFav: $('countFav'), countRecent: $('countRecent'),
  search: $<HTMLInputElement>('search'), list: $('list'), listEmpty: $('listEmpty'), listTitle: $('listTitle'), listCount: $('listCount'),
  httpToggle: $('httpToggle'),
  player: $('player'), video: $<HTMLVideoElement>('video'), overlay: $('overlay'), osd: $('osd'), zap: $('zap'),
  btnPlay: $('btnPlay'), btnMute: $('btnMute'), volume: $<HTMLInputElement>('volume'), liveBadge: $('liveBadge'),
  seek: $<HTMLInputElement>('seek'), time: $('time'), quality: $('quality'), btnQuality: $('btnQuality'),
  qualityLabel: $('qualityLabel'), qualityMenu: $('qualityMenu'), btnPip: $('btnPip'), btnTheater: $('btnTheater'), btnFs: $('btnFullscreen'),
  nowLogo: $('nowLogo'), nowName: $('nowName'), nowSub: $('nowSub'), nowTags: $('nowTags'), nowFav: $('nowFav'),
  welcome: $('welcome'), welcomeForm: $('welcomeForm'),
  settings: $<HTMLDialogElement>('settings'), help: $<HTMLDialogElement>('help'), playlistList: $('playlistList'),
  showAdd: $('showAdd'), settingsForm: $('settingsForm'), prefProxy: $<HTMLInputElement>('prefProxy'),
  unlock: $<HTMLDialogElement>('unlock'), unlockForm: $('unlockForm'), unlockKey: $<HTMLInputElement>('unlockKey'),
  unlockError: $('unlockError'), unlockBtn: $<HTMLButtonElement>('unlockBtn'),
  proxyDesc: $('proxyDesc'), prefLogos: $<HTMLInputElement>('prefLogos'), eraseAll: $('eraseAll'),
};

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const player = new Player(el.video);
const list = new VirtualList<Ch>(el.list, ROW_H, renderRow);

/* ---------------- Playlist activation & views ---------------- */

async function activate(id: string): Promise<void> {
  const meta = S.playlists.find((p) => p.id === id);
  if (!meta) return;
  player.stop();
  S.playing = null;
  el.player.classList.remove('has-src');
  const raw = await store.loadChannels(id);
  // Logos load straight from the browser, so an internet playlist doesn't get to point them at your network.
  if (!meta.allowLocal) for (const c of raw) if (c.logo && looksLocal(c.logo)) c.logo = undefined;
  const useChno = raw.length > 0 && raw.every((c) => c.chno);
  S.channels = raw.map((c, i) => ({
    ...c, n: useChno ? (c.chno ?? i + 1) : i + 1, key: norm(`${c.name} ${c.group}`),
    host: c.url.startsWith('http:') ? hostOf(c.url) : '',
  }));
  recountHttp();
  S.byUrl = new Map(S.channels.map((c) => [c.url, c]));
  const counts = new Map<string, number>();
  for (const c of S.channels) counts.set(c.group, (counts.get(c.group) ?? 0) + 1);
  S.groups = [...counts].map(([name, count]) => ({ name, count }));
  S.favs = new Set(store.getJSON<string[]>(`fav:${id}`, []));
  S.recents = store.getJSON<string[]>(`recent:${id}`, []).filter((u) => S.byUrl.has(u));
  S.active = meta;
  prefs.activeId = id;
  savePrefs();
  S.view = { kind: 'all' };
  S.query = el.search.value = el.groupFilter.value = '';
  document.title = 'Tuner · IPTV Player';
  renderSidebar();
  applyView();
  const last = S.byUrl.get(store.getJSON<string>(`last:${id}`, ''));
  if (last) select(S.visible.indexOf(last), true);
  renderNow();
  renderStatus();
}

function recountHttp(): void {
  S.httpCount = httpBlocked(prefs.proxy) ? S.channels.reduce((n, c) => n + (needsProxy(c) ? 1 : 0), 0) : 0;
}

/** A plain-http channel just played over https: every channel on that host can play here. */
function learnHttps(c: Ch): void {
  if (!c.host || httpsHosts.has(c.host)) return;
  httpsHosts.add(c.host);
  store.setJSON('https-hosts', [...httpsHosts].slice(-500));
  recountHttp();
  applyView(false);
}

function applyView(resetScroll = true): void {
  const v = S.view;
  let base: Ch[] =
    v.kind === 'fav' ? S.channels.filter((c) => S.favs.has(c.url))
    : v.kind === 'recent' ? S.recents.map((u) => S.byUrl.get(u)).filter((c): c is Ch => !!c)
    : v.kind === 'group' ? S.channels.filter((c) => c.group === v.name)
    : S.channels;
  if (prefs.hideHttp && S.httpCount) base = base.filter((c) => !needsProxy(c));
  const toks = norm(S.query).split(/\s+/).filter(Boolean);
  if (toks.length) base = base.filter((c) => toks.every((t) => c.key.includes(t)));
  S.visible = base;
  const pi = S.playing ? base.indexOf(S.playing) : -1;
  if (resetScroll) S.sel = toks.length ? (base.length ? 0 : -1) : pi;
  else S.sel = Math.min(S.sel, base.length - 1);
  list.setItems(base, resetScroll);
  if (resetScroll && !toks.length && pi >= 0) list.scrollIntoView(pi, true);
  renderListMeta();
  renderNavState();
}

function setView(v: View): void {
  S.view = v;
  applyView();
  el.app.classList.remove('drawer');
}

function setQuery(q: string): void {
  S.query = q;
  applyView();
}

function select(i: number, center = false): void {
  if (i < 0 || i >= S.visible.length) return;
  S.sel = i;
  list.scrollIntoView(i, center);
  list.refresh();
  if (S.status.kind === 'idle') renderStatus();
}

function moveSel(d: number): void {
  if (!S.visible.length) return;
  const i = S.sel < 0 ? (d > 0 ? 0 : S.visible.length - 1) : Math.max(0, Math.min(S.visible.length - 1, S.sel + d));
  select(i);
}

/* ---------------- Playback ---------------- */

function play(c: Ch): void {
  if (!S.active) return;
  const id = S.active.id;
  S.playing = c;
  S.recents = [c.url, ...S.recents.filter((u) => u !== c.url)].slice(0, 50);
  store.setJSON(`recent:${id}`, S.recents);
  store.setJSON(`last:${id}`, c.url);
  const via = prefs.proxy && proxyAvailable();
  const pub = !S.active.allowLocal; // channels of an internet playlist may not reach local addresses
  void player.play({ url: c.url, ua: c.ua, ref: c.ref, proxied: via, pub });
  el.player.classList.add('has-src');
  document.title = `${c.name} · Tuner`;
  list.refresh();
  renderNow();
  renderNavCounts();
  showOsd(c);
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: c.name, artist: c.group, album: S.active.name,
      artwork: prefs.logos && c.logo ? [{ src: c.logo }] : [],
    });
  }
}

function playSelected(): void {
  const c = S.visible[S.sel];
  if (c) play(c);
}

function zap(d: number): void {
  const pool = S.visible.length ? S.visible : S.channels;
  if (!pool.length) return;
  const cur = S.playing ? pool.indexOf(S.playing) : S.sel;
  const next = cur < 0 ? 0 : (cur + d + pool.length) % pool.length;
  play(pool[next]);
  if (pool === S.visible) select(next);
}

function toggleFav(c: Ch): void {
  if (!S.active) return;
  if (S.favs.has(c.url)) S.favs.delete(c.url); else S.favs.add(c.url);
  store.setJSON(`fav:${S.active.id}`, [...S.favs]);
  if (S.view.kind === 'fav') applyView(false); else list.refresh();
  renderNow();
  renderNavCounts();
}

function togglePlay(): void {
  if (!player.source) { playSelected(); return; }
  if (el.video.paused) void el.video.play().catch(() => {}); else el.video.pause();
}

function toggleMute(): void {
  const v = el.video;
  if (v.muted || v.volume === 0) { v.muted = false; if (v.volume === 0) v.volume = 0.5; } else v.muted = true;
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) { void document.exitFullscreen(); return; }
  if (el.player.requestFullscreen) void el.player.requestFullscreen().catch(() => {});
  else (el.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }).webkitEnterFullscreen?.();
}

function togglePip(): void {
  if (!document.pictureInPictureEnabled) return;
  if (document.pictureInPictureElement) void document.exitPictureInPicture();
  else if (player.source) void el.video.requestPictureInPicture().catch(() => {});
}

function toggleTheater(): void {
  prefs.theater = !prefs.theater;
  el.app.classList.toggle('theater', prefs.theater);
  savePrefs();
}

/* ---------------- Rendering ---------------- */

const eq = () => h('span', { class: 'eq', 'aria-label': 'Playing' }, h('i'), h('i'), h('i'));

function renderRow(node: HTMLElement | undefined, c: Ch, i: number): HTMLElement {
  const row = node ?? h('div', { class: 'row', role: 'option' },
    h('span', { class: 'row-num' }),
    h('div', { class: 'logo' }),
    h('div', { class: 'row-text' }, h('div', { class: 'row-name' }), h('div', { class: 'row-sub' })),
    h('span', { class: 'row-tag', text: 'http', hidden: true }),
    h('button', { class: 'star', type: 'button', tabindex: '-1' }, icon('star')));
  const [num, logo, text, tag, star] = Array.from(row.children) as HTMLElement[];
  const inGroup = S.view.kind === 'group';
  const key = `${c.url}|${inGroup}`;
  if (row.dataset.key !== key) {
    row.dataset.key = key;
    (text.firstElementChild as HTMLElement).textContent = c.name;
    (text.lastElementChild as HTMLElement).textContent = inGroup ? (c.tvgId ?? '') : c.group;
  }
  const blocked = needsProxy(c);
  row.classList.toggle('needs-proxy', blocked);
  tag.hidden = !blocked;
  row.title = !blocked ? c.name
    : `${c.name}\nPlain http, which browsers block on this https page. ${httpsVersion(c.url) ? 'Tuner will try https instead.' : 'Run Tuner with its proxy to watch it.'}`;
  setLogo(logo, c.name, c.logo, prefs.logos);
  const playing = S.playing === c;
  if (playing) { if (!num.firstElementChild) num.replaceChildren(eq()); }
  else if (num.firstElementChild || num.textContent !== String(c.n)) num.textContent = String(c.n);
  const fav = S.favs.has(c.url);
  row.classList.toggle('sel', i === S.sel);
  row.classList.toggle('playing', playing);
  row.setAttribute('aria-selected', String(i === S.sel));
  star.classList.toggle('on', fav);
  star.setAttribute('aria-label', fav ? 'Remove from favorites' : 'Add to favorites');
  return row;
}

function renderSidebar(): void {
  el.playlistName.textContent = S.active?.name ?? 'None';
  renderNavCounts();
  renderGroups();
}

function renderNavCounts(): void {
  el.countAll.textContent = S.channels.length ? fmt(S.channels.length) : '';
  el.countFav.textContent = S.favs.size ? fmt(S.favs.size) : '';
  el.countRecent.textContent = S.recents.length ? fmt(S.recents.length) : '';
}

function renderGroups(): void {
  const f = norm(el.groupFilter.value.trim());
  el.groupFilter.hidden = S.groups.length < 12;
  const frag = document.createDocumentFragment();
  for (const g of S.groups) {
    if (f && !norm(g.name).includes(f)) continue;
    frag.append(h('button', { class: 'group', type: 'button', 'data-group': g.name, title: g.name },
      h('span', { text: g.name }), h('span', { class: 'count', text: fmt(g.count) })));
  }
  el.groups.replaceChildren(frag);
  renderNavState();
}

function renderNavState(): void {
  for (const b of el.nav.querySelectorAll<HTMLElement>('[data-view]')) b.classList.toggle('on', b.dataset.view === S.view.kind);
  const name = S.view.kind === 'group' ? S.view.name : null;
  for (const b of el.groups.querySelectorAll<HTMLElement>('.group')) b.classList.toggle('on', b.dataset.group === name);
}

function renderListMeta(): void {
  const v = S.view;
  const base = v.kind === 'group' ? v.name : v.kind === 'fav' ? 'Favorites' : v.kind === 'recent' ? 'Recently watched' : 'All channels';
  el.listTitle.textContent = S.query ? `“${S.query}” in ${base}` : base;
  if (S.query && v.kind !== 'all') {
    el.listCount.replaceChildren(h('button', { type: 'button', text: 'Search all', onclick: () => { S.view = { kind: 'all' }; applyView(); } }));
  } else {
    el.listCount.textContent = S.active ? fmt(S.visible.length) : '';
  }
  el.httpToggle.hidden = !S.httpCount;
  if (S.httpCount) {
    el.httpToggle.textContent = `${prefs.hideHttp ? 'Show' : 'Hide'} ${fmt(S.httpCount)} http`;
    el.httpToggle.setAttribute('aria-pressed', String(prefs.hideHttp));
    el.httpToggle.title = `${plural(S.httpCount, 'channel')} in this playlist use plain http, which browsers block on an https page without Tuner's proxy.`;
  }
  const empty = !!S.active && !S.visible.length;
  el.listEmpty.hidden = !empty;
  el.list.hidden = empty;
  if (empty) {
    const [ic, msg] = S.query ? ['search', `Nothing matches “${S.query}”.`]
      : v.kind === 'fav' ? ['star', 'No favorites yet. Tap ☆ on a channel or press S while watching.']
      : v.kind === 'recent' ? ['clock', 'Channels you watch will show up here.']
      : ['tv', 'This playlist has no channels.'];
    el.listEmpty.replaceChildren(icon(ic), h('div', { text: msg }));
  }
}

const resLabel = (px: number) => (px >= 2000 ? '4K' : px >= 1400 ? '1440p' : px ? `${px}p` : '');

function renderNow(): void {
  const c = S.playing;
  el.nowFav.hidden = !c;
  if (!c) {
    el.nowName.textContent = S.active ? 'Nothing playing' : 'No playlist yet';
    el.nowSub.textContent = S.active ? 'Pick a channel to start watching' : 'Add a playlist to begin';
    el.nowLogo.dataset.src = '';
    el.nowLogo.replaceChildren(icon('tv'));
    el.nowTags.replaceChildren();
    return;
  }
  el.nowName.textContent = c.name;
  el.nowSub.textContent = `${c.n} · ${c.group}`;
  setLogo(el.nowLogo, c.name, c.logo, prefs.logos);
  const fav = S.favs.has(c.url);
  el.nowFav.classList.toggle('on', fav);
  el.nowFav.setAttribute('aria-label', fav ? 'Remove from favorites' : 'Add to favorites');
  el.nowFav.setAttribute('aria-pressed', String(fav));
}

function renderInfo(): void {
  const i = S.info;
  const tags: HTMLElement[] = [];
  if (i) {
    const r = resLabel(i.height);
    if (r) tags.push(h('span', { class: `tag ${i.height >= 1080 ? 'hi' : ''}`, text: r }));
    tags.push(h('span', { class: 'tag', text: i.engine === 'hls' ? 'HLS' : i.engine === 'mpegts' ? 'MPEG-TS' : 'Direct' }));
    if (i.bitrate) tags.push(h('span', { class: 'tag', text: `${(i.bitrate / 1e6).toFixed(1)} Mbps` }));
    if (player.source?.proxied) tags.push(h('span', { class: 'tag', text: 'Proxy' }));
    if (player.upgraded) tags.push(h('span', { class: 'tag', text: 'HTTPS', title: 'A plain-http channel, played over https' }));
  }
  el.nowTags.replaceChildren(...tags);
  el.liveBadge.hidden = !i?.live;
  el.seek.hidden = el.time.hidden = !i || i.live;
  const multi = !!i && i.levels.length > 1;
  el.quality.hidden = !multi;
  if (multi) {
    const cur = i.levels[i.level];
    el.qualityLabel.textContent = i.auto ? `Auto${cur ? ` · ${resLabel(cur.height)}` : ''}` : resLabel(cur?.height ?? 0) || 'Manual';
  } else {
    el.qualityMenu.hidden = true;
  }
}

function renderQualityMenu(): void {
  const i = S.info;
  if (!i) return;
  const item = (label: string, sub: string, idx: number, on: boolean) =>
    h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(on), class: on ? 'on' : '',
      onclick: () => { player.setLevel(idx); el.qualityMenu.hidden = true; } }, h('span', { text: label }), h('small', { text: sub }));
  const levels = i.levels.map((l, idx) => ({ ...l, idx })).sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
  el.qualityMenu.replaceChildren(
    item('Auto', '', -1, i.auto),
    ...levels.map((l) => item(resLabel(l.height) || `Level ${l.idx + 1}`, l.bitrate ? `${(l.bitrate / 1e6).toFixed(1)} Mbps` : '', l.idx, !i.auto && i.level === l.idx)),
  );
}

function renderStatus(): void {
  const s = S.status;
  const o = el.overlay;
  o.replaceChildren();
  switch (s.kind) {
    case 'idle': {
      if (!S.active) break;
      const resume = S.visible[S.sel];
      o.append(icon('tv', 'o-icon'),
        h('div', { class: 'o-title', text: resume ? resume.name : 'Pick a channel' }),
        h('div', { class: 'o-text', text: resume ? 'Press Enter to start watching.' : 'Choose a channel from the list, or press / to search.' }));
      if (resume) o.append(h('div', { class: 'o-actions' }, h('button', { class: 'btn-primary', type: 'button', onclick: () => play(resume) }, icon('play'), 'Play')));
      break;
    }
    case 'loading':
      o.append(h('div', { class: 'spinner' }));
      if (s.text) o.append(h('div', { class: 'o-text', text: s.text }));
      break;
    case 'blocked':
      o.append(h('button', { class: 'big-play', type: 'button', 'aria-label': 'Play', onclick: () => { void el.video.play().catch(() => {}); } }, icon('play')));
      break;
    case 'error':
      o.append(icon('alert', 'o-icon err'), h('div', { class: 'o-title', text: s.title }), h('div', { class: 'o-text', text: s.detail }),
        h('div', { class: 'o-actions' }, h('button', { class: 'btn-secondary', type: 'button', onclick: () => player.retry() }, icon('refresh'), 'Try again')));
      break;
    case 'playing':
      break;
  }
}

let osdTimer = 0;
function showOsd(c: Ch): void {
  const logo = h('div', { class: 'logo' });
  setLogo(logo, c.name, c.logo, prefs.logos);
  el.osd.replaceChildren(logo, h('div', { class: 'osd-text' }, h('div', { class: 'osd-num', text: String(c.n) }), h('div', { class: 'osd-name', text: c.name })));
  el.osd.classList.add('on');
  clearTimeout(osdTimer);
  osdTimer = window.setTimeout(() => el.osd.classList.remove('on'), 2800);
}

let digits = '';
let digitTimer = 0;
function typeDigit(d: string): void {
  digits = (digits + d).slice(-5);
  el.zap.textContent = digits;
  el.zap.hidden = false;
  clearTimeout(digitTimer);
  digitTimer = window.setTimeout(() => {
    const n = Number(digits);
    digits = '';
    el.zap.hidden = true;
    const c = S.channels.find((x) => x.n === n);
    if (!c) { toast(`No channel ${n}`, 'err'); return; }
    play(c);
    const i = S.visible.indexOf(c);
    if (i >= 0) select(i, true);
  }, 1100);
}

function syncVolume(): void {
  const v = el.video.muted ? 0 : el.video.volume;
  el.volume.value = String(v);
  el.volume.style.setProperty('--p', `${v * 100}%`);
  setIcon(el.btnMute, v === 0 ? 'mute' : 'volume');
  el.btnMute.setAttribute('aria-label', v === 0 ? 'Unmute' : 'Mute');
}

/* ---------------- Channel logos ---------------- */

// Logos load straight from the playlist's image servers, which see your IP address, so they're
// off until you turn them on. One setting, with a switch in Settings and in each add-playlist form.
const logoSwitches: HTMLInputElement[] = [];

function logoSwitch(input: HTMLInputElement): HTMLInputElement {
  input.checked = prefs.logos;
  input.addEventListener('change', () => setLogos(input.checked));
  logoSwitches.push(input);
  return input;
}

function setLogos(on: boolean): void {
  prefs.logos = on;
  savePrefs();
  for (const s of logoSwitches) s.checked = on;
  list.refresh();
  renderNow();
}

/* ---------------- Add-playlist form ---------------- */

function buildAddForm(host: HTMLElement, onDone: () => void): void {
  type Tab = 'url' | 'file' | 'xtream';
  let tab: Tab = 'url';
  let file: File | null = null;

  const field = (label: string, input: HTMLElement) => h('label', { class: 'field' }, h('span', { text: label }), input);
  const url = h('input', { class: 'input', type: 'url', placeholder: 'https://provider.example/playlist.m3u', autocomplete: 'off', spellcheck: 'false' });
  const name = h('input', { class: 'input', type: 'text', placeholder: 'Optional', maxlength: 80, autocomplete: 'off' });
  const fileInput = h('input', { type: 'file', accept: '.m3u,.m3u8,audio/x-mpegurl,application/vnd.apple.mpegurl,text/plain', hidden: true });
  const dropLabel = h('div', {});
  const resetDrop = () => dropLabel.replaceChildren(h('b', { text: 'Choose a file' }), ' or drop it here');
  resetDrop();
  const drop = h('div', { class: 'drop', role: 'button', tabindex: 0 }, icon('file'), dropLabel, h('div', { class: 'form-hint', text: '.m3u or .m3u8, up to 200 MB' }));
  const server = h('input', { class: 'input', type: 'text', placeholder: 'http://provider.example:8080', autocomplete: 'off', spellcheck: 'false' });
  const user = h('input', { class: 'input', type: 'text', autocomplete: 'username', spellcheck: 'false' });
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'current-password' });
  const output = h('select', { class: 'select' }, h('option', { value: 'm3u8', text: 'HLS (recommended)' }), h('option', { value: 'ts', text: 'MPEG-TS' }));
  const logosHint = `logos-hint-${uid()}`;
  const logos = logoSwitch(h('input', { type: 'checkbox', 'aria-describedby': logosHint }));
  const logosRow = h('label', { class: 'form-switch' },
    h('span', {}, h('span', { class: 'form-switch-name', text: 'Load channel logos' }),
      h('span', { class: 'form-hint', id: logosHint, text: "Fetched from the playlist's image servers, which see your IP address. Applies to all playlists." })),
    h('span', { class: 'switch' }, logos, h('span', {})));

  const panes: Record<Tab, HTMLElement> = {
    url: h('div', { class: 'fields' }, field('Playlist URL', url)),
    file: h('div', { class: 'fields', hidden: true }, drop, fileInput),
    xtream: h('div', { class: 'fields', hidden: true }, field('Server', server),
      h('div', { class: 'field-row' }, field('Username', user), field('Password', pass)), field('Stream format', output)),
  };
  const tabBtn = (t: Tab, label: string, ic: string) =>
    h('button', { type: 'button', role: 'tab', 'data-tab': t, class: t === tab ? 'on' : '', 'aria-selected': String(t === tab) }, icon(ic), label);
  const tabs = h('div', { class: 'tabs', role: 'tablist' }, tabBtn('url', 'URL', 'link'), tabBtn('file', 'File', 'file'), tabBtn('xtream', 'Xtream', 'server'));
  const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const label = h('span', { text: 'Add playlist' });
  const submit = h('button', { class: 'btn-primary', type: 'submit' }, label);
  const sample = h('button', { class: 'link', type: 'button', text: 'Try free public channels' });
  const form = h('form', { novalidate: true }, tabs, panes.url, panes.file, panes.xtream,
    h('div', { class: 'fields mt' }, field('Name', name), logosRow), err, h('div', { class: 'form-foot' }, sample, submit));
  host.replaceChildren(form);

  const setTab = (t: Tab) => {
    tab = t;
    for (const b of tabs.querySelectorAll<HTMLElement>('[data-tab]')) {
      b.classList.toggle('on', b.dataset.tab === t);
      b.setAttribute('aria-selected', String(b.dataset.tab === t));
    }
    for (const [k, p] of Object.entries(panes)) p.hidden = k !== t;
    sample.style.visibility = t === 'url' ? 'visible' : 'hidden';
    err.hidden = true;
  };
  tabs.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-tab]');
    if (b) setTab(b.dataset.tab as Tab);
  });
  sample.addEventListener('click', () => { setTab('url'); url.value = SAMPLE.url; name.value ||= SAMPLE.name; url.focus(); });

  const setFile = (f: File | undefined) => {
    if (!f) return;
    file = f;
    dropLabel.replaceChildren(h('b', { text: f.name }), ` · ${(f.size / 1048576).toFixed(1)} MB`);
    name.placeholder = f.name.replace(/\.[^.]+$/, '');
  };
  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); setFile(e.dataTransfer?.files[0]); });
  fileInput.addEventListener('change', () => setFile(fileInput.files?.[0]));

  const busy = (on: boolean, text = 'Add playlist') => {
    submit.disabled = on;
    label.textContent = text;
    submit.replaceChildren(...(on ? [h('span', { class: 'spinner' })] : []), label);
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    busy(true, 'Loading…');
    const progress = (b: number) => { label.textContent = `Loading… ${(b / 1048576).toFixed(1)} MB`; };
    try {
      let text: string;
      let local = false;
      let media = false;
      let source: Source;
      let fallbackName: string;
      let base: string | undefined;
      if (tab === 'url') {
        const u = safeHttpUrl(url.value);
        if (!u) throw new Error('Enter a playlist URL starting with http:// or https://');
        ({ text, local, media } = await fetchText(u, prefs.proxy, progress));
        source = { kind: 'url', url: u };
        base = u;
        fallbackName = new URL(u).hostname;
      } else if (tab === 'file') {
        if (!file) throw new Error('Choose a playlist file first.');
        if (file.size > MAX_FILE) throw new Error('That file is larger than 200 MB.');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (sniffHead(bytes.subarray(0, SNIFF_BYTES))) throw new Error("That file isn't a playlist. Choose an .m3u or .m3u8 file.");
        text = new TextDecoder(textEncoding(bytes)).decode(bytes);
        source = { kind: 'file', fileName: file.name.slice(0, 200) };
        fallbackName = file.name.replace(/\.[^.]+$/, '');
      } else {
        const s: Xtream = { kind: 'xtream', server: normalizeServer(server.value) ?? '', username: user.value.trim(), password: pass.value, output: output.value === 'ts' ? 'ts' : 'm3u8' };
        if (!s.server) throw new Error('Enter the server address, e.g. http://provider.example:8080');
        if (!s.username || !s.password) throw new Error('Enter your username and password.');
        base = xtreamUrl(s);
        ({ text, local, media } = await fetchText(base, prefs.proxy, progress));
        if (media) throw new Error('The server sent a video instead of a channel list. Check the server address.');
        source = s;
        fallbackName = new URL(s.server).hostname;
      }
      busy(true, 'Reading channels…');
      await new Promise((r) => setTimeout(r, 0));
      // A video or stream address pasted as a playlist becomes a playlist of one.
      const { channels, skipped } = media && base ? singleStream(base) : parseM3U(text, base);
      if (!channels.length) {
        throw new Error(/#EXT(M3U|INF)/.test(text.slice(0, 4096)) ? 'That playlist has no playable http(s) channels.' : "That doesn't look like an M3U playlist.");
      }
      const now = Date.now();
      const meta: PlaylistMeta = { id: uid(), name: name.value.trim().slice(0, 80) || fallbackName, source, count: channels.length, createdAt: now, updatedAt: now, allowLocal: local };
      await store.savePlaylist(meta, channels);
      S.playlists.push(meta);
      form.reset();
      logos.checked = prefs.logos;
      file = null;
      resetDrop();
      name.placeholder = 'Optional';
      await activate(meta.id);
      const http = S.httpCount ? ` · ${fmt(S.httpCount)} plain http, which need the proxy here` : '';
      toast(`Added ${plural(channels.length, 'channel')}${skipped ? ` · skipped ${fmt(skipped)} unsupported` : ''}${http}`);
      onDone();
    } catch (x) {
      err.textContent = x instanceof Error ? x.message : String(x);
      err.hidden = false;
    } finally {
      busy(false);
    }
  });
}

/* ---------------- Settings dialog ---------------- */

function sourceUrl(s: Source): string {
  if (s.kind === 'url') return s.url;
  if (s.kind === 'xtream') return xtreamUrl(s);
  throw new Error('File playlists can’t be refreshed. Add the file again instead.');
}

async function refreshPlaylist(p: PlaylistMeta, btn: HTMLElement): Promise<void> {
  btn.classList.add('busy');
  try {
    const u = sourceUrl(p.source);
    const { text, local, media } = await fetchText(u, prefs.proxy);
    const { channels } = media && p.source.kind === 'url' ? singleStream(u) : parseM3U(text, u);
    if (!channels.length) throw new Error('The refreshed playlist is empty.');
    const now = S.playlists.find((x) => x.id === p.id); // it may have changed, or been deleted, while loading
    if (!now) return;
    const meta: PlaylistMeta = { ...now, count: channels.length, updatedAt: Date.now(), allowLocal: now.localChosen ? now.allowLocal : now.allowLocal || local };
    await store.savePlaylist(meta, channels);
    S.playlists = S.playlists.map((x) => (x.id === p.id ? meta : x));
    if (S.active?.id === p.id) await activate(p.id);
    toast(`Updated ${meta.name}: ${plural(channels.length, 'channel')}`);
  } catch (x) {
    toast(x instanceof Error ? x.message : 'Refresh failed', 'err');
  } finally {
    btn.classList.remove('busy');
    renderPlaylists();
  }
}

async function removePlaylist(p: PlaylistMeta): Promise<void> {
  await store.deletePlaylist(p.id);
  S.playlists = S.playlists.filter((x) => x.id !== p.id);
  if (S.active?.id === p.id) {
    if (S.playlists.length) await activate(S.playlists[0].id);
    else resetToWelcome();
  }
  renderPlaylists();
  toast(`Removed ${p.name}`);
}

function resetToWelcome(): void {
  player.stop();
  Object.assign(S, { active: null, channels: [], byUrl: new Map(), groups: [], visible: [], sel: -1, playing: null, favs: new Set(), recents: [] });
  el.player.classList.remove('has-src');
  list.setItems([]);
  renderSidebar();
  renderListMeta();
  renderNow();
  el.settings.close();
  showWelcome();
}

function armed(btn: HTMLElement, action: () => void): void {
  if (btn.classList.contains('armed')) { btn.classList.remove('armed'); action(); return; }
  btn.classList.add('armed');
  const prev = btn.title;
  btn.title = 'Click again to confirm';
  setTimeout(() => { btn.classList.remove('armed'); btn.title = prev; }, 3000);
}

async function setAllowLocal(p: PlaylistMeta, on: boolean): Promise<void> {
  const meta: PlaylistMeta = { ...p, allowLocal: on, localChosen: true };
  await store.saveMeta(meta);
  S.playlists = S.playlists.map((x) => (x.id === p.id ? meta : x));
  if (S.active?.id === p.id) await activate(p.id); // reloads logos under the new rule
  renderPlaylists();
  toast(on ? `${p.name} may now play channels on your local network` : `${p.name} is limited to internet channels`);
}

function renderPlaylists(): void {
  el.playlistList.replaceChildren(...S.playlists.map((p) => {
    const kind = p.source.kind === 'xtream' ? 'Xtream' : p.source.kind === 'file' ? 'File' : 'URL';
    const refresh = p.source.kind === 'file' ? null : h('button', { class: 'ghost', type: 'button', title: 'Refresh', 'aria-label': `Refresh ${p.name}` }, icon('refresh'));
    const lan = h('button', {
      class: `ghost lan ${p.allowLocal ? 'on' : ''}`, type: 'button', 'aria-pressed': String(!!p.allowLocal),
      title: p.allowLocal ? 'Local network allowed. Click to limit this playlist to internet channels.' : 'Allow channels on this computer or your local network. Only do this for playlists you trust.',
      'aria-label': `Allow local network for ${p.name}`,
    }, icon('server'));
    const del = h('button', { class: 'ghost', type: 'button', title: 'Delete', 'aria-label': `Delete ${p.name}` }, icon('trash'));
    const row = h('div', { class: `pl ${p.id === S.active?.id ? 'on' : ''}`, role: 'button', tabindex: 0 },
      h('span', { class: 'pl-dot' }),
      h('div', { class: 'pl-text' }, h('div', { class: 'pl-name', text: p.name }),
        h('div', { class: 'pl-meta', text: `${plural(p.count, 'channel')} · ${kind}${p.allowLocal ? ' · local network' : ''} · updated ${timeAgo(p.updatedAt)}` })),
      lan, refresh, del);
    row.addEventListener('click', (e) => {
      const b = (e.target as Element).closest('button');
      if (refresh && b === refresh) { void refreshPlaylist(p, refresh); return; }
      if (b === del) { armed(del, () => void removePlaylist(p)); return; }
      if (b === lan) { void setAllowLocal(p, !p.allowLocal); return; }
      el.settings.close();
      if (p.id !== S.active?.id) void activate(p.id);
    });
    row.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === row) { e.preventDefault(); row.click(); } });
    return row;
  }));
}

function renderProxySetting(): void {
  const ok = proxyAvailable();
  el.prefProxy.checked = prefs.proxy && ok;
  el.prefProxy.disabled = !ok;
  el.proxyDesc.replaceChildren(h('span', { class: `dot ${ok ? 'ok' : ''}` }),
    ...(ok ? ['Running. Most IPTV providers need it for browser playback.']
    : proxyLocked() ? ['Locked. ', h('button', { class: 'link', type: 'button', text: 'Enter the access key', onclick: openUnlock })] : ['Not available on this site. Run Tuner on your computer with ', h('code', { text: 'npm run serve' }), ' to use it.']));
}

function openUnlock(): void {
  el.unlockError.hidden = true;
  el.unlock.showModal();
  el.unlockKey.focus();
}

async function unlock(): Promise<void> {
  const key = el.unlockKey.value.trim();
  if (!key) return;
  el.unlockBtn.disabled = true;
  const state = await detectProxy(key);
  el.unlockBtn.disabled = false;
  if (state !== 'ready') {
    el.unlockError.textContent = state === 'locked' ? "That key isn't right." : state === 'throttled' ? 'Too many wrong keys. Try again in a minute.' : "Tuner's server isn't responding.";
    el.unlockError.hidden = false;
    return;
  }
  store.setJSON('key', key);
  el.unlockKey.value = '';
  el.unlock.close();
  renderProxySetting();
  recountHttp(); // plain-http channels play through the proxy
  applyView(false);
  toast('Proxy unlocked on this device');
}

function openSettings(): void {
  renderPlaylists();
  renderProxySetting();
  el.settingsForm.hidden = true;
  el.showAdd.hidden = false;
  el.app.classList.remove('drawer');
  el.settings.showModal();
}

let welcomeBuilt = false;
function showWelcome(): void {
  if (!welcomeBuilt) { buildAddForm(el.welcomeForm, () => { el.welcome.hidden = true; }); welcomeBuilt = true; }
  el.welcome.hidden = false;
}

/* ---------------- Events ---------------- */

player.onStatus = (s) => {
  S.status = s;
  renderStatus();
  if (s.kind === 'playing' && player.upgraded && S.playing) learnHttps(S.playing);
};
el.httpToggle.addEventListener('click', () => {
  prefs.hideHttp = !prefs.hideHttp;
  savePrefs();
  applyView(false);
});
player.onInfo = (i) => {
  S.info = i;
  renderInfo();
};

el.list.addEventListener('click', (e) => {
  const t = e.target as Element;
  const row = t.closest<HTMLElement>('.row');
  const c = row ? S.visible[Number(row.dataset.index)] : undefined;
  if (!c) return;
  if (t.closest('.star')) { toggleFav(c); return; }
  S.sel = Number(row?.dataset.index);
  play(c);
});

el.nav.addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLElement>('[data-view]');
  if (b) setView({ kind: b.dataset.view as 'all' | 'fav' | 'recent' });
});
el.groups.addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLElement>('.group');
  if (b?.dataset.group !== undefined) setView({ kind: 'group', name: b.dataset.group });
});
el.groupFilter.addEventListener('input', renderGroups);

let searchTimer = 0;
el.search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => setQuery(el.search.value), 60);
});
el.search.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); if (S.query !== el.search.value) setQuery(el.search.value); playSelected(); }
  else if (e.key === 'Escape') {
    e.preventDefault();
    if (el.search.value) { el.search.value = ''; setQuery(''); } else el.search.blur();
  }
});

const v = el.video;
v.addEventListener('play', () => { setIcon(el.btnPlay, 'pause'); el.btnPlay.setAttribute('aria-label', 'Pause'); el.player.classList.add('playing'); });
v.addEventListener('pause', () => { setIcon(el.btnPlay, 'play'); el.btnPlay.setAttribute('aria-label', 'Play'); el.player.classList.remove('playing'); });
v.addEventListener('volumechange', () => { prefs.volume = v.volume; prefs.muted = v.muted; savePrefs(); syncVolume(); });
v.addEventListener('timeupdate', () => {
  if (!S.info || S.info.live || !Number.isFinite(v.duration)) return;
  el.seek.max = String(v.duration);
  el.seek.value = String(v.currentTime);
  el.seek.style.setProperty('--p', `${(v.currentTime / v.duration) * 100}%`);
  el.time.textContent = `${clock(v.currentTime)} / ${clock(v.duration)}`;
});
v.addEventListener('click', (e) => {
  if ((e as PointerEvent).pointerType === 'touch') { pokeUI(); return; }
  togglePlay();
});
v.addEventListener('dblclick', toggleFullscreen);

el.btnPlay.addEventListener('click', togglePlay);
el.btnMute.addEventListener('click', toggleMute);
el.volume.addEventListener('input', () => { const x = Number(el.volume.value); v.volume = x; v.muted = x === 0; });
el.seek.addEventListener('input', () => { v.currentTime = Number(el.seek.value); });
el.btnFs.addEventListener('click', toggleFullscreen);
el.btnPip.addEventListener('click', togglePip);
el.btnTheater.addEventListener('click', toggleTheater);
el.btnQuality.addEventListener('click', (e) => {
  e.stopPropagation();
  renderQualityMenu();
  el.qualityMenu.hidden = !el.qualityMenu.hidden;
});
document.addEventListener('click', (e) => {
  if (!el.qualityMenu.hidden && !(e.target as Element).closest('#quality')) el.qualityMenu.hidden = true;
});
document.addEventListener('fullscreenchange', () => {
  const fs = !!document.fullscreenElement;
  setIcon(el.btnFs, fs ? 'shrink' : 'expand');
  el.btnFs.setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Fullscreen');
});
el.nowFav.addEventListener('click', () => { if (S.playing) toggleFav(S.playing); });

let uiTimer = 0;
function pokeUI(): void {
  el.player.classList.add('ui');
  clearTimeout(uiTimer);
  uiTimer = window.setTimeout(() => el.player.classList.remove('ui'), 2600);
}
el.player.addEventListener('pointermove', pokeUI);
el.player.addEventListener('pointerleave', () => el.player.classList.remove('ui'));

$('playlistSwitch').addEventListener('click', openSettings);
$('openSettings').addEventListener('click', openSettings);
$('openHelp').addEventListener('click', () => el.help.showModal());
$('menuBtn').addEventListener('click', () => el.app.classList.add('drawer'));
$('scrim').addEventListener('click', () => el.app.classList.remove('drawer'));
el.showAdd.addEventListener('click', () => {
  el.showAdd.hidden = true;
  el.settingsForm.hidden = false;
  el.settingsForm.querySelector<HTMLInputElement>('input.input')?.focus();
});
el.prefProxy.addEventListener('change', () => {
  prefs.proxy = el.prefProxy.checked;
  savePrefs();
  recountHttp(); // with the proxy, plain-http channels play again
  applyView(false);
  if (S.playing && player.source) play(S.playing);
});
el.eraseAll.addEventListener('click', () => armed(el.eraseAll, () => {
  player.stop();
  store.eraseAll().then(() => location.reload(), () => toast("Couldn't erase the data. Try clearing this site's data in your browser.", 'err'));
}));
store.onErased(() => location.reload());
el.unlockForm.addEventListener('submit', (e) => { e.preventDefault(); void unlock(); });
for (const d of [el.settings, el.help, el.unlock]) {
  d.addEventListener('click', (e) => {
    if (e.target === d || (e.target as Element).closest('[data-close]')) d.close();
  });
}

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || !el.welcome.hidden) return;
  const t = e.target as HTMLElement;
  if (t.matches('input, select, textarea')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); el.search.focus(); el.search.select(); }
    return;
  }
  const onButton = !!t.closest('button, [role=button]');
  const fs = !!document.fullscreenElement;
  let handled = true;
  switch (e.key) {
    case '/': el.search.focus(); el.search.select(); break;
    case 'ArrowDown': if (fs) zap(1); else moveSel(1); break;
    case 'ArrowUp': if (fs) zap(-1); else moveSel(-1); break;
    case 'PageDown': zap(1); break;
    case 'PageUp': zap(-1); break;
    case 'Enter': if (onButton) handled = false; else playSelected(); break;
    case ' ': if (onButton) handled = false; else togglePlay(); break;
    case 'k': case 'K': togglePlay(); break;
    case 'm': case 'M': toggleMute(); break;
    case 'f': case 'F': toggleFullscreen(); break;
    case 't': case 'T': toggleTheater(); break;
    case 'p': case 'P': togglePip(); break;
    case 's': case 'S': if (S.playing) toggleFav(S.playing); break;
    case '?': el.help.showModal(); break;
    case 'Escape':
      if (el.app.classList.contains('drawer')) el.app.classList.remove('drawer');
      else if (prefs.theater && !fs) toggleTheater();
      else handled = false;
      break;
    default:
      if (/^[0-9]$/.test(e.key) && S.channels.length) typeDigit(e.key); else handled = false;
  }
  if (handled) e.preventDefault();
});

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('nexttrack', () => zap(1));
    navigator.mediaSession.setActionHandler('previoustrack', () => zap(-1));
  } catch { /* unsupported action */ }
}

/* ---------------- Boot ---------------- */

async function boot(): Promise<void> {
  el.app.classList.toggle('theater', prefs.theater);
  logoSwitch(el.prefLogos);
  el.btnPip.hidden = !document.pictureInPictureEnabled;
  v.volume = Math.min(1, Math.max(0, prefs.volume));
  v.muted = prefs.muted;
  syncVolume();
  buildAddForm(el.settingsForm, () => el.settings.close());
  const [proxy, metas] = await Promise.all([detectProxy(store.getJSON<string>('key', '')), store.listPlaylists().catch(() => [] as PlaylistMeta[])]);
  S.playlists = metas;
  renderProxySetting();
  renderNow();
  if (metas.length) await activate(metas.find((m) => m.id === prefs.activeId)?.id ?? metas[0].id);
  else { renderSidebar(); renderListMeta(); showWelcome(); }
  if (proxy === 'locked' || proxy === 'throttled') openUnlock();
}

boot().catch((e: unknown) => toast(e instanceof Error ? e.message : 'Something went wrong while starting.', 'err'));
