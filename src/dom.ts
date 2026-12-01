// Tiny DOM helpers. Untrusted text only ever goes through textContent or
// attribute setters; innerHTML is never used anywhere in the app.

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, string | number | boolean | EventListener | null | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on')) { if (typeof v === 'function') el.addEventListener(k.slice(2), v); } // never inline handlers
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c != null && c !== false) el.append(typeof c === 'number' ? String(c) : c);
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
export function icon(name: string, cls = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', `icon ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function setIcon(el: Element, name: string): void {
  el.querySelector('use')?.setAttribute('href', `#i-${name}`);
}

export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
}

export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '·';
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

/** Fill a .logo box with the channel logo (no referrer, lazy) or its initials. */
export function setLogo(box: HTMLElement, name: string, url: string | undefined, show: boolean): void {
  if (box.dataset.src === (show && url ? url : `~${name}`)) return;
  box.replaceChildren();
  if (show && url) {
    box.dataset.src = url;
    const img = new Image();
    img.alt = '';
    img.decoding = 'async';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => { box.dataset.src = `~${name}`; box.replaceChildren(initials(name)); }, { once: true });
    img.src = url;
    box.append(img);
  } else {
    box.dataset.src = `~${name}`;
    box.textContent = initials(name);
  }
}

export const fmt = (n: number) => new Intl.NumberFormat().format(n);

/** "1 channel", "87,312 channels" */
export const plural = (n: number, word: string) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;

export function timeAgo(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  const units: [number, string][] = [[60, 'minute'], [3600, 'hour'], [86400, 'day'], [2592000, 'month']];
  let pick = units[0];
  for (const u of units) if (s >= u[0]) pick = u;
  const n = Math.floor(s / pick[0]);
  return `${n} ${pick[1]}${n === 1 ? '' : 's'} ago`;
}

export function clock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: 'ok' | 'err' = 'ok'): void {
  toastHost ??= $('toasts');
  const t = h('div', { class: `toast ${kind === 'err' ? 'err' : ''}`, text: msg });
  toastHost.append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 5000 : 3000);
}

export function uid(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
