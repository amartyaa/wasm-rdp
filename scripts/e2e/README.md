# End-to-end test sweep

Drives the real web client in Chrome against a live RDP target and asserts on
what actually reaches the canvas. Covers everything except audio.

```bash
cd scripts/e2e && npm install        # puppeteer-core only; uses your installed Chrome
```

Start a proxy first, then point the sweep at it:

```bash
server.exe --port 8092 --rdp-target <host>:3389 --enable-text-clipboard-sync

node e2e.js http://localhost:8092 <user> <pass> <label> --clip
node e2e.js http://localhost:8092 <user> <pass> <label>-hidpi --hidpi --quick
node hover.js http://localhost:8092 <user> <pass> <label>
node rail.js  http://localhost:8091 <user> <pass>      # Windows only
node toolbar.js http://localhost:8092 <user> <pass>
node fshint.js   http://localhost:8092 <user> <pass>
```

`provider.js` starts its own servers, so give it the binary instead of a URL:

```bash
node provider.js ../../target/debug/server <host>:3389 --creds=<account.json>
```

`<account.json>` is `{"username": "...", "password": "...", "domain": ""}`
(or set `IB_E2E_USER` / `IB_E2E_PASS` / `IB_E2E_DOMAIN`). Without an account
the cases that need a real sign-in are reported as SKIP. It runs headless;
`HEADFUL=1` shows the browser and `--only=<text>` runs matching scenarios.

xrdp has no NLA: it accepts any password at the protocol level and reports a
failed login inside the session, so a wrong password never reaches the client
as a sign-in error. For the single-retry case the front proxy therefore wraps
`/pkg/wasm.js` so that `connect()` throws a CredSSP logon failure for a
password ending in `-wrong`; the correct password still goes through the real
WASM module to the real host. The script also records, as an informational
line, what the real host did with a wrong password.

`CHROME=/path/to/chrome` overrides the browser location.

## What each script is for

| Script | Checks |
|---|---|
| `e2e.js` | connect/NLA, first paint, HUD rows, keyboard (incl. Super), mouse, CLIPRDR, 4 resizes, 3 toolbar fullscreen cycles, 2 browser-fullscreen cycles, hi-dpi ratio, liveness, disconnect |
| `hover.js` | pointer motion specifically — hovers a window close button and watches it change colour |
| `rail.js` | RemoteApp: catalog, published window paints, keyboard and Shift into it |
| `clip.js` | Clipboard ownership — reads the *remote session's* clipboard before and after a real Ctrl+V, in both directions |
| `clipsync.js` | Windows clipboard sync per permission state (`grant`/`prompt`/`deny`): first paste after connect, 10 single presses after a host copy, Shift+Insert / Ctrl+Shift+V / Edit-menu paste, no echo of session copies, rich and file clips surviving pastes |
| `clipsync-xrdp.js` | The same model on xrdp, judged by the session's X clipboard |
| `cliphud.js` | HUD clipboard rows — mode per permission state, last-sync direction and age, and that copied content never shows (kind + size only, masked) |
| `toolbar.js` | Toolbar drag/pin/hide, the one-time hint, and that dragging sends no mouse input to the session |
| `altcapture.js` | Whether Keyboard Lock really captures a **real** OS-level Alt+Tab (see the caveat below) |
| `fshint.js` | The one-time fullscreen-shortcuts hint — shown once, dismissible, never comes back |
| `provider.js` | `--credentials-url` against a mock provider behind a same-origin front proxy: option off, request shape (POST, custom header, same-origin cookies), 200 sign-in with nothing stored, 404/500/bad JSON/redirect/timeout → form, 401/403 → expired with no loop, autoconnect, reconnect re-fetching, the single sign-in retry, `?login=manual`, startup URL validation, env/CLI precedence, `--bind`, and injection escaping |

Results land in `e2e-<label>.json` (`e2e-provider.json` for `provider.js`) plus a console log dump and a final
screenshot. A non-zero exit means at least one check failed.

## Target notes

- **Windows** needs `fDisabledAllowList=1` under
  `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList`
  before `rail.js` can launch anything, or exec fails with
  `RAIL_EXEC_E_NOT_IN_ALLOWLIST`. Note this is *not* the `Policies` key.
- **Windows RemoteApp sessions are reused.** `rail.js` types into Notepad and
  leaves it unsaved, so the session is disconnected, not logged off, and the
  next RAIL run reattaches to it with that Notepad still open. Log off the
  test user between runs, or set `RemoteAppLogoffTimeLimit` (see CLAUDE.md §4.7).
- **grd Remote Login** redirects to a per-session endpoint and lands on the GDM
  greeter, not a desktop. Pass `--login=<PAM password>` or every input check
  silently probes the greeter and proves nothing. The greeter password is the
  host account's, not the credential grd advertises for RDP.
- **xrdp and grd share port 3389** on a single host, so only one runs at a time.
  After switching away from grd, run `loginctl terminate-user <user>`; a
  lingering GNOME session makes `startwm.sh` exit in 0 s and the client shows a
  black screen that looks exactly like a client bug.

## Clipboard probes

`clipsync.js` judges by what Notepad in the session saves, so the Windows VM
needs these helpers in `C:\Windows` (bare names, so the Run dialog can start
them without typing `:` or `\`): `npad` (opens Notepad on an emptied
`C:\cliptest\paste.txt`), `cfmt` (writes the clipboard's format names and
text to `C:\cliptest\dump.txt`), `csettext`, `csethtml`, `csetrich` (HTML
*and* text, like Word) and `cset` (a file), which put that content on the
session clipboard. Log the test user off between runs so each starts fresh.

- **Puppeteer's `overridePermissions` cannot deny clipboard-read**: granting
  only `clipboard-write` still reports read as `granted`. `deny` uses CDP
  `Browser.setPermission` instead.
- **Keep WSL alive** for `clipsync-xrdp.js` (`wsl -d <distro> -- sleep 1500 &`).
  A WSL VM restart mid-run empties every clipboard read and looks like a
  client failure.
- Edit-menu paste fails in `prompt`/`deny` by design: without the read
  permission the browser only hands its clipboard over in a paste-key event.

## Known probe limitations

- `altcapture.js` **needs an unlocked, interactive desktop.** It injects Alt+Tab
  with `keybd_event`, which feeds the same input queue as real hardware — CDP
  synthetic keys never reach the OS shortcut handler, so nothing else can test
  this. While the workstation is locked, input goes to the secure desktop and
  the result is meaningless: check `FG_BEFORE` in the output, and if it says
  `Windows Default Lock Screen`, the run proved nothing. It also moves real
  focus around, so don't run it while using the machine.

- `F11` cannot be driven: the client maps it to RDP scancode 0x57 and forwards
  it to the remote, and CDP synthetic keys never reach browser chrome. The
  browser-fullscreen path is exercised through CDP `Browser.setWindowBounds`
  with `windowState: fullscreen`, which is the same code path (a `resize` with
  no `fullscreenchange`).
- A single black sample after a resize is not failed immediately — a GPU-less
  host can take seconds to repaint a large desktop, so the check re-probes and
  reports how long recovery took.
