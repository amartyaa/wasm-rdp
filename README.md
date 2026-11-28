# IronBridge

A web-based RDP client where the full protocol stack runs in the browser as WebAssembly. The server is a WebSocket-to-TCP relay and nothing more — it never parses an RDP PDU.

Built on Devolutions' [IronRDP](https://github.com/Devolutions/IronRDP) library.

## Why this instead of Guacamole

Guacamole-style proxies decode RDP on the server and push pixel streams (JPEG or PNG tiles) to the browser. It works, but the server spends meaningful CPU re-encoding frames and the browser receives screenshots rather than the actual RDP output.

Here the browser runs the complete IronRDP state machine — graphics decoder, NLA/CredSSP auth, scancode encoding — in WASM. The backend is a ~200-line relay that moves bytes between the WebSocket and a TCP socket. It does exactly one non-trivial thing: when NLA is required, it does the TLS handshake with the RDP host and sends the server certificate back so the WASM side can complete CredSSP.

## Prerequisites to Build

- Rust stable (any recent version)
- wasm-pack (`cargo install wasm-pack`)

## Build

Windows:
```powershell
.\scripts\build-windows.ps1
```

Linux:
```bash
./scripts/build-ubuntu.sh
```

The script builds the WASM module via wasm-pack, then compiles the server binary. Artefacts land in `target/release/`.

## Running

```
./target/release/server --port 8080 --rdp-target <host>:3389
```

Open `http://localhost:8080` in Chrome or Edge. `--rdp-target` is where the relay forwards connections — `localhost:3389` if the RDP host is on the same machine, or any reachable address otherwise.

### Listen address (`--bind`)

By default the server listens on all IPv4 interfaces (`0.0.0.0`). `--bind <ip>` (env `IB_BIND`) picks one address instead, IPv4 or IPv6:

```
./target/release/server --bind 127.0.0.1 --port 8080 --rdp-target <host>:3389
```

Use `127.0.0.1` when IronBridge sits behind a reverse proxy on the same machine, so it can only be reached through that proxy.

Like the other `IB_*` settings, every option in this README can also be set by environment variable, and the command line wins when both are given. An environment variable is also the safer choice when a deployment runs mixed IronBridge versions: an older version ignores an `IB_*` variable it doesn't know, but refuses to start on an unknown command-line flag. Windows service mode (`--service`) reads the same flags from the service command line and the same environment variables.

## Single sign-on with an external credentials provider

If IronBridge sits behind a front end that already knows who the user is (a portal, an authenticating reverse proxy, a local agent), the browser can get RDP credentials from that front end and connect without the login form. This is off by default; with neither option set, IronBridge behaves exactly as before.

| Option | Env | Default | Effect |
|---|---|---|---|
| `--credentials-url <path>` | `IB_CREDENTIALS_URL` | off | Relative, same-origin URL the web client POSTs to for credentials right before each connect and each reconnect |
| `--credentials-autoconnect` | `IB_CREDENTIALS_AUTOCONNECT` | off | With `--credentials-url`, connect as soon as the page loads, without a click |

```
./target/release/server --bind 127.0.0.1 --rdp-target <host>:3389 \
    --credentials-url credentials --credentials-autoconnect
```

With a credentials URL, the login page hides the username, password and domain fields. Fullscreen, the RemoteApp picker, the settings panel and multi-monitor work as usual. A **Sign in manually** link (`?login=manual`) always gives the normal form, and nothing is fetched on that page.

The URL must be a relative path on the same server, for example `credentials`, `./credentials`, `../auth/rdp` or `/api/rdp-credentials`. It is resolved against the page URL, so mind `--base-path`. The server refuses to start if the URL has a scheme, starts with `//`, or contains `\`, `#`, whitespace or control characters, or is longer than 512 characters. The browser also checks that the resolved URL has the page's origin before every request.

### Request and response contract

```
POST <credentials-url>                    (same origin as the IronBridge page)
Accept: application/json
X-IronBridge-Request: credentials
Cookie: <whatever the browser holds for this origin>

200 OK
Cache-Control: no-store
Content-Type: application/json

{"username": "alice", "password": "…", "domain": ""}
```

