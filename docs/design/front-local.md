# edwin-front's local mode: attached Edwin in your own browser

**Decision:** `edwin --web` (the package's `edwin-web-local`) starts or reuses the user's own edwind, as
`edwin --daemon` does. It then runs `edwin-front --local` in the foreground. That front listens on loopback only,
under a host name drawn at each start, and prints a link that works once. It is meant for a single-user
machine: on a shared one, the limits under "Out of scope" apply. The served mode (`edwin-front --config`,
`services.edwind.front`) is unchanged. The two modes are chosen on the command line only. They share the target,
Host and Origin checks and the relay, but no credentials.

The model is Workbench's local launcher (`nix run github:yathxyz/workbench`, its `nix/local.py` and DESIGN §3.6).
It uses the same host-name scheme, the same holding of both loopback addresses and the same key-for-cookie exchange.
Local mode adds a second credential, the tab ticket, because a cookie alone is not enough here (see below).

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
| Session cookie | Success answers with `Set-Cookie: edwin-local=<64 hex>; Path=/; HttpOnly; SameSite=Strict`. That value is a second 32 random bytes, unrelated to the key. No `Domain` attribute, so the cookie is host-only. No `Max-Age`, so it ends with the browser session. | Page script reading the session (HttpOnly). Cross-site requests and upgrades carrying it (SameSite=Strict). | `the key is exchanged once ...` |
| The cookie on everything | Every request but the exchange, assets and the upgrade included, needs exactly one `edwin-local` cookie equal to the session (hashed, constant-time); otherwise 401. | Other local users and programs that can connect to the port but have no cookie. | `without the session cookie nothing is served ...` |
| Tab ticket | The exchange's answer is not a bare redirect. It is a small `no-store` page that writes a third 32 random bytes to the tab's `sessionStorage` (`edwin-local-ticket`) and then calls `location.replace('/')`, which leaves a clean `/` and drops the login URL from the tab's back stack. The `/edit` upgrade must offer the subprotocols `edwin-local` and `edwin-local.<ticket>`, exactly one ticket, compared hashed and constant-time; otherwise 401. The handshake answers `edwin-local`, never the ticket, and the ticket is never in a URL. Nothing else reaches edwind or its state, so the cookie alone fetches only the static client. | A stolen cookie. A cookie is scoped to a host, not a port: another local user who learns the host name and gets the browser to visit their own listener on that name at another port receives `edwin-local` (HttpOnly hides it from scripts, not from the server that receives it). Host and Origin are not secret, so they could then replay it. `sessionStorage` is scoped to the exact origin, port included, so their page cannot read the ticket. | `the cookie alone fetches the static client but never opens /edit ...` |
| Ticket forgotten on a clean stop | Stopping the front (Ctrl-C, SIGTERM) closes every `/edit` with 4000. The console page then removes the ticket from `sessionStorage`. | A later server on the old port and name finding a stored ticket. The ticket would be useless anyway, since only that front accepted it. | `a clean stop closes /edit with 4000 ...` |
| `Expect` answered after the gate | Node answers `Expect: 100-continue` (and other expectations, with 417) before the request event. Local mode listens for `checkContinue` and `checkExpectation` and runs the gate first, so a request without credentials gets 401 or 403, never 100 or 417. | Unauthenticated clients learning anything, or getting a body read, before the checks. | `Expect: the gate answers before ...` |
| edwind's socket checked | At start and before every relay, the socket and its directory must be this user's, not symbolic links, and writable by neither group nor others; otherwise the start fails, or the upgrade closes with 1013. `edwin --web` checks the same before it probes the socket, also when `EDWIND_CONFIG` names it. edwind itself makes them 700 and 600. | Another user's listener at the configured path receiving the browser's edits. | `edwind's socket must be this user's ...`; the `edwin-web-local` flake check for the launcher |
| Host exact | `edwin-<hex>.localhost:PORT`, taken from a parsed URL so that port 80 drops out as browsers drop it. `127.0.0.1:PORT`, `localhost:PORT`, `[::1]:PORT`, another port, another `edwin-` name and rebound names are all refused (403). This is the served mode's `hostOrigin`. | DNS rebinding, and requests addressed to the bare address. | `Host and Origin are exact ...`, `the upgrade ...`, `Host and Origin follow the browser ...` |
| Origin exact | `http://edwin-<hex>.localhost:PORT`, required on the upgrade and on any method but GET and HEAD, and checked whenever present. This is also the served mode's `hostOrigin`. | Cross-site WebSocket hijacking and CSRF from other tabs, including pages on other loopback ports. | `Host and Origin are exact ...`, `the upgrade ...` |
| Nothing secret logged or passed on | The key, the session, the ticket and the host name are made inside the process. They are never in argv, the environment or a file. The link is written once to stdout, the launching terminal; the log (stderr) carries events only. No browser is opened for you, so the link is never on an opener's command line, where `/proc` would show it to other users. | Other local users reading `ps`, `/proc/*/cmdline`, logs or a world-readable file. | `nothing secret is logged`, `edwin-front --local prints the link on stdout only ...` |
| No mixing | `--local` refuses `--config`, `--trusted-proxy`, `--proxy-secret-file` and `--public-origin`. The served `check()` never reads a cookie, and the served mode has no login route. Nothing in a request selects a mode. | A served front accepting a local session, or a local front quietly configured for the network. | `the served floor never takes the local cookie`, `a non-loopback address is refused; so are proxy settings` |

The page headers (`frame-ancestors 'none'` and the rest) are the served mode's, unchanged.

### Tabs: sessionStorage, not localStorage

The ticket lives in the signing-in tab's `sessionStorage`. A reload keeps it, and so does a tab the browser
duplicates. A new tab opened on the same address has an empty `sessionStorage`: it loads the page, but `/edit` is
refused, and the page offers only Browser files. For another tab, run `edwin --web` again. Each run is its own front
with its own link, and all attach to the same edwind.

A `localStorage` entry would also be scoped to the exact origin, and would let every tab of the browser in. It is
written to the profile on disk, though, and outlives the tab and the browser. It could be removed only by a page that
is open when the front stops cleanly; after a crash or `kill -9` it would stay. `sessionStorage` ends with the tab
and leaves nothing to clean up. Sign-in per tab costs one command, so the narrower store wins.

## Out of scope

- **Programs running as the same user.** They can read the user's files, the browser profile with its cookie,
  the terminal, and edwind's socket (`$XDG_RUNTIME_DIR/edwin/edit.sock`, already a direct way in). No local mode
  can keep them out, so it does not try. The same goes for root and for browser extensions with access to the
  page.
- **Impersonation after the front stops, on a shared machine.** Once the front stops, its port is free. Another
  local user can listen there and answer for the old host name. A browser that goes back to that address, from a
  tab left open or from history, then talks to their server, which can show a fake editor and read what is typed
  into it. That cannot be prevented without HTTPS and a private key that the other user cannot hold. The cookie
  they would receive no longer opens anything: the next start draws a new name, key, session and ticket. On a clean
  stop the page also forgets its ticket. Use `edwin --web` on a single-user machine, and close its tabs when you stop it.
- **Whoever reads the terminal before the link is used**, such as a shared tmux session or a screen share. The
  link is a bearer credential until it is spent. Stop the front (Ctrl-C) and start again for a fresh one.
- **The browser's history.** `location.replace` takes the key out of the address bar and the back stack, but the browser's
  global history may still record the login URL. By then the key is spent and useless.
- **More than one browser, or a new tab.** One key gives one session and one tab ticket. For another browser or tab,
  start again (see "Tabs").
- **Browsers that do not resolve `*.localhost` to loopback.** Current Chromium and Firefox do. Elsewhere the
  name fails to resolve, so the browser does not open the page; nothing is exposed.
- **Expiry.** The session lasts as long as the front runs and the tab keeps its ticket. Stopping the front ends
  it, and a restart draws a new name, key, session and ticket.

## Notes on the served mode

These were found while reading it; none were changed here.

- A GET or HEAD without `Origin` passes the floor. That is right for navigations, and nothing but static assets
  answers GET. Who the user is rests entirely with the proxy: the front cannot tell an authenticated request from
  any other that carries the secret.
- `loadConfig` accepts an `http:` public origin. The NixOS module allows only `https:`, but a hand-written
  front.json can serve the proxy's login cookie over cleartext.
- An open `/edit` is never checked again: signing out at the proxy does not close relays that are already open.
- The served mode has Node's default `Expect` behaviour: Node answers `100 Continue` (or 417 for another
  expectation) before `check()` runs. The floor still refuses the request itself, and no body is read, but a peer
  without the secret learns that something answers there.
- The served mode trusts whatever listens at `editSocket`. The module's own paths are root-managed; the local
  mode's socket check is not applied to it.
