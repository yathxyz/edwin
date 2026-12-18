# edwin-front's local mode: attached Edwin in your own browser

**Decision:** `edwin --web` (the package's `edwin-web-local`) starts or reuses the user's own edwind, as
`edwin --daemon` does. It then runs `edwin-front --local` in the foreground. That front listens on loopback only,
under a host name drawn at each start, and prints a link that works once. The served mode (`edwin-front --config`,
`services.edwind.front`) is unchanged. The two modes are chosen on the command line only. They share the target,
Host and Origin checks and the relay, but no credentials.

The model is Workbench's local launcher (`nix run github:yathxyz/workbench`, its `nix/local.py` and DESIGN §3.6).
It uses the same host-name scheme, the same holding of both loopback addresses and the same key-for-cookie exchange.

## What is at stake

Each `/edit` WebSocket is relayed to one connection on edwind's `edit.sock`. A frame on that socket can edit any
file the edwind user can and run Scheme as that user. Anyone who can open `/edit` therefore runs code as the user.
Every check below is about who can open it.

## The served mode's checks, and what each protects

`check()` in `server/front.mts` runs on every request and every upgrade, static files and 404s included:

| Check | Protects against |
| --- | --- |
| The TCP peer is `trustedProxy` (and, on NixOS, `IPAddressAllow` drops every other peer's packets) | Anyone who can reach the port directly, around the proxy. This includes other users of a shared host when the front listens on a shared address. |
| Exactly one proxy secret header, compared in constant time | Other processes on the proxy's address, such as other local users when the proxy is on loopback. Only the proxy holds the secret (a systemd credential). |
| Exactly one `Host`, the public origin's | DNS rebinding: a page on `evil.example` whose name is made to resolve to the front sends `Host: evil.example`. |
| `Origin` required and exact on an upgrade and on any method but GET and HEAD | Cross-site WebSocket hijacking and CSRF. The proxy's login cookie rides on a cross-site upgrade, so without this any web page could open `/edit` in the signed-in user's browser. |
| `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer` | Clickjacking and content sniffing. Paths are not leaked in a Referer. |

The served mode does not decide who the user is. The authenticating proxy does, and the front trusts any request
that carries the secret. Other browser tabs on other origins cannot read responses (same-origin policy) and cannot
open `/edit` (Origin). Tabs on the public origin itself are the editor.

## The local mode's checks

One user and one browser, on this machine, with no proxy:

| Check | How | Protects against | Test (`test/front-local.test.mts`) |
| --- | --- | --- | --- |
| Loopback only | Listens on `127.0.0.1` (or `::1` with `--listen [::1]:PORT`) on a free port. Any other address, `0.0.0.0` and `::` included, is refused at parse time and again in `startLocal`. A peer that is not loopback is refused as `source`. | The network. | `a non-loopback address is refused; so are proxy settings` |
| Both loopback addresses held | The other family is taken on the same port, or the start retries on a new free port. A host with no `::1` has that address for no one. | Another local user listening on `[::1]:PORT` while the front holds only `127.0.0.1:PORT`. The browser may try `::1` first for a `.localhost` name and would hand that user the key or the cookie. | `the link: ...` (one port), `::1 on the same port answers with the same checks` |
| A host name per start | `edwin-<32 hex>.localhost:PORT`. Browsers resolve `*.localhost` to loopback themselves. | Cookies are not isolated by port. A cookie for `127.0.0.1` would go to every server on `127.0.0.1`, including another user's. A cookie for this name goes only where this name is used, and nobody else learns it. | `the link: ...` |
| One-time key | 32 bytes from `crypto.randomBytes` (the OS RNG), 64 lowercase hex characters in the link's `key`. Both sides are hashed with SHA-256 before `timingSafeEqual`, so the comparison is constant-time and does not depend on length. The key is spent on first success. A wrong key does not spend it (guessing 256 bits is out of reach). GET only; `key` must be the only parameter. | Anyone but the terminal's reader signing in. A link copied from history, scrollback or a log after use. | `the key is exchanged once ...`, `a wrong, malformed, missing or smuggled key ...` |
| Session cookie | Success answers 303 to a clean `/` with `Set-Cookie: edwin-local=<64 hex>; Path=/; HttpOnly; SameSite=Strict`. That value is a second 32 random bytes, unrelated to the key. No `Domain` attribute, so the cookie is host-only. No `Max-Age`, so it ends with the browser session. The response is `no-store`. | The key staying in the address bar. Page script reading the session (HttpOnly). Cross-site requests and upgrades carrying it (SameSite=Strict). | `the key is exchanged once ...` |
| The cookie on everything | Every request but the exchange, assets and the upgrade included, needs exactly one `edwin-local` cookie equal to the session (hashed, constant-time); otherwise 401. | Other local users and programs that can connect to the port but have no cookie. | `without the session cookie nothing is served ...` |
| Host exact | `edwin-<hex>.localhost:PORT`. `127.0.0.1:PORT`, `localhost:PORT`, `[::1]:PORT`, another port, another `edwin-` name and rebound names are all refused (403). This is the served mode's `hostOrigin`. | DNS rebinding, and requests addressed to the bare address. | `Host and Origin are exact ...`, `the upgrade ...` |
| Origin exact | `http://edwin-<hex>.localhost:PORT`, required on the upgrade and on any method but GET and HEAD, and checked whenever present. This is also the served mode's `hostOrigin`. | Cross-site WebSocket hijacking and CSRF from other tabs, including pages on other loopback ports. | `Host and Origin are exact ...`, `the upgrade ...` |
| Nothing secret logged or passed on | The key, the session and the host name are made inside the process. They are never in argv, the environment or a file. The link is written once to stdout, the launching terminal; the log (stderr) carries events only. No browser is opened for you, so the link is never on an opener's command line, where `/proc` would show it to other users. | Other local users reading `ps`, `/proc/*/cmdline`, logs or a world-readable file. | `nothing secret is logged`, `edwin-front --local prints the link on stdout only ...` |
| No mixing | `--local` refuses `--config`, `--trusted-proxy`, `--proxy-secret-file` and `--public-origin`. The served `check()` never reads a cookie, and the served mode has no login route. Nothing in a request selects a mode. | A served front accepting a local session, or a local front quietly configured for the network. | `the served floor never takes the local cookie`, `a non-loopback address is refused; so are proxy settings` |

The page headers (`frame-ancestors 'none'` and the rest) are the served mode's, unchanged.

## Out of scope

- **Programs running as the same user.** They can read the user's files, the browser profile with its cookie,
  the terminal, and edwind's socket (`$XDG_RUNTIME_DIR/edwin/edit.sock`, already a direct way in). No local mode
  can keep them out, so it does not try. The same goes for root and for browser extensions with access to the
  page.
- **Whoever reads the terminal before the link is used**, such as a shared tmux session or a screen share. The
  link is a bearer credential until it is spent. Stop the front (Ctrl-C) and start again for a fresh one.
- **The browser's history.** The 303 takes the key out of the address bar and the back stack, but the browser's
  global history may still record the login URL. By then the key is spent and useless.
- **More than one browser.** One key gives one session. For another browser, start again.
- **Browsers that do not resolve `*.localhost` to loopback.** Current Chromium and Firefox do. Elsewhere the
  name fails to resolve, so the browser does not open the page; nothing is exposed.
- **Expiry.** The session lasts as long as the front runs or the browser keeps its session cookies. Stopping the
  front ends it, and a restart draws a new name, key and session.

## Notes on the served mode

These were found while reading it; none were changed here.

- A GET or HEAD without `Origin` passes the floor. That is right for navigations, and nothing but static assets
  answers GET. Who the user is rests entirely with the proxy: the front cannot tell an authenticated request from
  any other that carries the secret.
- `loadConfig` accepts an `http:` public origin. The NixOS module allows only `https:`, but a hand-written
  front.json can serve the proxy's login cookie over cleartext.
- An open `/edit` is never checked again: signing out at the proxy does not close relays that are already open.
