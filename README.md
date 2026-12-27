<p align="center">
  <img src="docs/brand/logo.svg" width="96" height="96" alt="Tuner logo: a TV with a play button">
</p>

<h1 align="center">Tuner</h1>

<p align="center">
  <b>A fast, private IPTV player for the browser.</b><br>
  M3U playlists and Xtream Codes logins, live HLS and MPEG-TS, and nothing leaving your device.
</p>

<p align="center">
  <a href="https://github.com/nonvegan/tuner/releases/latest"><img src="https://img.shields.io/github/v/release/nonvegan/tuner?label=release&color=f5b53d" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/server-zero%20dependencies-4ade80" alt="The server has zero dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-9b9da6" alt="MIT license"></a>
</p>

<p align="center">
  <img src="docs/screenshots/player.png" alt="Tuner playing a live channel, with the channel list and groups beside it">
</p>

## Features

- **Your playlists, any size.** M3U/M3U8 from a URL or a file, or an Xtream Codes login. A 100,000-channel list
  stays smooth: the list is virtualized and search is instant and accent-insensitive.
- **Plays what IPTV actually sends.** HLS through hls.js, MPEG-TS and FLV through mpegts.js, and plain video files,
  with the format detected automatically. Live streams reconnect on their own after a drop.
- **Feels like a TV.** Groups, favorites and recents. Type a channel number to jump to it, page up and down to zap,
  and a channel banner shows what you switched to. There's also picture-in-picture, a theater mode and a quality picker.
- **Keyboard-first** (`/` to search, `?` for every shortcut), and it works on phones.
- **Private by design.** No accounts, no analytics, no third-party scripts or fonts. Playlists and logins stay in
  your browser.
- **A proxy you can trust.** The optional local server lets the browser play providers that block web players, and
  it's locked down so nothing else can use it ([details](#security--privacy)).

## Quick start

