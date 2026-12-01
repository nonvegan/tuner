# Security

Tuner plays content from untrusted playlists and can run a stream proxy on your computer, so security reports are
very welcome.

## Reporting a problem

Please report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**. Don't open a public issue for security problems.

Include what you found, how to reproduce it (a playlist or stream that triggers it helps), and what an attacker
could do with it. You'll get a reply as soon as possible, and credit in the fix's release notes if you'd like it.

## What's in scope

- **The page:** anything that lets playlist or stream content run script, read data from another origin, or get
  around the Content-Security-Policy or Trusted Types.
- **The proxy (`server.mjs`):** anything that lets a website, a playlist, a stream, or a device that shouldn't have
  access use the proxy, reach addresses it refuses (this computer's local services, your private network, cloud
  metadata), or get a response treated as anything other than media.
- **The release workflow:** anything that would let someone other than the maintainer publish or deploy a release.

The protections Tuner aims for are listed under [Security & privacy](README.md#security--privacy) in the README.

## Out of scope

- Streams or channels that don't play. Please open a normal issue for those.
- Anyone who already controls your computer or your browser.
- Running the server behind a public reverse proxy, which the README warns against.
