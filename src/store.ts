// Local-only persistence: playlists in IndexedDB (they can be large),
// small preferences and favorites in localStorage. Nothing leaves the browser.

import type { Channel } from './m3u.ts';

export type Source =
  | { kind: 'url'; url: string }
  | { kind: 'file'; fileName: string }
  | { kind: 'xtream'; server: string; username: string; password: string; output: 'm3u8' | 'ts' };

export interface PlaylistMeta {
  id: string;
  name: string;
  source: Source;
  count: number;
  createdAt: number;
  updatedAt: number;
  /**
   * Its channels may point at this computer or the local network. Set when the
   * playlist itself was served from there, or when the user allows it; otherwise
   * the proxy treats its channels as internet content and refuses local addresses.
   */
  allowLocal?: boolean;
  /** You set allowLocal yourself, so refreshing the playlist doesn't change it. */
  localChosen?: boolean;
}

export interface Prefs {
  activeId?: string;
  proxy: boolean;
  logos: boolean;
  volume: number;
  muted: boolean;
  theater: boolean;
  /** Hide plain-http channels when this page can't play them (https page, no proxy). */
  hideHttp: boolean;
}

const DB_NAME = 'tuner';
const PREFIX = 'tuner:';
let dbp: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  return (dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('meta', { keyPath: 'id' });
      r.result.createObjectStore('channels');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
}

function result<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export async function listPlaylists(): Promise<PlaylistMeta[]> {
  const all = await result((await db()).transaction('meta').objectStore('meta').getAll() as IDBRequest<PlaylistMeta[]>);
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

export async function savePlaylist(meta: PlaylistMeta, channels: Channel[]): Promise<void> {
  const t = (await db()).transaction(['meta', 'channels'], 'readwrite');
  t.objectStore('meta').put(meta);
  t.objectStore('channels').put(channels, meta.id);
  await done(t);
}

export async function saveMeta(meta: PlaylistMeta): Promise<void> {
  const t = (await db()).transaction('meta', 'readwrite');
  t.objectStore('meta').put(meta);
  await done(t);
}

export async function loadChannels(id: string): Promise<Channel[]> {
  const r = (await db()).transaction('channels').objectStore('channels').get(id) as IDBRequest<Channel[] | undefined>;
  return (await result(r)) ?? [];
}

export async function deletePlaylist(id: string): Promise<void> {
  const t = (await db()).transaction(['meta', 'channels'], 'readwrite');
  t.objectStore('meta').delete(id);
  t.objectStore('channels').delete(id);
  await done(t);
  for (const k of ['fav', 'recent', 'last']) localStorage.removeItem(`${PREFIX}${k}:${id}`);
}

const tabs = new BroadcastChannel('tuner');

/**
 * Empties the database rather than deleting it: another open tab blocks a delete, and every later
 * open waits behind it. Then tells other tabs, which still hold the data and would save it again.
 */
export async function eraseAll(): Promise<void> {
  const t = (await db()).transaction(['meta', 'channels'], 'readwrite');
  t.objectStore('meta').clear();
  t.objectStore('channels').clear();
  await done(t);
  for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k);
  tabs.postMessage('erased');
}

/** Runs when another tab erased everything. */
export function onErased(fn: () => void): void {
  tabs.addEventListener('message', (e) => { if (e.data === 'erased') fn(); });
}

export function getJSON<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function setJSON(key: string, value: unknown): void {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* quota or disabled storage */ }
}