- `username` (non-empty string) and `password` (string) are required. `domain` is optional, and unknown fields are ignored.
- `401` or `403` means the user's session with the front end has ended. The page shows "Your sign-in session has expired. Reopen this page to sign in again." and does not show the form or retry.
- Anything else (a network error, no response within 10 seconds, a redirect, any other status, a body that isn't JSON or lacks the fields) means the provider is unavailable. The page switches to the normal login form with a notice.

The request is sent with `credentials: 'same-origin'`, `cache: 'no-store'` and `redirect: 'error'`, so a redirect counts as unavailable rather than being followed.

### Provider responsibilities

The provider is your code, not part of IronBridge. It should:

- authenticate the caller, for example by session cookie or a header added by the front end;
- accept only `POST` with `X-IronBridge-Request: credentials`, and allow no cross-origin access through CORS. The custom header forces a CORS preflight for any cross-site request, and refusing it stops other sites from triggering the endpoint;
- send `Cache-Control: no-store`;
- never log the credentials it returns;
- preferably return short-lived or single-use credentials (see below).

### When credentials are fetched, and fallback

- **Connect:** clicking Connect does the steps that need the click first (window-management permission for multi-monitor, fullscreen, the clipboard permission prompt), then fetches credentials, then connects. Fetching at connect time rather than on page load means short-lived credentials don't expire while the page sits open.
- **Reconnect:** every automatic reconnect attempt fetches fresh credentials, because the page never keeps the password from a provider. A `401`/`403` stops reconnecting with the session-expired message. An unavailable provider counts as one failed attempt, and the normal backoff continues.
- **Rejected credentials:** if the RDP host rejects the credentials (an NLA/CredSSP sign-in failure), the page fetches new ones and retries exactly once. This covers providers that rotate a password per connection and two tabs racing for one single-use credential. If the retry also fails, the page switches to the manual form with "Automatic sign-in failed".
- **No loops:** after a fallback to the manual form, that page stays in manual mode until it's reloaded.

Server redirection (for example GNOME Remote Desktop's Remote Login hand-off) is unchanged: it uses the redirect's own credentials, not the provider's.

### Autoconnect caveats

`--credentials-autoconnect` connects once per page load with no click, so browser features that need a user gesture are skipped for that connection:

- it isn't fullscreen (use the toolbar's fullscreen button);
- it is single-monitor, because the window-management prompt and the secondary windows need a click;
- the clipboard permission prompt isn't shown (the paste-key path still works).

After a disconnect, the Connect button behaves normally, including the gesture-dependent features.

### Security considerations

- **The credentials reach the browser by design.** The RDP client, including NLA/CredSSP, runs in the browser as WebAssembly, so the browser has to hold the password. Prefer short-lived or single-use credentials, so anything recovered from the browser later is useless.
- IronBridge fetches credentials per connect and keeps them only for that connect. It never writes them to `localStorage`, `sessionStorage` or the URL, and never logs them to the console. The username isn't cached for the next visit either, unlike manual sign-ins.
- Same-origin only, checked when the server starts and again in the browser. The custom header blocks cross-site triggering as long as the provider allows no CORS.
- Run IronBridge with `--bind 127.0.0.1` behind the authenticating front end, so the relay and the provider can't be reached around it.
- In development mode (`--web-dir`) the server injects no settings into the page, the same as for the other `IB_*` options. Test the provider against the embedded assets.

## Changelog

### v1.6.0

- New: single sign-on through an external credentials provider (`--credentials-url`, `--credentials-autoconnect`); see [Single sign-on with an external credentials provider](#single-sign-on-with-an-external-credentials-provider).
- New: `--bind` / `IB_BIND` to choose the listen address (default `0.0.0.0`, as before).
- All new options are off by default. Without them, behaviour is unchanged.

## Features

- RemoteFX, RFX-Progressive and H.264/AVC420 graphics decoded in the browser
  (AVC420 goes straight to the GPU's hardware decoder via WebCodecs)
- Dynamic resize — the remote desktop follows the browser window and fullscreen,
  on Windows, GNOME Remote Desktop and xrdp alike (MS-RDPEDISP)
- Multi-monitor support using the Window Management API
- Optional High-DPI mode for crisp remote text on scaled displays
- RemoteApp / RAIL — publish a single Windows app instead of a whole desktop
- Audio over RDPSND — PCM, Opus, and AAC
- Bidirectional clipboard (text, images and files)
- NLA authentication via NTLM/CredSSP

## How it works

The WASM module (`wasm/`) runs the IronRDP state machine. RDP PDUs come in over the WebSocket, get parsed, and the decoded framebuffer is painted to an HTML canvas with `putImageData`. Keyboard and mouse events go the other direction — captured in JS, translated to AT-101 scancodes, encoded as FastPath input PDUs in WASM, and sent back over the WebSocket.

The relay (`server/`) is an Axum server. The one non-trivial step is TLS: the WASM client sends `{"cmd":"tls_upgrade"}` over the WebSocket, the server does the TLS handshake with the RDP host, returns the server certificate in a JSON message, and from then on passes ciphertext in both directions unchanged. WASM does CredSSP (NTLM) over that tunnel.

For more detail on individual subsystems, see the `docs/` folder:

- [docs/credssp.md](docs/credssp.md) — TLS upgrade and CredSSP/NTLM sequence
- [docs/graphics.md](docs/graphics.md) — RemoteFX rendering pipeline
- [docs/audio.md](docs/audio.md) — RDPSND negotiation and AudioWorklet playback
- [docs/input.md](docs/input.md) — keyboard scancode mapping and mouse handling
- [docs/clipboard.md](docs/clipboard.md) — bidirectional CLIPRDR flow

## Project layout

| Path | Contents |
|---|---|
| `server/` | Axum WebSocket-to-TCP relay |
| `wasm/` | IronRDP state machine compiled to WASM |
| `web/` | HTML, JS, CSS frontend |
| `crates/ironrdp-rdpsnd/` | Vendored audio crate with Opus and AAC support |
| `crates/ironrdp-rail/` | Vendored RAIL/RemoteApp crate (MS-RDPERP) |
| `scripts/` | Build scripts for Windows and Linux |
| `scripts/e2e/` | End-to-end feature sweep (Puppeteer) — see its README |

## Common build and runtime issues

**Windows Defender locking files during wasm-pack** — wasm-pack writes to `target/` and Defender sometimes holds files open mid-build, causing "access denied" errors. Adding the project folder to Defender's exclusion list resolves it.

**Blank screen after connect** — check that `--rdp-target` is reachable and port 3389 is open on the target.

**CredSSP auth failure** — usually a username format issue. Try `user@domain` or `DOMAIN\user` depending on whether the machine is domain-joined. The domain field on the login form is only needed for domain-joined targets; for local accounts leave it blank.