You need [Node.js](https://nodejs.org) 22.18 or newer.

```sh
git clone https://github.com/nonvegan/tuner.git && cd tuner
npm install
npm run serve       # builds, then opens the player at http://127.0.0.1:8917
```

Then add a playlist: paste its URL, drop in an `.m3u` file, or enter your Xtream server, username and password.
**Try free public channels** on the welcome screen loads the [iptv-org](https://github.com/iptv-org/iptv) list.

No Node? Each [release](https://github.com/nonvegan/tuner/releases/latest) is a ready-built archive. Unpack it and
run `node server.mjs`. No `npm install` needed.

## Two ways to run it

Most IPTV providers don't let web pages read their streams (they send no CORS headers), and most stream over plain
`http://`, which browsers block on `https://` pages. Tuner's small server gets around both by fetching streams for
the page.

| | **With the server** (`npm run serve`) | **As a static site** (`dist/` on any host) |
|---|---|---|
| Providers that block web players | ✅ Play | ❌ Can't play |
| Plain `http://` streams | ✅ Play | ❌ Blocked on an `https://` site |
| Custom User-Agent / Referer from the playlist | ✅ Sent | ❌ The browser decides |
| What the provider sees | The server's IP | Your browser's IP |
| Needs | Node.js on a computer you control | Any static host |

On a static site, Tuner marks plain-`http://` channels with an **http** tag and can hide them, explains why one can't
play, and tries the `https://` version of an address first when it might exist.

### On your TV or phone

```sh
HOST=0.0.0.0 npm run serve
```

Then open `http://<this computer's IP>:8917` on the other device and enter the access key the server printed when it
started. Each device remembers it. The key is new at every start, so to keep the same one, choose your own (8 characters
or more): `TUNER_KEY=<your key> HOST=0.0.0.0 npm run serve`.

In this mode the server only answers devices on private networks (your home network, Tailscale and other VPN ranges),
and it refuses to reach this computer's own services, whether by `localhost` or by its network address. The key travels
over plain `http`, so it keeps out other devices, not someone who can read your network's traffic. Don't put it behind a
public reverse proxy: every request would then look like it came from this computer.

Server options: `--port 8917` and `--host 127.0.0.1` (or `PORT` and `HOST`), `TUNER_KEY` to set the access key, and
`TUNER_UA` to change the default User-Agent sent to providers.

## Screenshots

| Add a playlist | Playlists and settings | On a phone |
|:---:|:---:|:---:|
| <img src="docs/screenshots/welcome.png" alt="Welcome screen with URL, File and Xtream tabs"> | <img src="docs/screenshots/playlists.png" alt="Playlists and settings sheet"> | <img src="docs/screenshots/mobile.png" alt="Tuner on a phone, playing a channel" width="220"> |

The channels in these screenshots are made up for the demo.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `/` or `Ctrl`/`⌘` `K` | Search |
| `↑` `↓`, `Enter` | Move through the list, play the selected channel (`↑` `↓` zap in fullscreen) |
| `PgUp` `PgDn` | Previous / next channel |
| `0`–`9` | Jump to a channel number |
| `Space` or `K` | Play / pause |
| `M` | Mute |
| `F` / `T` / `P` | Fullscreen / theater mode / picture-in-picture |
| `S` | Favorite the current channel |
| `?` | Show all shortcuts |

## Security & privacy

Playlists come from strangers on the internet, so Tuner treats everything in them as hostile.

**The page**
- Strict Content-Security-Policy: no inline scripts, no `eval`, no third-party scripts, fonts or CDNs. Everything is bundled.
- Channel names and groups only ever go into the page as text. `innerHTML` is never used. Only `http(s)` stream and
  logo addresses are accepted, and every string is length-capped.
- Trusted Types are enforced, so HTML and script-URL sinks refuse plain strings. The only exception is hls.js and
  mpegts.js starting their workers from same-origin `blob:` URLs.
- The video player is locked down. HLS content steering and interstitials are off, since both let a stream build
  addresses of its own. While proxying, the player may only load addresses the proxy signed.
- Channels and logos from an internet playlist can't point at your own network. The proxy enforces this on resolved
  IPs. Without the proxy, the player refuses local-looking addresses: private IPs, `localhost`, and `.local`/`.lan` names.
- Files that aren't playlists are recognized from their first bytes. A video pasted as a playlist becomes one channel
  instead of thousands of junk ones, and other binary files are refused.
- `Referrer-Policy: no-referrer` everywhere. Channel logos load from third-party servers that see your IP address, so
  they're off by default. Turn them on when adding a playlist or in settings.
- Playlists, favorites and Xtream logins stay in this browser (IndexedDB and localStorage). **Erase all data** in
  settings removes them.

**The server and proxy** (`server.mjs`, no dependencies)
- Listens on `127.0.0.1` only by default. When bound wider, it serves private-network clients only, and the proxy needs
  an access key. Wrong keys are limited to 10 a minute per device.
- Rejects any `Host` header that isn't `localhost` or an IP address, which blocks DNS-rebinding attacks.
- Rejects cross-site browser requests (`Sec-Fetch-Site`), so other websites can't use it through your browser.
- Every `/proxy` address is signed (HMAC with a random per-run secret) for exactly one URL and its options. The page
  gets them from `/api/sign`, sending the secret in a header. The secret never appears in an address, so streams
  can't read it, and changing any parameter breaks the signature.
- Fetches `http(s)` with `GET` only. Your cookies and login headers are never forwarded.
- Checks where it connects on the **resolved IP of every hop, including redirects**. It never connects to link-local
  addresses (where cloud metadata and credential services live), multicast, or reserved ranges, and IPv4 hidden
  inside IPv6 is unwrapped first. When reachable from other devices, it also refuses this computer's own addresses.
- Keeps internet content away from your network. Channels of a playlist that came from the internet, and every
  address or redirect served by an internet host, may only reach public addresses. So a stream can't steer the proxy
  at local services such as dev tools, admin panels or your router. Playlists served from your own network
  (TVHeadend, HDHomeRun, a home Xtream server) are trusted automatically, and any other playlist can be trusted with
  its local-network button in **Playlists & settings**.
- Relayed responses are sandboxed (`CSP: sandbox`, `nosniff`, `Content-Disposition: attachment`). Only media and
  plain-text types pass through, and only as the bare type. Anything else, including HTML, SVG, JS, CSS and
  comma-joined types like `video/mp4, text/javascript`, becomes `application/octet-stream`, so a malicious provider
  can't run script on Tuner's origin.
- Limits what a stream can cost it: playlist size and links are capped, and a server that goes silent is dropped.
- Never logs addresses, because IPTV addresses often contain logins.

Found a security problem? Please report it privately, as described in [SECURITY.md](SECURITY.md).

## Deploying to Cloudflare, behind a login

`wrangler.jsonc` serves `dist/` as a static site on `tuner.<you>.workers.dev`, and Cloudflare Access puts a login in
front of it. This is the static-site mode from the table above: there's no proxy. The build writes `dist/_headers`
from the same header list `server.mjs` uses, so Cloudflare sends `frame-ancestors 'none'` and the other headers a
`<meta>` tag can't set.

1. In the Cloudflare dashboard, open **Workers & Pages** once and pick your `workers.dev` subdomain. Pick a name
   that doesn't identify you: it's visible to every provider your browser contacts.
2. Create an API token from the **Edit Cloudflare Workers** template, limited to your account, and copy your
   **Account ID** from the Workers & Pages overview.
3. In your own terminal:
   ```sh
   gh secret set CLOUDFLARE_API_TOKEN       # paste the token when asked
   gh secret set CLOUDFLARE_ACCOUNT_ID      # paste the account ID
   gh variable set CLOUDFLARE_DEPLOY --body true
   ```
4. Release (below). The workflow's `deploy` job publishes the release.
5. Turn on the login: **Workers & Pages → tuner → Settings → Domains & Routes → workers.dev → Cloudflare Access**,
   for all traffic. Then open **Manage Cloudflare Access** and set the policy to *Allow*, *Include → Emails →* your
   address. Sign-in is a one-time code by email.
6. Open the site in a private window. You should see Cloudflare's sign-in page, not Tuner.

Until step 5 the site is public, but it only holds the app's code: playlists and logins stay in each browser. Run
logs of a public repo are public too, so the workflow keeps the account ID masked and your site's address out of
them. To deploy by hand instead: `npm run build && npx wrangler deploy`, after `npx wrangler login`.

## Releases

```sh
npm version patch           # or minor / major: bumps the version, commits and tags it
git push --follow-tags      # the tag starts .github/workflows/release.yml
```

The workflow checks that the tag matches `package.json`, runs the tests and the build, and uploads
`tuner-vX.Y.Z.tgz` plus `SHA256SUMS` to GitHub Releases. If Cloudflare is set up, the same archive is then deployed.
Tags with a suffix, like `v1.2.0-rc.1`, become pre-releases and aren't deployed. The job that runs dependencies'
code can't write anything, every action is pinned to a commit, and the archive is reproducible: rebuilding a tag
gives the same checksum.

```sh
gh release download -R nonvegan/tuner -p 'tuner-*.tgz' -p SHA256SUMS
sha256sum -c SHA256SUMS && tar -xzf tuner-*.tgz && cd tuner-v*/ && node server.mjs
```

## Development

```sh
npm run dev         # http://localhost:5917, hot reload, proxy included
npm test            # parser, file sniffing, network rules and proxy security tests
npm run check       # type check
npm start           # serve an existing build
```

| Path | What it is |
|---|---|
| `server.mjs` | The server: static files plus the stream proxy. No dependencies. |
| `src/main.ts` | The interface and app state |
| `src/player.ts` | Playback: picks hls.js, mpegts.js or the browser's player, reconnects, explains errors |
| `src/m3u.ts` | M3U parser and file sniffing |
| `src/net.ts` | Proxy client, playlist fetching, local-network and http/https rules |
| `src/store.ts` | Saved playlists and settings (IndexedDB and localStorage) |
| `src/tt.ts` | The Trusted Types policy |
| `vite.config.ts` | Build, plus the security policy for static hosting |
| `test/` | Tests, run with Node's built-in test runner |
| `public/icons/` | App icons for browsers, phones and installs |
| `docs/brand/` | The logo as SVG: on amber (`logo.svg`), on dark (`logo-dark.svg`), and the bare mark (`mark.svg`) |

## Limits

- Browsers can't decode some broadcast formats: HEVC in some browsers, MPEG-2 video, AC-3 and E-AC-3 audio. Those
  channels show an error.
- No DASH (`.mpd`), no DRM-protected channels, and no programme guide (EPG) yet.

## No content included

Tuner is a player only. It doesn't come with, host or link to any channels, apart from the optional sample list
from the public [iptv-org](https://github.com/iptv-org/iptv) project. Use it with playlists you're allowed to watch.

## License

[MIT](LICENSE). The app bundles [hls.js](https://github.com/video-dev/hls.js) and
[mpegts.js](https://github.com/xqq/mpegts.js) (Apache-2.0). Every build includes their licenses in `LICENSES.txt`,
served at `/LICENSES.txt`.
