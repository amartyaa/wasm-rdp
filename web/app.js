// ── Feature flags (injected by server into window.* before this script loads) ─
const textClipboardEnabled = window.__IB_TEXT_CLIPBOARD === true;
const fileClipboardEnabled = window.__IB_FILE_CLIPBOARD === true;
const remoteAppEnabled = window.__IB_REMOTE_APP === true;
const remoteAppCatalog = Array.isArray(window.__IB_REMOTE_APPS) ? window.__IB_REMOTE_APPS : [];
// External credentials provider (--credentials-url): off unless the server
// injected a URL. ?login=manual always gives the normal login form.
const credentialsUrl = typeof window.__IB_CREDENTIALS_URL === 'string' ? window.__IB_CREDENTIALS_URL : '';
const credentialsAutoconnect = window.__IB_CREDENTIALS_AUTOCONNECT === true;
const manualLogin = new URLSearchParams(location.search).get('login') === 'manual';
const providerMode = credentialsUrl !== '' && !manualLogin;
// Cleared when the page falls back to the manual form, so a failing provider
// is asked once per user action and never in a loop.
let providerActive = providerMode;

// RemoteApp (RAIL) launch target for the current/next connection, persisted so
// reconnect relaunches the same app. Empty ⇒ full-desktop session.
let railProgram = '';

// ── WASM Module Loading ──────────────────────────────────
let wasm = null;
let session = null;

async function loadWasm() {
    try {
        wasm = await import('./pkg/wasm.js');
        await wasm.default(); // init the WASM module
        console.log('IronRDP WASM loaded');
        console.log(`[IronBridge] Text clipboard sync: ${textClipboardEnabled ? 'enabled' : 'disabled'}`);
        console.log(`[IronBridge] File clipboard sync: ${fileClipboardEnabled ? 'enabled' : 'disabled'}`);
    } catch (e) {
        console.error('Failed to load WASM module:', e);
        showError('Failed to load RDP module. Check that WASM is built.');
    }

    // Easter egg: triple-click the monitor icon within 600 ms to reveal
    // the GitHub source link. Fades out after 3.5 s. Invisible to normal users.
    (() => {
        let clicks = 0, timer = null, hideTimer = null;
        const wrap = document.getElementById('login-icon-wrap');
        const tip  = document.getElementById('easter-tip');
        if (!wrap || !tip) return;
        wrap.addEventListener('click', () => {
            clicks++;
            clearTimeout(timer);
            timer = setTimeout(() => { clicks = 0; }, 600);
            if (clicks >= 3) {
                clicks = 0;
                clearTimeout(hideTimer);
                tip.classList.add('visible');
                // Allow clicking the link before it disappears.
                tip.style.pointerEvents = 'all';
                hideTimer = setTimeout(() => {
                    tip.classList.remove('visible');
                    tip.style.pointerEvents = 'none';
                }, 3500);
            }
        });
    })();

    // Apply custom branding injected by --app-name server flag.
    const appName = window.__APP_NAME;
    if (appName) {
        document.title = appName;
        const h1 = document.querySelector('.login-header h1');
        if (h1) h1.textContent = appName;
    }

    // Pre-fill cached credentials (domain + username only, not password)
    const cachedDomain = localStorage.getItem('rdp_domain');
    const cachedUsername = localStorage.getItem('rdp_username');
    if (cachedDomain) document.getElementById('domain').value = cachedDomain;
    if (cachedUsername) document.getElementById('username').value = cachedUsername;

    // RemoteApp (RAIL) picker: only rendered when the server enabled the feature.
    initRailPicker();

    // Restore FPS cap setting
    const fpsSelect = document.getElementById('fps-cap');

    // Gate 60/120fps options: unavailable when audio is on (audio processing
    // consumes too much of the 8-16ms frame budget at those rates).
    function updateFpsOptions() {
        const opt60  = fpsSelect.querySelector('option[value="60"]');
        const opt120 = fpsSelect.querySelector('option[value="120"]');
        if (opt60)  opt60.disabled  = audioEnabled;
        if (opt120) opt120.disabled = audioEnabled;
        if (audioEnabled && fpsCap > 30) {
            fpsCap = 30;
            fpsSelect.value = '30';
            localStorage.setItem('rdp_fps_cap', '30');
        }
    }

    fpsSelect.value = String(fpsCap);
    fpsSelect.addEventListener('change', () => {
        fpsCap = parseInt(fpsSelect.value, 10);
        localStorage.setItem('rdp_fps_cap', String(fpsCap));
    });

    // Audio toggle
    const audioToggle = document.getElementById('audio-toggle');
    audioToggle.checked = audioEnabled;
    audioToggle.addEventListener('change', () => {
        audioEnabled = audioToggle.checked;
        localStorage.setItem('rdp_audio', audioEnabled ? '1' : '0');
        updateFpsOptions();
    });
    updateFpsOptions(); // apply gate on load

    // Advanced settings
    const advFontSmooth  = document.getElementById('adv-font-smoothing');
    const advCursorFx    = document.getElementById('adv-cursor-effects');
    advFontSmooth.checked = advEnableFontSmoothing;
    advCursorFx.checked   = advDisableCursorEffects;
    advFontSmooth.addEventListener('change', () => {
        advEnableFontSmoothing = advFontSmooth.checked;
        localStorage.setItem('rdp_adv_font_smooth', advEnableFontSmoothing ? '1' : '0');
    });
    advCursorFx.addEventListener('change', () => {
        advDisableCursorEffects = advCursorFx.checked;
        localStorage.setItem('rdp_adv_cursor_fx', advDisableCursorEffects ? '1' : '0');
    });
    const advWallpaper   = document.getElementById('adv-allow-wallpaper');
    const advThemes      = document.getElementById('adv-allow-themes');
    const advAnimations  = document.getElementById('adv-allow-animations');
    advWallpaper.checked   = advAllowWallpaper;
    advThemes.checked      = advAllowThemes;
    advAnimations.checked  = advAllowAnimations;
    advWallpaper.addEventListener('change', () => {
        advAllowWallpaper = advWallpaper.checked;
        localStorage.setItem('rdp_adv_wallpaper', advAllowWallpaper ? '1' : '0');
    });
    advThemes.addEventListener('change', () => {
        advAllowThemes = advThemes.checked;
        localStorage.setItem('rdp_adv_themes', advAllowThemes ? '1' : '0');
    });
    advAnimations.addEventListener('change', () => {
        advAllowAnimations = advAnimations.checked;
        localStorage.setItem('rdp_adv_animations', advAllowAnimations ? '1' : '0');
    });
    const advHidpiEl = document.getElementById('adv-hidpi');
    advHidpiEl.checked = advHidpi;
    advHidpiEl.addEventListener('change', () => {
        advHidpi = advHidpiEl.checked;
        localStorage.setItem('rdp_hidpi', advHidpi ? '1' : '0');
    });

    // Settings gear toggle
    const btnSettings = document.getElementById('btn-settings');
    const settingsPanel = document.getElementById('settings-panel');
    btnSettings.addEventListener('click', () => {
        const open = settingsPanel.hidden;
        settingsPanel.hidden = !open;
        btnSettings.classList.toggle('active', open);
    });

    // Multi-monitor toggle. Only selectable on Chromium + secure context; the
    // note explains the requirement when it can't be enabled.
    const multimonToggle = document.getElementById('multimon-toggle');
    const multimonNote = document.getElementById('multimon-note');
    if (multimonSupported()) {
        multimonToggle.checked = multimonEnabled;
        multimonToggle.addEventListener('change', () => {
            multimonEnabled = multimonToggle.checked;
            localStorage.setItem('rdp_multimon', multimonEnabled ? '1' : '0');
        });
    } else {
        multimonEnabled = false;
        multimonToggle.checked = false;
        multimonToggle.disabled = true;
        multimonNote.textContent = window.isSecureContext
            ? 'Unavailable: your browser lacks the Window Management API (use Chrome/Edge).'
            : 'Unavailable: requires a secure context (HTTPS). Windows hosts only.';
    }

    // --credentials-autoconnect: connect without waiting for a click. Runs once
    // per page load; after a disconnect the Connect button works as usual.
    if (wasm && providerActive && credentialsAutoconnect) {
        startConnect({ userGesture: false });
    }
}

// ── DOM Elements ─────────────────────────────────────────
const loginScreen = document.getElementById('login-screen');
const loginForm = document.getElementById('login-form');
const connectBtn = document.getElementById('connect-btn');
const btnText = connectBtn.querySelector('.btn-text');
const btnLoader = connectBtn.querySelector('.btn-loader');
const loginError = document.getElementById('login-error');
const loginNotice = document.getElementById('login-notice');
const manualLoginLink = document.getElementById('manual-login-link');
const canvasContainer = document.getElementById('canvas-container');
const canvas = document.getElementById('rdp-canvas');
const railDesktop = document.getElementById('rail-desktop');
const toolbar = document.getElementById('toolbar');
const fpsBadge = document.getElementById('fps-badge');
const resBadge = document.getElementById('resolution-badge');
const codecBadge = document.getElementById('codec-badge');
const btnCad = document.getElementById('btn-cad');
const btnAltTab = document.getElementById('btn-alttab');
const btnFullscreen = document.getElementById('btn-fullscreen');
const btnPin = document.getElementById('btn-pin');
const toolbarGrip = document.getElementById('toolbar-grip');
const toolbarHint = document.getElementById('toolbar-hint');
const btnToolbarHintDismiss = document.getElementById('btn-toolbar-hint-dismiss');
const fullscreenHint = document.getElementById('fullscreen-hint');
const btnFullscreenHintDismiss = document.getElementById('btn-fullscreen-hint-dismiss');
const btnDisconnect = document.getElementById('btn-disconnect');
const fullscreenCheckbox = document.getElementById('fullscreen-preconnect');
const reconnectOverlay = document.getElementById('reconnect-overlay');
const reconnectStatus = document.getElementById('reconnect-status');
const btnCancelReconnect = document.getElementById('btn-cancel-reconnect');
const perfHud = document.getElementById('perf-hud');
const btnCloseHud = document.getElementById('btn-close-hud');
const hudLatency = document.getElementById('hud-latency');
const hudFrameAge = document.getElementById('hud-frame-age');
const hudFps = document.getElementById('hud-fps');
const hudDlSpeed = document.getElementById('hud-dl-speed');
const hudUlSpeed = document.getElementById('hud-ul-speed');
const hudTotalRx = document.getElementById('hud-total-rx');
const hudTotalTx = document.getElementById('hud-total-tx');
const hudResolution = document.getElementById('hud-resolution');
const hudCodec = document.getElementById('hud-codec');
const hudAudioCodec = document.getElementById('hud-audio-codec');
const hudVersion = document.getElementById('hud-version');
const appVersionEl = document.getElementById('app-version');

// Populate version label from server-injected global (set in <head> by server).
const _appVersion = window.__IB_VERSION || '';
if (appVersionEl && _appVersion) appVersionEl.textContent = `v${_appVersion}`;
if (hudVersion && _appVersion) hudVersion.textContent = _appVersion;

// ── State ────────────────────────────────────────────────
let frameCount = 0;
let lastFpsUpdate = performance.now();
let lastFrameTimestamp = 0;
let toolbarTimeout = null;
// Toolbar placement. Position and pin survive reloads (they are a preference);
// the Ctrl+Shift+H hide does not, so a session never starts with no toolbar and
// no obvious way back to it.
let toolbarPos = null;          // {x, y} once dragged; null = default top centre
let toolbarPinned = localStorage.getItem('rdp_toolbar_pinned') === '1';
let toolbarForcedHidden = false;
let altTabHolding = false;   // Alt held down on the remote for the app switcher
let lastMouseTime = 0;
let resizeTimeout = null;
let fpsCap = parseInt(localStorage.getItem('rdp_fps_cap') || '60', 10);
let audioEnabled = localStorage.getItem('rdp_audio') === '1';
// Advanced perf flags (applied at connect time)
let advEnableFontSmoothing = localStorage.getItem('rdp_adv_font_smooth') === '1';
let advDisableCursorEffects = localStorage.getItem('rdp_adv_cursor_fx') === '1';
let advAllowWallpaper  = localStorage.getItem('rdp_adv_wallpaper') === '1';
let advAllowThemes     = localStorage.getItem('rdp_adv_themes') === '1';
let advAllowAnimations = localStorage.getItem('rdp_adv_animations') === '1';
let advHidpi           = localStorage.getItem('rdp_hidpi') === '1';
const MOUSE_THROTTLE_MS = 16; // ~60fps cap on mouse events
// Trailing debounce before a resize is sent, so a drag produces one layout PDU
// at the end instead of one per frame. Matches FreeRDP's RESIZE_MIN_DELAY_NS
// (500 ms) — on a GPU-less host every accepted resize costs a full-surface
// repaint, and on the legacy path an entire capability re-exchange.
const RESIZE_DEBOUNCE_MS = 500;
// Upscale cap for client-side scaling. The canvas is CSS-fitted to the viewport
// (instantly while a resize is in flight, and permanently as the fallback when a
// server has no DisplayControl channel). Shrinking is unbounded — it keeps the
// whole desktop visible and costs no sharpness — but stretching stops at 1.5x,
// past which a GPU-less host's output goes visibly soft; beyond that the canvas
// is letterboxed instead. Note the cap must never apply downward: clamping the
// shrink direction would crop the desktop out of the window rather than fit it.
const SCALE_MAX = 1.5;
// ── Clipboard sync model (IronRDP web client's, plus a paste-key fallback) ──
// Sync follows *content*, never keys. With clipboard-read granted, the host
// clipboard is advertised the moment it changes (checkHostClipboard), so the
// remote already holds it before the user pastes — and every paste gesture
// works untouched: Ctrl+V, Ctrl+Shift+V, Shift+Insert, the remote app's menu.
// Without the permission (plain HTTP, Firefox, not granted) the browser only
// hands us its clipboard inside a 'paste' event, so its paste keys are held
// back: onPaste advertises new content and the key is released once the remote
// acknowledges the Format List. Releasing it earlier races rdpclip on Windows —
// measured 3/10 single presses pasting the right text, 10/10 when held back.
const PASTE_KEYSTROKE_DELAY_MS = 100;  // fallback when no 'paste' event fires
const PASTE_ACK_TIMEOUT_MS = 1000;     // fallback when the remote never answers
const CLIP_WATCH_MS = 250;
const MODIFIER_CODES = ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight',
    'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];
let heldPaste = null;           // { mapping, mods } — a paste key waiting to be sent
let pasteKeyUp = null;          // code whose keyup is swallowed (sendHeldPaste sends it)
let pasteReplayTimer = null;
let advertsInFlight = 0;        // our Format Lists the remote has not answered yet
const keysDown = new Set();     // physical keys held, to re-press released modifiers
let clipWatchTimer = null;
let clipCheckBusy = false;
let clipReadState = 'unsupported';  // clipboard-read permission: granted | prompt | denied
// The channel's init exchange ends with the remote's first Format List
// Response; a Format List sent before it would go out ahead of our
// capabilities (out of [MS-RDPECLIP] 1.3.2.1 order), so sync waits for it.
let clipChannelReady = false;

// Fingerprint of the host clipboard content the session already reflects —
// we advertised it, or it came from the session. Anything else on the host is
// a copy the remote has not seen. This comparison is the whole ownership model:
// an in-session copy leaves the host unchanged, so it is never overwritten.
let syncedHostFp = null;
// A remote image comes back from the host re-encoded, so its bytes can't be
// matched; the first host image seen after writing one is taken as that echo.
let remoteImageEcho = false;

// Last transfer, for the HUD: direction, kind and size only — never content,
// since the HUD is on screen during screen-shares and clipboards hold secrets.
let lastClipSync = null;   // { toSession, kind: 'Text'|'Image'|'File', size, at }
function noteClipSync(toSession, kind, size) {
    lastClipSync = { toSession, kind, size, at: Date.now() };
    if (hudVisible) updateClipboardHud();
}

// Called from WASM once session content has landed on the host clipboard
// (text, or null plus its byte size for an image).
window.__rdp_host_clip_from_remote = function(text, imageBytes) {
    if (text == null) {
        remoteImageEcho = true;
        noteClipSync(false, 'Image', imageBytes || 0);
    } else {
        syncedHostFp = 't:' + text;
        noteClipSync(false, 'Text', text.length);
    }
};

function hostClipKnown(fp) {
    if (fp === syncedHostFp) return true;
    if (remoteImageEcho && fp.startsWith('i:')) {
        remoteImageEcho = false;
        syncedHostFp = fp;
        return true;
    }
    return false;
}

// Send a Format List and count it, so a held paste key waits for its answer.
function advertise(send, kind, size) {
    try { send(); } catch (err) {
        console.warn('Clipboard advertise failed:', err);
        sendHeldPaste();
        return;
    }
    noteClipSync(true, kind, size);
    advertsInFlight++;
    if (heldPaste) {
        clearTimeout(pasteReplayTimer);
        pasteReplayTimer = setTimeout(sendHeldPaste, PASTE_ACK_TIMEOUT_MS);
    }
}

// Called from WASM on the remote's Format List Response.
window.__rdp_format_list_ack = function() {
    advertsInFlight = Math.max(0, advertsInFlight - 1);
    if (advertsInFlight === 0 && heldPaste) sendHeldPaste();
    if (!clipChannelReady) {
        clipChannelReady = true;
        checkHostClipboard(true);   // what the user copied before connecting
    }
};

// The permission is (re)requested on every connect and every paste key while
// undecided. Once denied the browser never prompts again, so each session says
// how to re-enable it instead (doConnect).
async function initClipboardRead() {
    if (!textClipboardEnabled || !window.isSecureContext || !navigator.clipboard?.readText
        || !navigator.permissions) return;
    try {
        const st = await navigator.permissions.query({ name: 'clipboard-read' });
        clipReadState = st.state;
        st.onchange = () => {
            clipReadState = st.state;
            if (st.state === 'granted') checkHostClipboard(true);
        };
    } catch (_) {
        // Firefox has no clipboard-read permission: every read needs its own
        // click, so polling is impossible there and the paste-key path is used.
        clipReadState = 'unsupported';
    }
}

function requestClipboardRead() {
    if (clipReadState !== 'prompt') return;
    // readText() is what raises the browser's permission prompt.
    navigator.clipboard.readText().catch(() => {});
}

// Advertise the host clipboard if the session hasn't seen it. Text is checked
// every CLIP_WATCH_MS while focused (an unchanged readText is a cheap IPC);
// images only on focus — re-reading a screenshot's PNG every tick would not be.
async function checkHostClipboard(withImages) {
    if (!session || !textClipboardEnabled || !clipChannelReady || clipCheckBusy || !navigator.clipboard) return;
    clipCheckBusy = true;
    try {
        // Session content that arrived while the tab was unfocused: write it
        // now rather than reading over it.
        if (window.__rdp_remote_clipboard_pending && window.__rdp_remote_clipboard_text != null) {
            const t = window.__rdp_remote_clipboard_text;
            await navigator.clipboard.writeText(t);
            window.__rdp_remote_clipboard_pending = false;
            syncedHostFp = 't:' + t;
            noteClipSync(false, 'Text', t.length);
            return;
        }
        if (clipReadState !== 'granted') return;
        if (withImages && navigator.clipboard.read) {
            const item = (await navigator.clipboard.read())[0];
            if (item && item.types.includes('image/png')) {
                const png = await item.getType('image/png');
                const fp = 'i:' + png.size;
                if (hostClipKnown(fp)) return;
                const bytes = new Uint8Array(await png.arrayBuffer());
                if (!session) return;
                syncedHostFp = fp;
                advertise(() => wasm.set_pending_clipboard_image(bytes, session), 'Image', bytes.length);
                return;
            }
        }
        const text = await navigator.clipboard.readText();
        if (!text || !session || hostClipKnown('t:' + text)) return;
        syncedHostFp = 't:' + text;
        advertise(() => wasm.set_pending_clipboard(text, session), 'Text', text.length);
    } catch (_) {
        // Unfocused, or permission revoked mid-session: try again next tick.
    } finally {
        clipCheckBusy = false;
    }
}

function startClipboardWatch() {
    if (clipWatchTimer || !textClipboardEnabled) return;
    clipWatchTimer = setInterval(() => {
        if (clipReadState === 'granted' && document.hasFocus()) checkHostClipboard(false);
    }, CLIP_WATCH_MS);
}

// Per-session clipboard state, reset whenever a session is torn down.
function resetClipboardState() {
    if (clipWatchTimer) { clearInterval(clipWatchTimer); clipWatchTimer = null; }
    if (pasteReplayTimer) { clearTimeout(pasteReplayTimer); pasteReplayTimer = null; }
    heldPaste = null;
    pasteKeyUp = null;
    advertsInFlight = 0;
    clipChannelReady = false;
    keysDown.clear();
    syncedHostFp = null;
    remoteImageEcho = false;
    lastClipSync = null;
}

const hudClipMode = document.getElementById('hud-clip-mode');
const hudClipSync = document.getElementById('hud-clip-sync');
const hudClipContent = document.getElementById('hud-clip-content');

function updateClipboardHud() {
    if (!hudClipMode) return;
    let mode, why;
    if (!textClipboardEnabled && !fileClipboardEnabled) {
        mode = 'Off'; why = 'Clipboard sync is disabled on this server.';
    } else if (!textClipboardEnabled) {
        mode = 'Files only'; why = 'Text and image sync is disabled on this server.';
    } else if (clipReadState === 'granted') {
        mode = 'Auto'; why = 'Copies on this computer reach the session on their own; any paste method works.';
    } else {
        mode = clipReadState === 'denied' ? 'Paste keys (blocked)'
            : clipReadState === 'prompt' ? 'Paste keys (ask)' : 'Paste keys';
        why = 'Only Ctrl+V, Ctrl+Shift+V and Shift+Insert paste from this computer. '
            + 'Allow Clipboard for this site to sync automatically.';
    }
    hudClipMode.textContent = mode;
    hudClipMode.title = why;

    const s = lastClipSync;
    if (!s) { hudClipSync.textContent = '--'; hudClipContent.textContent = '--'; return; }
    const secs = Math.max(0, Math.round((Date.now() - s.at) / 1000));
    const ago = secs < 60 ? `${secs} s ago` : secs < 3600 ? `${Math.floor(secs / 60)} min ago`
        : `${Math.floor(secs / 3600)} h ago`;
    hudClipSync.textContent = `${s.toSession ? '↑ to session' : '↓ to this PC'} · ${ago}`;
    const size = s.kind === 'Text' ? `${s.size} chars` : formatSize(s.size);
    hudClipContent.textContent = `${s.kind} · ${size} · ••••••••`;
}
// Wheel scroll state: accumulate delta between throttle ticks
let lastWheelTime = 0;
let accWheelDeltaY = 0;
let accWheelDeltaX = 0;
let statsInterval = null;
let prevRxBytes = 0;
let prevTxBytes = 0;
let hudVisible = false;

// ── Audio State ──────────────────────────────────────────
let audioContext = null;
let audioGain = null;            // volume control (honors RDPSND Volume PDU)
let audioWorkletNode = null;     // pull-based playback node
let audioWorkletReady = false;   // module loaded
let audioFormat = null;          // { channels, sourceRate } of the active node
// WebCodecs decode state (Opus/AAC -> PCM -> worklet)
let audioDecoder = null;
let audioDecoderCodec = null;    // 'opus' | 'mp4a.40.2'
let audioDecoderRate = 0;
let audioDecoderChannels = 0;
let audioPts = 0;                // monotonic timestamp for EncodedAudioChunk
let currentAudioCodec = '--';    // negotiated codec, shown in the HUD

// ── AVC420 (H.264) Video State ───────────────────────────
// One VideoDecoder + offscreen canvas per EGFX surface (each surface is an
// independent H.264 bitstream). Annex B mode (no `description`): SPS/PPS ride
// inline in the stream, converted from AVC length-prefixed form in Rust.
let h264Codec = null;            // probed codec string, or null if unsupported
const avc420Decoders = new Map(); // surfaceId -> { decoder, canvas, ctx, width, height, pts }

// ── Multi-Monitor State ──────────────────────────────────
// Multi-monitor uses the Window Management API (Chromium + secure context only)
// and opens one browser window per physical display, all driven by the single
// WASM session. Off by default; the layout is empty unless explicitly enabled.
let multimonEnabled = localStorage.getItem('rdp_multimon') === '1';
let monitorPopups = [];      // secondary displays: [{ win, canvas, monitor }]
let screenDetailsObj = null; // ScreenDetails handle (source of 'screenschange')
let multimonInUse = false;   // true while a multi-monitor session is active
let railInUse = false;       // true while a RemoteApp (RAIL) session is active
// Dynamic resize state: the last desktop size the server confirmed (backing-store
// pixels), the dpr it was requested at, and the pending debounce timer.
let negotiatedDesktop = null;
let sessionDpr = 1;
let resizeTimer = null;
// DisplayControl availability, the size we last asked for, and a watchdog that
// notices a request the server never answers. Reported in the HUD so a dead
// resize path is visible at a glance instead of needing console archaeology.
let dispReady = false;
let desiredSize = null;
let resizeWatchdog = null;
let resizeStatus = '--';
// How long to wait for the server to apply a layout before calling it ignored.
// Generous: a legacy-path resize runs a whole capability re-exchange first.
const RESIZE_ACK_TIMEOUT_MS = 5000;
// RAIL window manager: windowId → { el, canvas, x, y, w, h }.
const railWindows = new Map();

// ── Reconnection State ───────────────────────────────────
let savedCredentials = null;  // { username, password, domain }, or { provider: true } (credentials re-fetched per attempt)
let isUserDisconnect = false; // true when user clicks disconnect
let reconnectAttempt = 0;
let reconnectTimer = null;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAYS = [2000, 4000, 8000, 16000, 32000]; // exponential backoff
// Flap detection: a session that drops almost immediately after connecting is a
// sign of a takeover war (another user keeps evicting us on a single-session
// host) — reconnecting fast just hammers the host. Count such "flaps" and stop.
let connectedAt = 0;          // Date.now() when the current session went live
let flapCount = 0;            // consecutive connect→drop-too-soon cycles
const FLAP_WINDOW_MS = 12000; // a session shorter than this counts as a flap
const MAX_FLAPS = 2;          // stop reconnecting after this many flaps

// ── AT-101 Scancode Map ──────────────────────────────────
// Maps KeyboardEvent.code → [scancode, isExtended]
const SCANCODE_MAP = {
    Escape: [0x01, false], Digit1: [0x02, false], Digit2: [0x03, false],
    Digit3: [0x04, false], Digit4: [0x05, false], Digit5: [0x06, false],
    Digit6: [0x07, false], Digit7: [0x08, false], Digit8: [0x09, false],
    Digit9: [0x0A, false], Digit0: [0x0B, false], Minus: [0x0C, false],
    Equal: [0x0D, false], Backspace: [0x0E, false], Tab: [0x0F, false],
    KeyQ: [0x10, false], KeyW: [0x11, false], KeyE: [0x12, false],
    KeyR: [0x13, false], KeyT: [0x14, false], KeyY: [0x15, false],
    KeyU: [0x16, false], KeyI: [0x17, false], KeyO: [0x18, false],
    KeyP: [0x19, false], BracketLeft: [0x1A, false], BracketRight: [0x1B, false],
    Enter: [0x1C, false], ControlLeft: [0x1D, false], KeyA: [0x1E, false],
    KeyS: [0x1F, false], KeyD: [0x20, false], KeyF: [0x21, false],
    KeyG: [0x22, false], KeyH: [0x23, false], KeyJ: [0x24, false],
    KeyK: [0x25, false], KeyL: [0x26, false], Semicolon: [0x27, false],
    Quote: [0x28, false], Backquote: [0x29, false], ShiftLeft: [0x2A, false],
    Backslash: [0x2B, false], KeyZ: [0x2C, false], KeyX: [0x2D, false],
    KeyC: [0x2E, false], KeyV: [0x2F, false], KeyB: [0x30, false],
    KeyN: [0x31, false], KeyM: [0x32, false], Comma: [0x33, false],
    Period: [0x34, false], Slash: [0x35, false], ShiftRight: [0x36, false],
    NumpadMultiply: [0x37, false], AltLeft: [0x38, false], Space: [0x39, false],
    CapsLock: [0x3A, false],
    F1: [0x3B, false], F2: [0x3C, false], F3: [0x3D, false], F4: [0x3E, false],
    F5: [0x3F, false], F6: [0x40, false], F7: [0x41, false], F8: [0x42, false],
    F9: [0x43, false], F10: [0x44, false], F11: [0x57, false], F12: [0x58, false],
    NumLock: [0x45, false], ScrollLock: [0x46, false],
    Numpad7: [0x47, false], Numpad8: [0x48, false], Numpad9: [0x49, false],
    NumpadSubtract: [0x4A, false], Numpad4: [0x4B, false], Numpad5: [0x4C, false],
    Numpad6: [0x4D, false], NumpadAdd: [0x4E, false], Numpad1: [0x4F, false],
    Numpad2: [0x50, false], Numpad3: [0x51, false], Numpad0: [0x52, false],
    NumpadDecimal: [0x53, false],
    // Extended keys
    NumpadEnter: [0x1C, true], ControlRight: [0x1D, true], NumpadDivide: [0x35, true],
    AltRight: [0x38, true], Home: [0x47, true], ArrowUp: [0x48, true],
    PageUp: [0x49, true], ArrowLeft: [0x4B, true], ArrowRight: [0x4D, true],
    End: [0x4F, true], ArrowDown: [0x50, true], PageDown: [0x51, true],
    Insert: [0x52, true], Delete: [0x53, true], MetaLeft: [0x5B, true],
    MetaRight: [0x5C, true], ContextMenu: [0x5D, true],
    PrintScreen: [0x37, true], Pause: [0x45, false],
};

// ── External Credentials Provider ────────────────────────
// With --credentials-url the page POSTs that same-origin URL right before each
// connect and reconnect and signs in with the returned
// {username, password, domain?} instead of the form. Fetching per connect (not
// on page load) keeps short-lived, single-use credentials usable. Provider
// credentials are never written to storage, the URL or the console.
const PROVIDER_TIMEOUT_MS = 10000;
const MSG_PROVIDER_EXPIRED = 'Your sign-in session has expired. Reopen this page to sign in again.';
const MSG_PROVIDER_UNAVAILABLE = "Automatic sign-in isn't available. Sign in manually.";
const MSG_PROVIDER_REJECTED = 'Automatic sign-in failed. Sign in manually.';

// 401/403 from the provider: the user's session with it has ended.
class ProviderAuthError extends Error {
    constructor(status) {
        super(`credentials provider returned HTTP ${status}`);
        this.name = 'ProviderAuthError';
    }
}

// Anything else that stops us getting usable credentials.
class ProviderUnavailableError extends Error {
    constructor(reason) {
        super(`credentials provider unavailable: ${reason}`);
        this.name = 'ProviderUnavailableError';
    }
}

// The host rejected provider credentials twice in a row.
class ProviderSignInError extends Error {
    constructor(cause) {
        super('the host rejected the provider credentials');
        this.name = 'ProviderSignInError';
        this.cause = cause;
    }
}

function providerTimeoutSignal(ms) {
    if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), ms);
    return ctl.signal;
}

async function fetchProviderCredentials() {
    let url;
    try {
        url = new URL(credentialsUrl, location.href);
    } catch (_) {
        throw new ProviderUnavailableError('invalid URL');
    }
    // The server only accepts a relative path; check the resolved origin too.
    if (url.origin !== location.origin) throw new ProviderUnavailableError('URL is not same-origin');

    let res, body;
    try {
        res = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            headers: { 'Accept': 'application/json', 'X-IronBridge-Request': 'credentials' },
            signal: providerTimeoutSignal(PROVIDER_TIMEOUT_MS),
        });
    } catch (e) {
        const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new ProviderUnavailableError(timedOut ? 'timed out' : 'request failed');
    }
    if (res.status === 401 || res.status === 403) throw new ProviderAuthError(res.status);
    if (!res.ok) throw new ProviderUnavailableError(`HTTP ${res.status}`);
    try {
        body = await res.json();
    } catch (_) {
        throw new ProviderUnavailableError('response is not JSON');
    }
    const domain = body && body.domain;
    if (!body || typeof body !== 'object' ||
        typeof body.username !== 'string' || body.username === '' ||
        typeof body.password !== 'string' ||
        (domain !== undefined && domain !== null && typeof domain !== 'string')) {
        throw new ProviderUnavailableError('response lacks a username and password');
    }
    return { username: body.username, password: body.password, domain: domain || '' };
}

// Fetch credentials and connect. If the host rejects them, fetch fresh ones
// and retry exactly once: covers providers that rotate a password per
// connection and two tabs racing for one single-use credential. Drops our
// references to the credentials afterwards (best effort: JS can't guarantee
// the strings are wiped).
async function connectWithProvider(opts) {
    for (let attempt = 1; ; attempt++) {
        let creds = await fetchProviderCredentials();
        try {
            await doConnect(creds.username, creds.password, creds.domain, { provider: true, ...opts });
            return;
        } catch (err) {
            if (!isSignInFailure(err)) throw err;
            if (attempt >= 2) throw new ProviderSignInError(err);
            console.warn('[provider] sign-in rejected; fetching fresh credentials and retrying once');
            // doConnect may have opened multi-monitor popups before failing.
            teardownMonitorWindows();
        } finally {
            creds.password = '';
            creds = null;
        }
    }
}

// Provider mode hides only the username/password/domain fields; fullscreen,
// the RemoteApp picker, settings and multi-monitor stay as they are.
function applyLoginMode() {
    loginForm.classList.toggle('login-form-provider', providerActive);
    document.getElementById('username').required = !providerActive;
    document.getElementById('password').required = !providerActive;
    manualLoginLink.hidden = !providerActive;
    if (providerActive) {
        const manual = new URL(location.href);
        manual.searchParams.set('login', 'manual');
        manualLoginLink.href = manual.pathname + manual.search;
    }
}

function showLoginNotice(msg) {
    loginNotice.textContent = msg || '';
    loginNotice.hidden = !msg;
}

// Switch this page to the normal login form for good. Never retried
// automatically, so a broken provider can't cause a loop.
function fallBackToManualLogin(msg) {
    providerActive = false;
    applyLoginMode();
    showLoginNotice(msg);
}

// ── Connect Flow ─────────────────────────────────────────
loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    startConnect({ userGesture: true });
});

// userGesture: false for --credentials-autoconnect on page load. There is no
// click then, so the steps that need user activation (window-management
// permission, fullscreen, clipboard-read prompt, multi-monitor popups) are
// skipped instead of failing.
async function startConnect({ userGesture }) {
    if (!wasm) {
        showError('WASM module not loaded yet');
        return;
    }

    // In provider mode the fields are hidden and ignored; the credentials are
    // fetched below, after the steps that need this click's user activation.
    const useProvider = providerActive;
    const username = useProvider ? '' : document.getElementById('username').value;
    const password = useProvider ? '' : document.getElementById('password').value;
    const domain = useProvider ? '' : (document.getElementById('domain').value || '');

    // Capture the RemoteApp selection now (module-level so reconnect reuses it).
    railProgram = getRailSelection();
    if (remoteAppEnabled) localStorage.setItem('rdp_rail_app', railProgram);

    setConnecting(true);
    hideError();
    showLoginNotice('');
    // Ask for clipboard-read on every connect until it is granted (requests
    // need the click's user activation, so this can't wait for the session).
    if (userGesture) {
        initClipboardRead().then(requestClipboardRead);
    } else {
        initClipboardRead();
    }
    flapCount = 0; // fresh user-initiated connect — clean slate for flap detection

    try {
        // Multi-monitor: acquire screen details FIRST, while the click's
        // transient activation is still valid — getScreenDetails() needs it to
        // prompt for the window-management permission the first time. Doing this
        // after an await (fullscreen/connect) throws NotAllowedError.
        if (userGesture && multimonEnabled && multimonSupported()) {
            try {
                await ensureScreenDetails();
            } catch (err) {
                console.warn('[multimon] window-management permission denied; single monitor:', err);
            }
        }

        // Pre-connect fullscreen. Skipped when already fullscreen (dimensions
        // are correct then, and nothing would change to wait for).
        if (userGesture && fullscreenCheckbox.checked && !document.fullscreenElement) {
            const before = `${window.innerWidth}x${window.innerHeight}`;
            try {
                await document.documentElement.requestFullscreen();
                // Must land before doConnect reads innerWidth/innerHeight —
                // see waitForViewportSettled.
                await waitForViewportSettled(before);
            } catch (_) {}
        }

        if (useProvider) {
            await connectWithProvider({ userGesture });
        } else {
            await doConnect(username, password, domain);
        }

    } catch (err) {
        console.error('[connect] error:', err);
        if (err instanceof ProviderAuthError) {
            showError(MSG_PROVIDER_EXPIRED);
        } else if (err instanceof ProviderUnavailableError) {
            fallBackToManualLogin(MSG_PROVIDER_UNAVAILABLE);
        } else if (err instanceof ProviderSignInError) {
            fallBackToManualLogin(MSG_PROVIDER_REJECTED);
        } else {
            showError(friendlyError(err));
        }
        setConnecting(false);
        // Close any secondary windows opened before the connect failed.
        teardownMonitorWindows();
        // Exit fullscreen on error
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        }
    }
}

// Populate + reveal the Application picker when the server enabled RemoteApp.
function initRailPicker() {
    if (!remoteAppEnabled) return;
    const group = document.getElementById('rail-app-group');
    const select = document.getElementById('rail-app');
    const custom = document.getElementById('rail-app-custom');
    if (!group || !select) return;

    const customOpt = select.querySelector('option[value="__custom__"]');
    for (const app of remoteAppCatalog) {
        if (!app || !app.program) continue;
        const opt = document.createElement('option');
        opt.value = app.program;
        opt.textContent = app.name || app.program;
        select.insertBefore(opt, customOpt);
    }

    const saved = localStorage.getItem('rdp_rail_app');
    if (saved) {
        if ([...select.options].some(o => o.value === saved)) {
            select.value = saved;
        } else {
            select.value = '__custom__';
            custom.value = saved;
        }
    }

    const syncCustom = () => { custom.hidden = select.value !== '__custom__'; };
    select.addEventListener('change', syncCustom);
    syncCustom();
    group.hidden = false;

    // Deep link: ?app=||notepad → bookmarkable per-app launch (Citrix icon eq).
    const q = new URLSearchParams(location.search).get('app');
    if (q) { select.value = '__custom__'; custom.value = q; syncCustom(); }
}

// Resolve the picker to a program string ('' = full desktop).
function getRailSelection() {
    if (!remoteAppEnabled) return '';
    const select = document.getElementById('rail-app');
    if (!select) return '';
    const raw = select.value === '__custom__'
        ? (document.getElementById('rail-app-custom').value || '')
        : select.value;
    // Strip bidi/zero-width control chars — Windows Explorer's "Copy as path"
    // prefixes a U+202A (LTR embedding), which corrupts the exec path.
    return raw.replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').trim();
}

// Wait until the viewport metrics actually reflect a pending fullscreen
// transition, i.e. they have changed from `before` AND held steady for a frame.
//
// Chromium resolves requestFullscreen() *racily* with respect to the resize it
// triggers: measured on Chrome 153 the promise resolved at 184ms still
// reporting the windowed 1084x549, while the real resize (and fullscreenchange)
// only landed at 428ms — but on other runs the resize wins. That race is why
// the black-bezel bug was intermittent: whenever the read lost, the desktop got
// negotiated at the windowed size and the canvas rendered inside black bezels.
// Firefox resizes before resolving, so it never reproduced there.
//
// Polling state (rather than awaiting resize/fullscreenchange) is race-free in
// both directions: it cannot miss an edge that already fired, and requiring the
// value to repeat absorbs a transition that lands in more than one step.
// Bounded, so a window that is already the target size can't stall connect.
function waitForViewportSettled(before, deadlineMs = 700) {
    return new Promise((resolve) => {
        const start = performance.now();
        let last = null;
        const check = () => {
            const now = `${window.innerWidth}x${window.innerHeight}`;
            if (now !== before && now === last) return resolve(true);
            last = now;
            if (performance.now() - start >= deadlineMs) return resolve(false);
            requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
    });
}

// CSS-size the main canvas to logical pixels when the backing store is high-DPI
// (dpr>1) so the browser downscales the crisp framebuffer; clear the override at
// dpr=1 so a later non-HiDPI session renders 1:1. The backing store itself is set
// inside wasm from the negotiated (already-scaled) desktop size.
function applyCanvasDpr(dpr) {
    const c = document.getElementById('rdp-canvas');
    if (!c) return;
    if (dpr > 1) {
        c.style.width = window.innerWidth + 'px';
        c.style.height = window.innerHeight + 'px';
    } else {
        c.style.width = '';
        c.style.height = '';
    }
}

// opts.provider: the credentials came from the credentials provider, so they
// are neither cached in localStorage nor kept for reconnect.
// opts.userGesture === false (autoconnect): single monitor, since the
// window-management prompt and the secondary popups need a click.
async function doConnect(username, password, domain, opts = {}) {
    const provider = opts.provider === true;
    const userGesture = opts.userGesture !== false;
    const useMultimon = userGesture && multimonEnabled && multimonSupported();
    // High-DPI (opt-in, single-monitor only): request the framebuffer at the
    // display's pixel density so remote text is crisp, then CSS-downscale the
    // canvas to logical size (applyCanvasDpr). Capped at 2x to bound decode/
    // bandwidth on the GPU-less charter targets. Mouse coords already scale by
    // backing/CSS in attachCanvasMouse, so input needs no extra work. dpr=1
    // keeps today's behavior byte-identical.
    const dpr = (advHidpi && !useMultimon)
        ? Math.min(2, window.devicePixelRatio || 1) : 1;
    sessionDpr = dpr;
    const width = Math.round(window.innerWidth * dpr);
    const height = Math.round(window.innerHeight * dpr);
    applyCanvasDpr(dpr);

    // Build WebSocket URL for the proxy
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const basePath = location.pathname.replace(/\/[^/]*$/, '');
    const wsUrl = `${proto}://${location.host}${basePath}/ws`;

    // Detect compressed audio codec support. Only probe when audio is enabled;
    // if disabled, pass both as false so WASM skips the RDPSND channel entirely.
    const codecs = audioEnabled ? await detectAudioCodecs() : { opus: false, aac: false };
    if (audioEnabled) {
        console.log('[RDPSND] WebCodecs support — opus:', codecs.opus, 'aac:', codecs.aac);
    }

    // Probe H.264 decode support once per connect; only advertise AVC420 to
    // the server (via wasm) when the browser can actually decode it.
    h264Codec = await pickH264Codec();
    console.log('[EGFX] WebCodecs H.264 support:', h264Codec || 'none');

    // Multi-monitor: build the physical-screen layout when enabled & supported,
    // and open the secondary-display popups now (close to the connect gesture, to
    // avoid popup blocking). Falls back to single-monitor otherwise.
    let monitorBuild = null;
    if (useMultimon) {
        try {
            monitorBuild = await buildMonitorLayout();
        } catch (e) {
            console.warn('[multimon] getScreenDetails failed, using single monitor:', e);
        }
        if (monitorBuild && monitorBuild.layout.length > 1) {
            openSecondaryPopups(monitorBuild.layout);
        } else {
            monitorBuild = null; // only one screen, or an unusable arrangement
        }
    }

    // Flat [left,top,width,height,primary] per monitor (combined-desktop pixels,
    // primary at 0,0). Empty ⇒ single monitor. A layout can also be injected for
    // single-window testing via window.__rdp_monitors.
    const monitors = monitorBuild
        ? monitorBuild.flat
        : (Array.isArray(window.__rdp_monitors)
            ? Int32Array.from(window.__rdp_monitors.flat())
            : new Int32Array(0));

    session = await wasm.connect(
        wsUrl, username, password, domain, width, height, 'rdp-canvas',
        codecs.opus, codecs.aac, monitors,
        textClipboardEnabled, fileClipboardEnabled,
        fpsCap, audioEnabled,
        advEnableFontSmoothing, advDisableCursorEffects,
        advAllowWallpaper, advAllowThemes, advAllowAnimations,
        !!h264Codec,
        railProgram, '', '',
    );
    multimonInUse = !!monitorBuild;
    railInUse = railProgram !== '';

    // Store credentials in-memory for reconnection. Provider credentials may
    // be single-use, so reconnect fetches fresh ones instead.
    savedCredentials = provider ? { provider: true, userGesture } : { username, password, domain };
    password = null;
    isUserDisconnect = false;
    reconnectAttempt = 0;
    connectedAt = Date.now();

    // Connected — switch to canvas view
    loginScreen.hidden = true;
    canvasContainer.hidden = false;
    reconnectOverlay.hidden = true;
    toolbar.hidden = false;
    applyToolbarPos();
    maybeShowToolbarHint();

    // Cache credentials for next session (not password). Never for provider
    // credentials.
    if (!provider) {
        localStorage.setItem('rdp_domain', domain);
        localStorage.setItem('rdp_username', username);
    }

    resBadge.textContent = `${session.width}×${session.height}`;
    negotiatedDesktop = { w: session.width, h: session.height };
    // Fresh session (including the one after a redirect handoff): the
    // DisplayControl channel has to be re-negotiated before resize works.
    dispReady = false; desiredSize = null;
    clearTimeout(resizeWatchdog); resizeWatchdog = null;
    setResizeStatus('Negotiating…');
    // RemoteApp: hide the full-desktop canvas and reveal the window host, sized
    // to the negotiated desktop (windows are placed at server coordinates).
    if (railInUse) {
        railDesktop.style.width = `${session.width}px`;
        railDesktop.style.height = `${session.height}px`;
        railDesktop.hidden = false;
        canvas.hidden = true;
        initRailTaskbar();
    }
    setupInputHandlers();
    if (multimonInUse) {
        setupMonitorSurfaces(monitorBuild.layout);
    }
    setupResizeHandler();
    startStatsInterval();
    if (audioEnabled) initAudioContext();
    if (hudAudioCodec) hudAudioCodec.textContent = audioEnabled ? '--' : 'Off';
    showToolbar();
}

// Completes a deferred RDP Server Redirection handoff (see the 'redirected'
// case in __rdp_session_ended). Reuses the same connection parameters as
// doConnect, minus username/password/domain — those come from the redirect
// packet WASM already captured, not from saved credentials.
//
// ponytail: multi-monitor popups aren't reattached here (they'd need their
// surfaces re-added to the new Session); only the primary canvas reconnects.
// Redirection has only been exercised single-monitor so far — extend if a
// multi-monitor GNOME headless target needs it.
async function doConnectRedirected() {
    // Detach the previous session's input handlers before setupInputHandlers
    // re-adds them (same cleanup the normal reconnect path does) — otherwise
    // every keystroke/paste fires twice after the redirect hop.
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', releaseAllModifiers);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('paste', onPaste);
    document.removeEventListener('copy', onCopy);
    resetClipboardState();
    lastWheelTime = 0; accWheelDeltaY = 0; accWheelDeltaX = 0;
    lastFrameTimestamp = 0;

    const width = window.innerWidth;
    const height = window.innerHeight;

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const basePath = location.pathname.replace(/\/[^/]*$/, '');
    const wsUrl = `${proto}://${location.host}${basePath}/ws`;

    const codecs = audioEnabled ? await detectAudioCodecs() : { opus: false, aac: false };
    h264Codec = await pickH264Codec();

    session = await wasm.connect_redirected(
        wsUrl, width, height, 'rdp-canvas',
        codecs.opus, codecs.aac, new Int32Array(0),
        textClipboardEnabled, fileClipboardEnabled,
        fpsCap, audioEnabled,
        advEnableFontSmoothing, advDisableCursorEffects,
        advAllowWallpaper, advAllowThemes, advAllowAnimations,
        !!h264Codec,
    );
    connectedAt = Date.now();

    loginScreen.hidden = true;
    canvasContainer.hidden = false;
    reconnectOverlay.hidden = true;
    toolbar.hidden = false;
    applyToolbarPos();
    maybeShowToolbarHint();

    resBadge.textContent = `${session.width}×${session.height}`;
    negotiatedDesktop = { w: session.width, h: session.height };
    // Fresh session (including the one after a redirect handoff): the
    // DisplayControl channel has to be re-negotiated before resize works.
    dispReady = false; desiredSize = null;
    clearTimeout(resizeWatchdog); resizeWatchdog = null;
    setResizeStatus('Negotiating…');
    setupInputHandlers();
    setupResizeHandler();
    startStatsInterval();
    if (audioEnabled) initAudioContext();
    if (hudAudioCodec) hudAudioCodec.textContent = audioEnabled ? '--' : 'Off';
    showToolbar();
}

function setConnecting(loading) {
    connectBtn.disabled = loading;
    btnText.hidden = loading;
    btnLoader.hidden = !loading;
}

function showError(msg) {
    loginError.textContent = msg;
    loginError.hidden = false;
}

// Authentication / NLA (CredSSP) failure — almost always wrong credentials.
function isSignInFailure(err) {
    const s = String(err && err.message ? err.message : err).toLowerCase();
    return s.includes('credssp') || s.includes('earlyuserauth') ||
        s.includes('logon') || s.includes('0xc000006d') ||
        s.includes('access denied') || s.includes('access is denied') ||
        s.includes('authentication');
}

// Map a raw WASM/connection error into a friendly, actionable message.
// The raw error is still logged to the console for debugging.
function friendlyError(err) {
    const raw = String(err && err.message ? err.message : err);
    const s = raw.toLowerCase();
    // RemoteApp requested against a host that doesn't serve RAIL (xrdp / GNOME /
    // unconfigured Windows). Deliberate hard-fail, not a silent desktop fallback.
    if (s.includes('does not support remoteapp')) {
        return "This host doesn't support RemoteApp — connect with the Application set to Full desktop.";
    }
    if (isSignInFailure(err)) {
        return 'Sign-in failed — are you sure the username and password are correct?';
    }
    // Couldn't reach the proxy / host.
    if (s.includes('websocket') || s.includes('connection failed') ||
        s.includes('failed to open')) {
        return "Couldn't reach the server. Check your network and that the host is online.";
    }
    // TLS / certificate problems during the secure upgrade.
    if (s.includes('certificate') || s.includes('x.509') || s.includes('handshake')) {
        return 'Secure connection failed — there was a problem with the server certificate.';
    }
    return raw;
}

function hideError() {
    loginError.hidden = true;
}

// ── Input Handlers ───────────────────────────────────────
function setupInputHandlers() {
    // Keyboard + clipboard on the main document.
    setupDocInput(document, window);
    startClipboardWatch();
    if (clipReadState === 'denied') {
        showToast('Clipboard access is blocked for this site, so only Ctrl+V and Shift+Insert '
            + 'paste from this computer. Allow Clipboard in the site settings (left of the address bar) '
            + 'to paste with any shortcut or menu.');
    }
    // Mouse on the main canvas. Single-monitor: offset (0,0). Multi-monitor:
    // setupMonitorSurfaces overwrites __rdpOffset with the primary's actual
    // position in the combined desktop (may be non-zero after normalization).
    attachCanvasMouse(canvas, 0, 0);
}

// Attach keyboard + clipboard handlers to a document (main window or a popup).
function setupDocInput(doc, win) {
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('keyup', onKeyUp, true);
    win.addEventListener('blur', releaseAllModifiers);
    win.addEventListener('focus', onWindowFocus);
    doc.addEventListener('paste', onPaste);
    doc.addEventListener('copy', onCopy);
}

// Attach mouse handlers to a canvas, tagging it with the combined-desktop offset
// (the monitor's top-left) so input maps into the shared session coordinate space.
function attachCanvasMouse(canvasEl, offsetX, offsetY) {
    canvasEl.__rdpOffset = { x: offsetX, y: offsetY };
    canvasEl.addEventListener('mousemove', onMouseMove);
    canvasEl.addEventListener('mousedown', onMouseDown);
    canvasEl.addEventListener('mouseup', onMouseUp);
    canvasEl.addEventListener('wheel', onWheel, { passive: false });
    canvasEl.addEventListener('contextmenu', (e) => e.preventDefault());
    attachFileDrop(canvasEl);
}

// Allow files dragged from the host OS onto the RDP canvas to be sent to the remote.
function attachFileDrop(el) {
    if (!fileClipboardEnabled) return;
    el.addEventListener('dragover', e => {
        if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        }
    });
    el.addEventListener('drop', e => {
        if (!session || !wasm) return;
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        e.preventDefault();
        file.arrayBuffer().then(buf => {
            try {
                wasm.set_pending_clipboard_file(file.name, new Uint8Array(buf), session);
            } catch (err) {
                console.warn('File drag-drop to WASM failed:', err);
            }
        });
    });
}

// Release all modifier keys in the RDP session.
// Called on blur to prevent stuck Ctrl/Alt/Shift when focus leaves the browser.
function releaseAllModifiers() {
    if (!session) return;
    altTabHolding = false;
    keysDown.clear();
    session.send_keyboard(0x1D, false, false);  // Ctrl left up
    session.send_keyboard(0x1D, false, true);   // Ctrl right up
    session.send_keyboard(0x2A, false, false);  // Shift left up
    session.send_keyboard(0x36, false, false);  // Shift right up
    session.send_keyboard(0x38, false, false);  // Alt left up
    session.send_keyboard(0x38, false, true);   // Alt right up
    session.send_keyboard(0x5B, false, true);   // Meta left up
    session.send_keyboard(0x5C, false, true);   // Meta right up
}

function onKeyDown(e) {
    if (!session) return;
    keysDown.add(e.code);

    // Intercept Ctrl+Shift+F → fullscreen toggle
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
        e.preventDefault();
        releaseAllModifiers();
        toggleFullscreen();
        return;
    }
    // Intercept Ctrl+Shift+H → hide/show the toolbar
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyH') {
        e.preventDefault();
        releaseAllModifiers();
        toggleToolbarHidden();
        return;
    }
    // Intercept Ctrl+Shift+D → disconnect
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') {
        e.preventDefault();
        releaseAllModifiers();
        disconnect();
        return;
    }
    // Remap Ctrl+Tab → Alt+Tab, holding Alt until Ctrl is released (see altTabStep)
    if (e.ctrlKey && e.code === 'Tab') {
        e.preventDefault();
        altTabStep(e.shiftKey);
        return;
    }

    // The browser's paste keys (Ctrl/Cmd+V, Ctrl+Shift+V, Shift+Insert): hold
    // the key so onPaste can advertise host content the remote hasn't seen
    // before the remote app reads its clipboard (see the sync model above).
    // Unchanged content releases it at once; the timer covers a 'paste' event
    // that never fires. No preventDefault, or the browser fires no 'paste'.
    const pasteKey = ((e.ctrlKey || e.metaKey) && e.code === 'KeyV')
        || (e.shiftKey && !e.ctrlKey && e.code === 'Insert');
    if (pasteKey && (textClipboardEnabled || fileClipboardEnabled)) {
        if (heldPaste) sendHeldPaste(); // keep key order on a fast second press
        heldPaste = {
            mapping: SCANCODE_MAP[e.code],
            mods: MODIFIER_CODES.filter(c => keysDown.has(c)),
        };
        pasteKeyUp = e.code;
        pasteReplayTimer = setTimeout(sendHeldPaste, PASTE_KEYSTROKE_DELAY_MS);
        requestClipboardRead();
        return;
    }

    // Allow Ctrl+C/Cmd+C to pass through so the browser fires the native 'copy' event.
    if (!((e.ctrlKey || e.metaKey) && e.code === 'KeyC')) {
        e.preventDefault();
    }
    const mapping = SCANCODE_MAP[e.code];
    if (mapping) {
        session.send_keyboard(mapping[0], true, mapping[1]);
    }
}

function onKeyUp(e) {
    if (!session) return;
    e.preventDefault();
    // Letting go of Ctrl commits the app-switcher selection (see altTabStep).
    if (altTabHolding && (e.code === 'ControlLeft' || e.code === 'ControlRight')) {
        endAltTab();
    }
    keysDown.delete(e.code);
    // Swallow the keyup that pairs with a held paste key; sendHeldPaste sends it.
    if (pasteKeyUp === e.code) {
        pasteKeyUp = null;
        return;
    }
    const mapping = SCANCODE_MAP[e.code];
    if (mapping) {
        session.send_keyboard(mapping[0], false, mapping[1]);
    }
}

// Deliver a held paste key. A modifier released meanwhile has already reached
// the remote as a keyup, so it is pressed again around the key — otherwise a
// quick Ctrl+V tap arrives as a bare "v". Idempotent: onPaste, the ack and both
// timers all call this, and only the first finds a key to send.
function sendHeldPaste() {
    if (pasteReplayTimer) { clearTimeout(pasteReplayTimer); pasteReplayTimer = null; }
    const p = heldPaste;
    heldPaste = null;
    if (!p || !p.mapping || !session) return;
    const released = p.mods.filter(c => !keysDown.has(c));
    const send = (m, down) => session.send_keyboard(m[0], down, m[1]);
    for (const c of released) send(SCANCODE_MAP[c], true);
    send(p.mapping, true);
    send(p.mapping, false);
    for (const c of released.reverse()) send(SCANCODE_MAP[c], false);
}

function getCanvasCoords(e) {
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const scaleX = el.width / rect.width;
    const scaleY = el.height / rect.height;
    const off = el.__rdpOffset || { x: 0, y: 0 };
    return {
        x: Math.round((e.clientX - rect.left) * scaleX) + off.x,
        y: Math.round((e.clientY - rect.top) * scaleY) + off.y,
    };
}

function onMouseMove(e) {
    if (!session) return;
    const now = performance.now();
    if (now - lastMouseTime < MOUSE_THROTTLE_MS) return;
    lastMouseTime = now;
    const { x, y } = getCanvasCoords(e);
    session.send_mouse_move(x, y);
}

function onMouseDown(e) {
    if (!session) return;
    e.preventDefault();
    const { x, y } = getCanvasCoords(e);
    session.send_mouse_button(e.button, true, x, y);
}

function onMouseUp(e) {
    if (!session) return;
    e.preventDefault();
    const { x, y } = getCanvasCoords(e);
    session.send_mouse_button(e.button, false, x, y);
}

function onWheel(e) {
    if (!session) return;
    e.preventDefault();
    // Normalize deltaY/deltaX to RDP rotation units (120 = 1 detent).
    // deltaMode: 0=pixels, 1=lines, 2=pages. Accumulate between throttle ticks
    // so rapid trackpad events don't flood the remote with individual PDUs.
    const scale = e.deltaMode === 0 ? 1.2 : e.deltaMode === 1 ? 120 : 480;
    accWheelDeltaY -= e.deltaY * scale;
    accWheelDeltaX -= e.deltaX * scale;
    const now = performance.now();
    if (now - lastWheelTime < MOUSE_THROTTLE_MS) return;
    lastWheelTime = now;
    // Clamp to ±720 (6 detents) per throttle window to prevent scroll overshooting
    const dy = Math.round(Math.max(-720, Math.min(720, accWheelDeltaY)));
    const dx = Math.round(Math.max(-720, Math.min(720, accWheelDeltaX)));
    accWheelDeltaY = 0;
    accWheelDeltaX = 0;
    if (dy !== 0) session.send_mouse_wheel(false, dy);
    if (dx !== 0) session.send_mouse_wheel(true, dx);
}

function onWindowFocus() {
    checkHostClipboard(true);
}

// Paste event: the browser's only clipboard hand-over without the read
// permission, and a last check with it. Advertise content the session hasn't
// seen, then let the held key go once the remote acknowledges.
function onPaste(e) {
    if (pasteReplayTimer) { clearTimeout(pasteReplayTimer); pasteReplayTimer = null; }
    const d = e.clipboardData;
    if (!session || !wasm || !d || !clipChannelReady) { sendHeldPaste(); return; }

    const first = d.files?.[0];
    const file = fileClipboardEnabled && first && !first.type.startsWith('image/') ? first : null;
    const image = !file && textClipboardEnabled
        ? Array.from(d.items || []).find(i => i.type === 'image/png')?.getAsFile() : null;
    const text = !file && !image && textClipboardEnabled ? d.getData('text/plain') : '';
    const fp = file ? `f:${file.name}:${file.size}` : image ? `i:${image.size}` : text ? `t:${text}` : null;

    // Nothing we sync, or content the session already reflects (including an
    // in-session copy, which leaves the host clipboard as it was): the remote's
    // own clipboard is the one to paste, so just deliver the key.
    if (!fp || hostClipKnown(fp)) { sendHeldPaste(); return; }
    syncedHostFp = fp;

    if (text) { advertise(() => wasm.set_pending_clipboard(text, session), 'Text', text.length); return; }
    (file || image).arrayBuffer().then(buf => {
        if (!session) return;
        const bytes = new Uint8Array(buf);
        advertise(() => file
            ? wasm.set_pending_clipboard_file(file.name, bytes, session)
            : wasm.set_pending_clipboard_image(bytes, session), file ? 'File' : 'Image', bytes.length);
    }).catch(err => {
        console.warn('Clipboard paste to WASM failed:', err);
        sendHeldPaste();
    });
}

function onCopy(e) {
    if (!textClipboardEnabled) return;
    // Remote → Local clipboard sync.
    // When the user presses Ctrl+C in the web client, write cached remote
    // clipboard data to the local clipboard via the copy event's clipboardData.
    // This works on HTTP (no secure context needed).
    const text = window.__rdp_remote_clipboard_text;
    const image = window.__rdp_remote_clipboard_image;

    if (text) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', text);
    } else if (image) {
        // Note: clipboardData.setData only supports text types.
        // Image copy via copy event is not universally supported.
        // The WASM inline JS already attempts navigator.clipboard.write().
    }
}

// ── Dynamic desktop resize (MS-RDPEDISP) ─────────────────
// The desktop follows the browser viewport. Both the toolbar/Ctrl+Shift+F
// fullscreen toggle and F11 land here: F11 fires no fullscreenchange, but it
// does fire resize, so listening to both covers every route in one place.
//
// Every server we target supports this — Windows 8.1+, xrdp 0.9.16+, and GNOME
// Remote Desktop 43+ in extend mode (its mirror/screen-share mode never opens
// the channel, and rides on the client-side scaling below instead).
function setupResizeHandler() {
    window.addEventListener('resize', onViewportChanged);
    document.addEventListener('fullscreenchange', onViewportChanged);
}

function onViewportChanged() {
    if (!session) return;
    applyBridgeScale();              // track the window immediately...
    clearTimeout(resizeTimer);       // ...and ask the server once the gesture stops
    resizeTimer = setTimeout(sendResize, RESIZE_DEBOUNCE_MS);
}

// CSS-size the canvas toward the viewport without touching the backing store.
// Costs nothing on the RDP path (compositor only) and needs no input fix-ups:
// getCanvasCoords divides by el.width/rect.width, so mouse mapping follows.
function applyBridgeScale() {
    const c = document.getElementById('rdp-canvas');
    if (!c || !c.width || !c.height) return;
    // Logical size = backing store as it is meant to appear on screen; with the
    // High-DPI toggle the backing store is deliberately dpr times larger.
    // Measure the canvas itself rather than negotiatedDesktop: under
    // multi-monitor the negotiated desktop is the *combined* bounding box while
    // this canvas only holds the primary monitor, and fitting one to the other
    // squashes it (4480x1440 shape forced onto a 1920x1080 surface).
    const logicalW = c.width / sessionDpr;
    const logicalH = c.height / sessionDpr;
    const fit = Math.min(window.innerWidth / logicalW, window.innerHeight / logicalH);
    const scale = Math.min(SCALE_MAX, fit);
    c.style.width = Math.round(logicalW * scale) + 'px';
    c.style.height = Math.round(logicalH * scale) + 'px';
}

function setResizeStatus(text) {
    resizeStatus = text;
    const el = document.getElementById('hud-resize');
    if (el) el.textContent = text;
}

// The DisplayControl channel is open and the server's caps have arrived, so
// encode_resize works from now on. GNOME Remote Desktop's headless Remote Login
// redirects to a second daemon and only opens this channel seconds after the
// first frame, so a resize requested before now was dropped on the floor —
// re-send it rather than leaving the desktop at the stale size.
window.__rdp_display_control_ready = function() {
    dispReady = true;
    setResizeStatus('Ready');
    if (desiredSize && negotiatedDesktop &&
        (desiredSize.w !== negotiatedDesktop.w || desiredSize.h !== negotiatedDesktop.h)) {
        console.log('[resize] display control became ready — re-sending pending size');
        sendResize();
    }
};

function sendResize() {
    resizeTimer = null;
    if (!session) return;
    // Multi-monitor drives DisplayControl through apply_monitor_layout, and RAIL
    // sizes windows rather than a desktop — neither wants a single-monitor layout.
    if (multimonInUse || railInUse) return;

    let w = Math.round(window.innerWidth * sessionDpr);
    let h = Math.round(window.innerHeight * sessionDpr);
    // MS-RDPEDISP 2.2.2.2.1: 200..8192 on both axes, width MUST NOT be odd.
    // The spec's monitor-area cap is deliberately not enforced — read literally
    // (MaxNumMonitors * FactorA * FactorB) it yields ~1600 square pixels, and
    // neither FreeRDP nor IronRDP enforces it either.
    w = Math.max(200, Math.min(8192, w));
    h = Math.max(200, Math.min(8192, h));
    if (w % 2 !== 0) w -= 1;

    if (negotiatedDesktop && negotiatedDesktop.w === w && negotiatedDesktop.h === h) return;

    desiredSize = { w, h };
    if (!dispReady) {
        // Channel not up yet — __rdp_display_control_ready will flush this.
        console.log(`[resize] deferring ${w}x${h} until display control is ready`);
        setResizeStatus('Waiting for channel');
        return;
    }

    console.log(`[resize] requesting ${w}x${h}`);
    setResizeStatus(`Requesting ${w}×${h}`);
    session.resize(w, h);
    clearTimeout(resizeWatchdog);
    resizeWatchdog = setTimeout(() => {
        // The PDU went out but nothing came back. Seen on servers that accept
        // the channel and then ignore the layout; distinguishes "our request
        // never left" from "the server dropped it".
        console.warn(`[resize] no response to ${w}x${h} after ${RESIZE_ACK_TIMEOUT_MS}ms`);
        setResizeStatus('Ignored by server');
    }, RESIZE_ACK_TIMEOUT_MS);
}

// The server applied a new size — either an EGFX ResetGraphics or a completed
// Deactivation-Reactivation. The canvas backing store has already been resized
// in wasm; drop the interim scaling back to 1:1 and refresh the readout.
window.__rdp_desktop_resized = function(w, h) {
    console.log(`[resize] server applied ${w}x${h}`);
    clearTimeout(resizeWatchdog);
    resizeWatchdog = null;
    negotiatedDesktop = { w, h };
    if (resBadge) resBadge.textContent = `${w}×${h}`;
    setResizeStatus(`OK ${w}×${h}`);
    applyBridgeScale();
};

// ── Multi-Monitor (Window Management API) ────────────────
// One WASM session drives N same-origin windows: the main page shows the primary
// monitor, one popup per secondary display. The session paints each window's
// canvas (same-origin → in-process) and each window forwards input back, offset
// into the combined-desktop coordinate space.

function multimonSupported() {
    return typeof window.getScreenDetails === 'function' && window.isSecureContext;
}

// Acquire ScreenDetails once. getScreenDetails() needs transient user activation
// to show the window-management permission prompt the first time, so this MUST be
// called from within a user gesture (the connect click) before any await consumes
// the activation — otherwise it throws NotAllowedError. Idempotent; once granted,
// later calls resolve without a prompt.
async function ensureScreenDetails() {
    if (screenDetailsObj) return;
    screenDetailsObj = await window.getScreenDetails();
    screenDetailsObj.addEventListener('screenschange', onScreensChange);
}

// Enumerate physical screens and build a normalized layout.
// The screen the browser is currently on is designated the RDP primary — this
// prevents any secondary popup from opening on top of the main browser window.
// Coordinates are normalized so min(left,top) = 0, which supports monitors in
// any direction relative to the browser's screen (left, right, above, below).
async function buildMonitorLayout() {
    await ensureScreenDetails();
    const screens = screenDetailsObj.screens;
    // Prefer currentScreen (where the browser lives) as the RDP primary so that
    // no popup ever collides with the main browser window.
    const primary = screenDetailsObj.currentScreen || screens.find((s) => s.isPrimary) || screens[0];

    let layout = screens.map((s) => ({
        screen: s,
        left: s.left - primary.left,
        top:  s.top  - primary.top,
        width: s.width,
        height: s.height,
        primary: s === primary,
    }));

    // Shift the entire layout so the top-left corner of the bounding box is at
    // (0,0). This turns any negative offsets (monitors to the left or above the
    // browser's screen) into valid non-negative RDP coordinates.
    const minLeft = Math.min(...layout.map((m) => m.left));
    const minTop  = Math.min(...layout.map((m) => m.top));
    if (minLeft < 0 || minTop < 0) {
        layout = layout.map((m) => ({ ...m, left: m.left - minLeft, top: m.top - minTop }));
    }

    const flat = [];
    for (const m of layout) flat.push(m.left, m.top, m.width, m.height, m.primary ? 1 : 0);
    console.log('[multimon] layout', layout.map((m) =>
        `${m.width}x${m.height}@(${m.left},${m.top})${m.primary ? '*' : ''}`
    ).join('  '));
    return { flat: Int32Array.from(flat), layout };
}

// Open one popup window per secondary monitor, placed over that screen.
function openSecondaryPopups(layout) {
    teardownMonitorWindows();
    for (const m of layout) {
        if (m.primary) continue;
        const s = m.screen;
        const features = `popup,left=${s.availLeft},top=${s.availTop},width=${s.availWidth},height=${s.availHeight}`;
        const win = window.open('', `rdp-monitor-${m.left}-${m.top}`, features);
        if (!win) {
            console.warn('[multimon] popup blocked for a secondary display; allow popups for this site.');
            continue;
        }
        win.document.title = window.__APP_NAME || 'Remote Display';
        const style = win.document.createElement('style');
        style.textContent = 'html,body{margin:0;height:100%;background:#000;overflow:hidden;cursor:none}'
            + 'body{display:grid;place-items:center}canvas{display:block}';
        win.document.head.appendChild(style);
        const c = win.document.createElement('canvas');
        win.document.body.appendChild(c);
        monitorPopups.push({ win, canvas: c, monitor: m });
    }
}

// Declare the full surface set to the session (primary = main canvas, secondaries
// = popup canvases) and wire each window's input + fullscreen.
function setupMonitorSurfaces(layout) {
    if (!session) return;
    const primary = layout.find((m) => m.primary) || layout[0];

    session.clear_surfaces();
    // Primary surface at its actual position in the normalized combined desktop.
    // After normalization this may be non-zero when monitors exist to its left/above.
    canvas.__rdpOffset = { x: primary.left, y: primary.top };
    session.add_surface(canvas, primary.left, primary.top, primary.width, primary.height);

    for (const p of monitorPopups) {
        const m = p.monitor;
        session.add_surface(p.canvas, m.left, m.top, m.width, m.height);
        fitPopupCanvas(p);
        p.win.addEventListener('resize', () => fitPopupCanvas(p));
        attachCanvasMouse(p.canvas, m.left, m.top);
        setupDocInput(p.win.document, p.win);
        enableClickFullscreen(p.win, m.screen);
    }
}

// Letterbox a popup's canvas to its monitor's aspect ratio. Until the first
// click fullscreens it the popup viewport is the screen's work area minus
// browser chrome, so stretching to 100vw/100vh squashes the image. The CSS box
// must equal the drawn image because getCanvasCoords maps input through
// el.width / rect.width.
function fitPopupCanvas(p) {
    const c = p.canvas;
    if (!c.width || !c.height) return;
    const fit = Math.min(p.win.innerWidth / c.width, p.win.innerHeight / c.height);
    c.style.width = Math.round(c.width * fit) + 'px';
    c.style.height = Math.round(c.height * fit) + 'px';
}

// Fullscreen a popup on its screen on first interaction. requestFullscreen needs
// a user gesture, which we don't have after the async connect — so defer it to
// the first click inside the popup. Until then the window is just sized to the
// screen's work area (with browser chrome).
function enableClickFullscreen(win, screen) {
    const go = () => {
        try {
            const el = win.document.documentElement;
            const p = el.requestFullscreen ? el.requestFullscreen({ screen }) : null;
            if (p && p.catch) p.catch(() => {});
        } catch (_) {}
    };
    win.document.addEventListener('mousedown', go, { once: true });
}

// Close all secondary popups (e.g. on disconnect or before a relayout).
function teardownMonitorWindows() {
    for (const p of monitorPopups) {
        try { p.win.close(); } catch (_) {}
    }
    monitorPopups = [];
}

// React to a physical-arrangement change on a live multi-monitor session:
// rebuild the layout, re-open popups, push the new layout over DisplayControl,
// and re-declare surfaces.
async function onScreensChange() {
    if (!multimonInUse || !session) return;
    let build;
    try { build = await buildMonitorLayout(); } catch (_) { return; }
    if (!build || build.layout.length < 2) return;
    console.log('[multimon] screens changed — applying new layout');
    openSecondaryPopups(build.layout);
    session.apply_monitor_layout(build.flat);
    setupMonitorSurfaces(build.layout);
}

// ── Special Keys ─────────────────────────────────────────
function sendCtrlAltDel() {
    if (!session) return;
    // Press Ctrl, Alt, Del
    session.send_keyboard(0x1D, true, false);  // Ctrl down
    session.send_keyboard(0x38, true, false);  // Alt down
    session.send_keyboard(0x53, true, true);   // Del down (extended)
    // Release in reverse
    session.send_keyboard(0x53, false, true);  // Del up
    session.send_keyboard(0x38, false, false); // Alt up
    session.send_keyboard(0x1D, false, false); // Ctrl up
}

// One-shot: the switcher flashes and Windows drops straight to the previous
// window. That is what the toolbar button should do — a click cannot hold Alt.
function sendAltTab() {
    if (!session) return;
    session.send_keyboard(0x38, true, false);  // Alt down
    session.send_keyboard(0x0F, true, false);  // Tab down
    session.send_keyboard(0x0F, false, false); // Tab up
    session.send_keyboard(0x38, false, false); // Alt up
}

// Held: Windows only draws the app switcher while Alt stays down, so releasing
// it with the Tab press (as the one-shot does) just toggles the last two
// windows. Keep Alt down for as long as the user holds Ctrl, and send a Tab
// press per Ctrl+Tab, which is exactly what a real Alt+Tab does.
function altTabStep(shift) {
    if (!session) return;
    if (!altTabHolding) {
        session.send_keyboard(0x1D, false, false); // Ctrl up — the remote must see pure Alt+Tab
        session.send_keyboard(0x1D, false, true);  // ...both of them
        session.send_keyboard(0x38, true, false);  // Alt down, and it stays down
        altTabHolding = true;
    }
    if (shift) session.send_keyboard(0x2A, true, false);   // Shift down — step backwards
    session.send_keyboard(0x0F, true, false);  // Tab down
    session.send_keyboard(0x0F, false, false); // Tab up
    if (shift) session.send_keyboard(0x2A, false, false);
}

function endAltTab() {
    if (!altTabHolding) return;
    altTabHolding = false;
    if (session) session.send_keyboard(0x38, false, false); // Alt up — commits the selection
}

// ── Toolbar ──────────────────────────────────────────────
btnCad.addEventListener('click', sendCtrlAltDel);
btnAltTab.addEventListener('click', sendAltTab);
btnFullscreen.addEventListener('click', toggleFullscreen);
btnDisconnect.addEventListener('click', disconnect);

function showToolbar() {
    if (toolbarForcedHidden) return;
    toolbar.classList.add('visible');
    resetToolbarHide();
}

function resetToolbarHide() {
    clearTimeout(toolbarTimeout);
    if (toolbarPinned) return;
    toolbarTimeout = setTimeout(() => {
        if (document.fullscreenElement) {
            toolbar.classList.remove('visible');
        }
    }, 3000);
}

// ── Toolbar placement ────────────────────────────────────
try {
    const saved = JSON.parse(localStorage.getItem('rdp_toolbar_pos') || 'null');
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) toolbarPos = saved;
} catch (_) { /* malformed entry — fall back to the default position */ }

// Keep the bar fully on screen. Re-run on resize and fullscreen changes, or a
// bar parked near an edge ends up unreachable on a smaller viewport.
function applyToolbarPos() {
    if (!toolbarPos) {
        toolbar.classList.remove('moved');
        toolbar.style.left = '';
        toolbar.style.top = '';
        return;
    }
    toolbar.classList.add('moved');
    const r = toolbar.getBoundingClientRect();
    if (r.width) {   // zero while display:none — clamp on the next show instead
        toolbarPos = {
            x: Math.min(Math.max(0, toolbarPos.x), Math.max(0, window.innerWidth - r.width)),
            y: Math.min(Math.max(0, toolbarPos.y), Math.max(0, window.innerHeight - r.height)),
        };
    }
    toolbar.style.left = `${toolbarPos.x}px`;
    toolbar.style.top = `${toolbarPos.y}px`;
}

let dragPointerId = null;
let dragOffsetX = 0;
let dragOffsetY = 0;

toolbarGrip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const r = toolbar.getBoundingClientRect();
    dragOffsetX = e.clientX - r.left;
    dragOffsetY = e.clientY - r.top;
    dragPointerId = e.pointerId;
    // Capture the pointer on the grip: without it the move/up events land on
    // the canvas underneath and are forwarded as remote mouse input, so
    // dragging the bar would also drag something inside the session.
    toolbarGrip.setPointerCapture(e.pointerId);
    toolbar.classList.add('dragging');
});

toolbarGrip.addEventListener('pointermove', (e) => {
    if (dragPointerId !== e.pointerId) return;
    e.preventDefault();
    toolbarPos = { x: e.clientX - dragOffsetX, y: e.clientY - dragOffsetY };
    applyToolbarPos();
    resetToolbarHide();
});

function endToolbarDrag(e) {
    if (dragPointerId !== e.pointerId) return;
    dragPointerId = null;
    toolbar.classList.remove('dragging');
    try { toolbarGrip.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
    if (toolbarPos) localStorage.setItem('rdp_toolbar_pos', JSON.stringify(toolbarPos));
}
toolbarGrip.addEventListener('pointerup', endToolbarDrag);
toolbarGrip.addEventListener('pointercancel', endToolbarDrag);

// Double-click the grip to put the bar back where it started.
toolbarGrip.addEventListener('dblclick', () => {
    toolbarPos = null;
    localStorage.removeItem('rdp_toolbar_pos');
    applyToolbarPos();
    showToolbar();
});

function applyToolbarPinned() {
    btnPin.setAttribute('aria-pressed', toolbarPinned ? 'true' : 'false');
    btnPin.title = toolbarPinned ? 'Unpin toolbar (allow auto-hide)' : 'Pin toolbar (stops auto-hide)';
    if (toolbarPinned) {
        clearTimeout(toolbarTimeout);
        showToolbar();
    } else {
        resetToolbarHide();
    }
}

btnPin.addEventListener('click', () => {
    toolbarPinned = !toolbarPinned;
    localStorage.setItem('rdp_toolbar_pinned', toolbarPinned ? '1' : '0');
    applyToolbarPinned();
});

function toggleToolbarHidden() {
    toolbarForcedHidden = !toolbarForcedHidden;
    if (toolbarForcedHidden) {
        clearTimeout(toolbarTimeout);
        toolbar.classList.remove('visible');
    } else {
        showToolbar();
    }
}

// Shown on the first connected session only. Dragging and Ctrl+Shift+H leave no
// trace in the UI, so without this they are features nobody finds.
function maybeShowToolbarHint() {
    if (localStorage.getItem('rdp_toolbar_hint_seen') === '1') return;
    if (toolbarPos) {            // already moved it, so they found it themselves
        dismissToolbarHint();
        return;
    }
    toolbarHint.hidden = false;
    showToolbar();               // the hint points at the bar, so show the bar
}

function dismissToolbarHint() {
    toolbarHint.hidden = true;
    try {
        localStorage.setItem('rdp_toolbar_hint_seen', '1');
    } catch (_) { /* private mode — worst case they see it again next time */ }
}

btnToolbarHintDismiss.addEventListener('click', dismissToolbarHint);

window.addEventListener('resize', applyToolbarPos);
document.addEventListener('fullscreenchange', applyToolbarPos);
applyToolbarPos();
applyToolbarPinned();

// Show toolbar when mouse is near top edge
document.addEventListener('mousemove', (e) => {
    if (!canvasContainer.hidden && e.clientY < 10) {
        showToolbar();
    }
});

function toggleFullscreen() {
    if (document.fullscreenElement) {
        document.exitFullscreen();
    } else {
        document.documentElement.requestFullscreen();
    }
}

// ── Keyboard Lock ────────────────────────────────────────
// In fullscreen, route the shortcuts the browser would otherwise eat — Escape,
// Alt+Tab, Ctrl+W/T/N — to the session instead, which is what a remote desktop
// is expected to do. Requires a secure context, so over plain HTTP on a LAN
// `navigator.keyboard` is simply undefined and we carry on without it.
// Escape still leaves fullscreen, but the user has to hold it rather than tap
// it; that escape hatch is guaranteed by the browser and cannot be removed.
async function applyKeyboardLock() {
    if (!navigator.keyboard || !navigator.keyboard.lock) return;
    try {
        if (document.fullscreenElement) {
            await navigator.keyboard.lock();   // no argument = every capturable key
            maybeShowFullscreenHint();
        } else {
            navigator.keyboard.unlock();
        }
    } catch (_) { /* best effort — an unlocked fullscreen is still usable */ }
}

document.addEventListener('fullscreenchange', applyKeyboardLock);

// One-time, like the toolbar hint: the behaviour change (Alt+Tab/Ctrl+W go to
// the remote, Escape needs a hold) is invisible until it surprises someone, so
// say so once on the first fullscreen entry that actually captured the
// keyboard — not at connect, since nothing has changed yet at that point.
function maybeShowFullscreenHint() {
    if (localStorage.getItem('rdp_fullscreen_hint_seen') === '1') return;
    fullscreenHint.hidden = false;
}

function dismissFullscreenHint() {
    fullscreenHint.hidden = true;
    try {
        localStorage.setItem('rdp_fullscreen_hint_seen', '1');
    } catch (_) { /* private mode — worst case they see it again next time */ }
}

btnFullscreenHintDismiss.addEventListener('click', dismissFullscreenHint);

function disconnect() {
    isUserDisconnect = true;
    cancelReconnect();
    if (session) {
        session.shutdown();
        session = null;
    }
    savedCredentials = null;
    cleanupSession();
}

function cleanupSession() {
    canvasContainer.hidden = true;
    reconnectOverlay.hidden = true;
    perfHud.hidden = true;
    hudVisible = false;
    toolbar.hidden = true;
    toolbar.classList.remove('visible');
    toolbarForcedHidden = false;
    toolbarHint.hidden = true;
    fullscreenHint.hidden = true;
    if (navigator.keyboard && navigator.keyboard.unlock) {
        try { navigator.keyboard.unlock(); } catch (_) { /* nothing held */ }
    }
    loginScreen.hidden = false;
    setConnecting(false);
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }
    // Multi-monitor: close secondary windows and stop tracking screen changes.
    teardownMonitorWindows();
    multimonInUse = false;
    // RemoteApp: drop all window canvases and restore the desktop canvas.
    teardownRailWindows();
    if (screenDetailsObj) {
        try { screenDetailsObj.removeEventListener('screenschange', onScreensChange); } catch (_) {}
        screenDetailsObj = null;
    }
    // Remove input handlers
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', releaseAllModifiers);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('paste', onPaste);
    document.removeEventListener('copy', onCopy);
    resetClipboardState();
    lastWheelTime = 0; accWheelDeltaY = 0; accWheelDeltaX = 0;
    lastFrameTimestamp = 0;
    // Stop stats interval
    if (statsInterval) { clearInterval(statsInterval); statsInterval = null; }
    prevRxBytes = 0;
    prevTxBytes = 0;
    altTabHolding = false;
    const fileToast = document.getElementById('rdp-file-toast');
    if (fileToast) fileToast.hidden = true;
    // Close audio context and tear down the worklet graph
    if (audioDecoder) {
        try { audioDecoder.close(); } catch (_) {}
        audioDecoder = null;
        audioDecoderCodec = null;
        audioDecoderRate = 0;
        audioDecoderChannels = 0;
        audioPts = 0;
    }
    if (audioWorkletNode) {
        try { audioWorkletNode.disconnect(); } catch (_) {}
        audioWorkletNode = null;
    }
    currentAudioCodec = '--';
    if (hudAudioCodec) hudAudioCodec.textContent = audioEnabled ? '--' : 'Off';
    if (audioContext) {
        audioContext.close().catch(() => {});
        audioContext = null;
        audioGain = null;
        audioWorkletReady = false;
        audioFormat = null;
    }
    dispReady = false;
    desiredSize = null;
    negotiatedDesktop = null;
    clearTimeout(resizeTimer); resizeTimer = null;
    clearTimeout(resizeWatchdog); resizeWatchdog = null;
    setResizeStatus('--');
    // Close any per-surface AVC420 decoders left over from the ended session.
    for (const entry of avc420Decoders.values()) {
        try { entry.decoder.close(); } catch (_) {}
    }
    avc420Decoders.clear();
}

// ── Auto-Reconnection ────────────────────────────────────

function cancelReconnect() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    reconnectAttempt = 0;
    flapCount = 0;
}

async function attemptReconnect() {
    if (!savedCredentials || isUserDisconnect) return;
    if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
        reconnectStatus.textContent = 'Could not reconnect. Please log in again.';
        setTimeout(() => {
            cancelReconnect();
            savedCredentials = null;
            cleanupSession();
        }, 3000);
        return;
    }

    const delay = RECONNECT_DELAYS[reconnectAttempt] || 32000;
    reconnectAttempt++;
    reconnectStatus.textContent = `Attempt ${reconnectAttempt}/${MAX_RECONNECT_ATTEMPTS} — retrying in ${delay / 1000}s...`;

    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (!savedCredentials || isUserDisconnect) return;

        reconnectStatus.textContent = `Attempt ${reconnectAttempt}/${MAX_RECONNECT_ATTEMPTS} — connecting...`;
        try {
            // Clean up old session
            session = null;
            document.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('keyup', onKeyUp, true);
            window.removeEventListener('blur', releaseAllModifiers);
            window.removeEventListener('focus', onWindowFocus);
            document.removeEventListener('paste', onPaste);
            document.removeEventListener('copy', onCopy);
            resetClipboardState();
            lastWheelTime = 0; accWheelDeltaY = 0; accWheelDeltaX = 0;
            lastFrameTimestamp = 0;

            if (savedCredentials.provider) {
                await connectWithProvider({ userGesture: savedCredentials.userGesture });
            } else {
                const { username, password, domain } = savedCredentials;
                await doConnect(username, password, domain);
            }
            // Success — overlay hidden by doConnect
        } catch (err) {
            if (err instanceof ProviderAuthError) {
                // The provider session ended: reconnecting can't succeed.
                cancelReconnect();
                savedCredentials = null;
                cleanupSession();
                showError(MSG_PROVIDER_EXPIRED);
                return;
            }
            if (err instanceof ProviderSignInError) {
                // Fresh credentials were rejected too: more attempts won't help.
                cancelReconnect();
                savedCredentials = null;
                cleanupSession();
                fallBackToManualLogin(MSG_PROVIDER_REJECTED);
                return;
            }
            // ProviderUnavailableError counts as a failed attempt (backoff).
            console.warn(`Reconnect attempt ${reconnectAttempt} failed:`, err);
            attemptReconnect();
        }
    }, delay);
}

btnCancelReconnect.addEventListener('click', () => {
    cancelReconnect();
    savedCredentials = null;
    cleanupSession();
});

// Called by WASM when the RDP session ends
window.__rdp_session_ended = function(reason) {
    console.log('Session ended, reason:', reason);
    session = null;

    // Deferred RDP Server Redirection (e.g. GNOME Remote Desktop's headless
    // "Remote Login" mode handing off from its greeter-level daemon to the
    // real per-user session). This is a protocol-mandated hop, not a failure —
    // reconnect immediately with no backoff and don't count it against the
    // normal reconnect-attempt limit (keep it distinct from the flap-detection
    // logic below, which is about session-eviction takeover wars).
    if (reason === 'redirected') {
        (async () => {
            try {
                await doConnectRedirected();
            } catch (err) {
                console.error('Redirected reconnect failed:', err);
                showError('Failed to complete the server redirect: ' + (err && err.message ? err.message : err));
                cleanupSession();
            }
        })();
        return;
    }

    // RAIL: the published app exiting logs the session off host-side. If every
    // app window was already gone when the session ended, that's a normal app
    // exit, not a failure — land back on login quietly and never auto-reconnect
    // (a reconnect would relaunch the application the user just closed).
    if (railInUse && railWindows.size === 0 && !isUserDisconnect &&
        (reason === 'server_disconnect' || reason === 'connection_lost')) {
        cancelReconnect();
        cleanupSession();
        showToast('Application closed — session ended.');
        return;
    }

    // Server evicted us because a new connection took over this machine. On a
    // single-session host (Windows client, same xrdp user) reconnecting would
    // evict whoever connected after us — the two clients ping-pong and the flood
    // of connections can crash the host. Exit gracefully with a warning instead.
    if (reason === 'session_replaced' && !isUserDisconnect) {
        cancelReconnect();
        cleanupSession();
        showError('Your session was taken over by a new connection to this machine. Not reconnecting.');
        return;
    }

    // Other server-initiated disconnects (logoff, admin action) — the host wanted
    // us gone, so don't fight it. Back to login, no reconnect.
    if (reason === 'server_disconnect' && !isUserDisconnect) {
        cancelReconnect();
        cleanupSession();
        showError('The remote host ended the session.');
        return;
    }

    if (reason === 'connection_lost' && savedCredentials && !isUserDisconnect) {
        // If the session dropped almost immediately after connecting, treat it as
        // a flap (likely a takeover war or a host that keeps rejecting us) and
        // stop after a couple — reconnecting fast only makes it worse.
        const uptime = Date.now() - connectedAt;
        if (uptime < FLAP_WINDOW_MS) {
            flapCount++;
            if (flapCount >= MAX_FLAPS) {
                cancelReconnect();
                cleanupSession();
                showError('The connection keeps dropping right after connecting — another session may have taken over this machine, or the host is unavailable.');
                return;
            }
        } else {
            flapCount = 0; // a stable session dropped — a genuine network blip
        }
        // Unexpected disconnect — try to reconnect. Close frozen secondary windows
        // during the backoff; the reconnect's doConnect re-opens them if multi-
        // monitor is still in use.
        teardownMonitorWindows();
        reconnectOverlay.hidden = false;
        toolbar.hidden = true;
        attemptReconnect();
    } else {
        // User-initiated or unrecoverable — go to login
        cleanupSession();
    }
};

// ── Stats Interval (FPS + HUD) ───────────────────────────
function startStatsInterval() {
    if (statsInterval) clearInterval(statsInterval);
    prevRxBytes = session ? session.rx_bytes : 0;
    prevTxBytes = session ? session.tx_bytes : 0;

    statsInterval = setInterval(() => {
        // Update FPS badge (always visible in toolbar)
        fpsBadge.textContent = `${frameCount} FPS`;
        const currentFps = frameCount;
        frameCount = 0;

        // Active codec badge (always visible in toolbar) — live from negotiation.
        if (session && codecBadge) codecBadge.textContent = session.video_codec;

        // Update HUD if visible
        if (!hudVisible || !session) return;

        const rxBytes = session.rx_bytes;
        const txBytes = session.tx_bytes;
        const dlSpeed = rxBytes - prevRxBytes;
        const ulSpeed = txBytes - prevTxBytes;
        prevRxBytes = rxBytes;
        prevTxBytes = txBytes;

        hudFps.textContent = currentFps;
        hudDlSpeed.textContent = formatSpeed(dlSpeed);
        hudUlSpeed.textContent = formatSpeed(ulSpeed);
        hudTotalRx.textContent = formatSize(rxBytes);
        hudTotalTx.textContent = formatSize(txBytes);
        hudResolution.textContent = multimonInUse
            ? `${session.width}×${session.height} (${monitorPopups.length + 1} mon)`
            : `${session.width}×${session.height}`;
        hudCodec.textContent = session.video_codec;
        updateClipboardHud();

        // Proxy latency (browser ↔ Rust server HTTP). Relative, so it resolves
        // under --base-path like /ws does: an absolute '/ping' there hit whatever
        // serves the site root. Uncached, or a cache answers instead of us.
        const pingStart = performance.now();
        fetch('ping', { cache: 'no-store' }).then((res) => {
            hudLatency.textContent = res.ok ? `${Math.round(performance.now() - pingStart)} ms` : '-- ms';
        }).catch(() => {
            hudLatency.textContent = '-- ms';
        });

        // Frame age: how stale the current display is. Near 1000/fpsCap ms during
        // active rendering; grows when screen is idle or WASM is backlogged.
        if (lastFrameTimestamp > 0) {
            hudFrameAge.textContent = `${Math.round(performance.now() - lastFrameTimestamp)} ms`;
        }
    }, 1000);
}

function formatSpeed(bytesPerSec) {
    if (bytesPerSec >= 1048576) return `${(bytesPerSec / 1048576).toFixed(1)} MB/s`;
    if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
    return `${bytesPerSec} B/s`;
}

function formatSize(bytes) {
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${bytes} B`;
}

// Called from WASM on each graphics update
window.__rdp_frame = function() {
    frameCount++;
    lastFrameTimestamp = performance.now();
};

// ── RemoteApp (RAIL) window manager ──────────────────────
// Each remote top-level window is an absolutely-positioned <canvas> inside
// #rail-desktop. WASM paints each via its own surface (framebuffer region at the
// window's server coordinates), so windows composite with correct overlap.
const SW_HIDE = 0, SW_SHOWMINIMIZED = 2;
const SC_MAXIMIZE = 0xF030, SC_RESTORE = 0xF120;
// Multi-app: when the admin published more than one app, run a windowed desktop
// with a taskbar + launcher (no auto-maximize). A single published app keeps the
// fill-the-canvas maximize behavior.
const railWindowedMode = remoteAppCatalog.length > 1;
let railMaximizedFirst = false; // one-shot: auto-maximize the app's main window
// The host also sends the session's own shell windows (Rdptray, Program
// Manager, a handful of helpers) and they live as long as the session does, so
// neither "the first active window" (that is Rdptray) nor "every window gone"
// tracks the app. They do have a tell: every one is hidden or has zero area.
// Their order relative to our exec result is not fixed — on a reattach they
// can arrive after it — so the app is recognised by being on screen, not by
// when it appeared.
let railHadAppWindow = false;   // something has been on screen at least once
let railActiveId = null;        // last ACTIVE_WND; it can arrive before the window
let railExitTimer = null;       // debounce for app-closed → session end
let railTaskbarInit = false;

// Rebuild the WASM surface list from the currently-visible windows, then repaint.
// Called on any geometry/visibility/set change — low-rate (server-throttled), so
// it stays off the paint hot path.
function rebuildRailSurfaces() {
    if (!session) return;
    session.clear_surfaces();
    for (const w of railWindows.values()) {
        if (w.hidden) continue;
        session.add_surface(w.canvas, w.x, w.y, w.w, w.h);
    }
    session.repaint();
}

// ── RemoteApp taskbar (auto-hide, bottom edge) ───────────
// Lists titled top-level windows (icon + title, click to focus/restore) and, in
// multi-app mode, a launcher that Client-Execs catalog apps into the session.
// Auto-hidden so a maximized app fills the canvas; revealed on bottom-edge hover.
const railTaskbar = document.getElementById('rail-taskbar');
const railTaskbarZone = document.getElementById('rail-taskbar-zone');
const railTaskbarItems = document.getElementById('rail-taskbar-items');
const railLauncher = document.getElementById('rail-launcher');
const railLauncherMenu = document.getElementById('rail-launcher-menu');
let railTaskbarFlashTimer = null;

function initRailTaskbar() {
    railTaskbar.hidden = false;
    railTaskbarZone.hidden = false;
    if (railTaskbarInit) return;
    railTaskbarInit = true;
    railTaskbarZone.addEventListener('mouseenter', () => railTaskbar.classList.add('visible'));
    railTaskbar.addEventListener('mouseenter', () => railTaskbar.classList.add('visible'));
    railTaskbar.addEventListener('mouseleave', () => { railTaskbar.classList.remove('visible'); railLauncherMenu.hidden = true; });
    if (remoteAppCatalog.length >= 1) {
        railLauncher.hidden = false;
        railLauncher.addEventListener('click', () => {
            if (!railLauncherMenu.hidden) { railLauncherMenu.hidden = true; return; }
            railLauncherMenu.innerHTML = '';
            for (const app of remoteAppCatalog) {
                const b = document.createElement('button');
                b.className = 'rail-launcher-item';
                b.textContent = app.name;
                b.addEventListener('click', () => {
                    if (session) session.rail_exec(app.program, '', '');
                    railLauncherMenu.hidden = true;
                });
                railLauncherMenu.appendChild(b);
            }
            railLauncherMenu.hidden = false;
        });
    }
}

// Briefly reveal the taskbar (e.g. when a window minimizes, so the user sees
// where it went).
function flashRailTaskbar() {
    railTaskbar.classList.add('visible');
    clearTimeout(railTaskbarFlashTimer);
    railTaskbarFlashTimer = setTimeout(() => railTaskbar.classList.remove('visible'), 2200);
}

// Create/update the taskbar button for a titled window. Untitled windows
// (menus, tooltips) get no button, keeping the taskbar to real app windows.
function railTaskbarUpsert(id, title) {
    const win = railWindows.get(id);
    if (!win) return;
    if (!win.taskBtn) {
        if (!title) return;
        const btn = document.createElement('button');
        btn.className = 'rail-task-btn';
        const img = document.createElement('img');
        img.className = 'rail-task-icon';
        img.alt = '';
        if (win.iconUrl) img.src = win.iconUrl;
        const span = document.createElement('span');
        span.className = 'rail-task-label';
        btn.append(img, span);
        btn.addEventListener('click', () => {
            if (!session) return;
            session.rail_activate(id >>> 0);
            if (win.hidden) session.rail_sys_command(id >>> 0, SC_RESTORE);
        });
        railTaskbarItems.appendChild(btn);
        win.taskBtn = btn;
        win.taskIcon = img;
        win.taskLabel = span;
    }
    if (title) {
        win.taskLabel.textContent = title;
        win.taskBtn.title = title;
    }
}

function railTaskbarSetActive(id) {
    for (const [wid, w] of railWindows) {
        if (w.taskBtn) w.taskBtn.classList.toggle('active', wid === (id >>> 0));
    }
}

// window.__rdp_rail_window(id, isNew, hasPos, x, y, hasSize, w, h, showState, title, visRects)
window.__rdp_rail_window = function(id, isNew, hasPos, x, y, hasSize, w, h, showState, title, visRects) {
    let win = railWindows.get(id);
    let structural = false; // did the surface set / geometry change?

    if (!win) {
        const el = document.createElement('div');
        el.className = 'rail-window';
        const c = document.createElement('canvas');
        el.appendChild(c);
        railDesktop.appendChild(el);
        attachCanvasMouse(c, 0, 0);
        // Focus the window on press before the click reaches the server-drawn chrome.
        c.addEventListener('mousedown', () => { if (session) session.rail_activate(id >>> 0); }, true);
        win = { el, canvas: c, x: 0, y: 0, w: 0, h: 0, hidden: false, withdrawn: false };
        railWindows.set(id, win);
        structural = true;
    }

    if (hasPos && (win.x !== x || win.y !== y)) {
        win.x = x; win.y = y;
        win.el.style.transform = `translate(${x}px, ${y}px)`;
        win.canvas.__rdpOffset = { x, y };
        structural = true;
    }
    if (hasSize && (win.w !== w || win.h !== h)) {
        win.w = w; win.h = h;
        win.canvas.width = w;
        win.canvas.height = h;
        win.canvas.style.width = `${w}px`;
        win.canvas.style.height = `${h}px`;
        win.canvas.__rdpOffset = { x: win.x, y: win.y };
        structural = true;
    }
    if (isNew) {
        win.el.style.transform = `translate(${win.x}px, ${win.y}px)`;
    }

    if (showState !== -1) {
        // Withdrawn (SW_HIDE) is not the same as minimized: a minimized app is
        // still running in front of the user, a hidden helper window is not.
        win.withdrawn = showState === SW_HIDE;
        const nowHidden = showState === SW_HIDE || showState === SW_SHOWMINIMIZED;
        if (nowHidden !== win.hidden) {
            win.hidden = nowHidden;
            win.el.hidden = nowHidden;
            structural = true;
            if (win.taskBtn) win.taskBtn.classList.toggle('minimized', nowHidden);
            if (nowHidden && showState === SW_SHOWMINIMIZED) flashRailTaskbar();
        }
    }

    // Visibility rects (non-rectangular / occluded region) → CSS clip-path,
    // relative to the window origin. Empty ⇒ no clip.
    if (visRects && visRects.length >= 8) {
        const polys = [];
        for (let i = 0; i + 3 < visRects.length; i += 4) {
            const l = visRects[i] - win.x, t = visRects[i + 1] - win.y;
            const r = visRects[i + 2] - win.x, b = visRects[i + 3] - win.y;
            polys.push(`${l}px ${t}px, ${r}px ${t}px, ${r}px ${b}px, ${l}px ${b}px`);
        }
        // Multiple rects: union via evenodd is not expressible in one polygon;
        // fall back to the bounding clip (tightens reveals without artifacts).
        win.canvas.style.clipPath = polys.length ? `polygon(${polys[0]})` : 'none';
    }

    if (title != null) win.el.title = title;
    railTaskbarUpsert(id, title);

    if (railOnScreen(win)) {
        railHadAppWindow = true;
        if (railExitTimer) { clearTimeout(railExitTimer); railExitTimer = null; }
        if ((id >>> 0) === railActiveId) maximizeFirstRailWindow(id);
    } else {
        scheduleRailExitCheck();
    }

    if (structural) rebuildRailSurfaces();
};

// One-shot: activate + maximize the app's main window so it fills the canvas.
// The RAIL work area we declared equals the canvas size, so SC_MAXIMIZE is an
// exact server-side fit — no client scaling, no blur, no per-frame cost.
// ponytail: maximizes the first window the server marks foreground (ACTIVE_WND).
// The window must already exist locally (has() filters the 0xFFFFFFFF "desktop
// deactivated" order); dialogs/child windows keep their natural size.
function maximizeFirstRailWindow(id) {
    // Multi-app runs windowed (taskbar + launcher), so never auto-maximize.
    if (railWindowedMode) return;
    // The host marks Rdptray active before the app exists; it is hidden, so this
    // also keeps us from maximizing it.
    const win = railWindows.get(id);
    if (railMaximizedFirst || !session || !win || !railOnScreen(win)) return;
    railMaximizedFirst = true;
    console.log(`[RAIL] maximizing window 0x${(id >>> 0).toString(16)}`);
    session.rail_activate(id >>> 0);
    session.rail_sys_command(id >>> 0, SC_MAXIMIZE);
}

// Server reports a window became foreground (ACTIVE_WND desktop order). This is
// the "window fully created and foreground" signal — sending SC_MAXIMIZE at
// window-create time is ignored host-side (the window isn't routing
// WM_SYSCOMMAND yet), so this is the sole, reliable maximize trigger. Fires with
// 0xFFFFFFFF for "no active window"; maximizeFirstRailWindow filters that out.
window.__rdp_rail_active = function(id) {
    railActiveId = id >>> 0;
    maximizeFirstRailWindow(id);
    railTaskbarSetActive(id);
};

// window.__rdp_rail_icon(id, w, h, rgba) — top-down RGBA → data URL for the
// taskbar button. Stored on the window so it applies even if the button (which
// needs a title) is created later.
window.__rdp_rail_icon = function(id, width, height, rgba) {
    const win = railWindows.get(id);
    if (!win) return;
    try {
        const cv = document.createElement('canvas');
        cv.width = width; cv.height = height;
        cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        win.iconUrl = cv.toDataURL('image/png');
        if (win.taskIcon) win.taskIcon.src = win.iconUrl;
    } catch (_) { /* ignore malformed icon */ }
};

window.__rdp_rail_window_deleted = function(id) {
    const win = railWindows.get(id);
    if (!win) return;
    win.el.remove();
    if (win.taskBtn) win.taskBtn.remove();
    railWindows.delete(id);
    rebuildRailSurfaces();
    console.log(`[RAIL] window deleted 0x${(id >>> 0).toString(16)} (${railWindows.size} left)`);
    scheduleRailExitCheck();
};

// In front of the user: not withdrawn, and with real area. Withdrawn helpers
// don't count (Win11 apps keep invisible ones alive for seconds after the
// visible window closes); minimized windows do, the app is still running.
function railOnScreen(w) {
    return !w.withdrawn && w.w > 0 && w.h > 0;
}

function railAppOnScreen() {
    for (const w of railWindows.values()) if (railOnScreen(w)) return true;
    return false;
}

function scheduleRailExitCheck() {
    if (railExitTimer) clearTimeout(railExitTimer);
    railExitTimer = setTimeout(() => {
        railExitTimer = null;
        // Debounced to ride out a window being deleted and recreated (splash →
        // main window, a dialog replacing its owner).
        if (railInUse && session && railHadAppWindow && !railAppOnScreen()) {
            console.log('[RAIL] app closed — ending session');
            disconnect();
            showToast('Application closed — session ended.');
        }
    }, 150);
}

// Top-most first. DOM z-index descends from a high base so later (lower) windows
// still sit above the backdrop.
window.__rdp_rail_zorder = function(ids) {
    const n = ids.length;
    for (let i = 0; i < n; i++) {
        const win = railWindows.get(ids[i] >>> 0);
        if (win) win.el.style.zIndex = String(1000 + (n - i));
    }
};

// exec result: 0 = success; nonzero drives a launch-failure toast + disconnect.
window.__rdp_rail_exec_result = function(execResult, rawResult) {
    if (execResult === 0) { console.log('[RAIL] exec confirmed by host (result=0)'); return; }
    const reasons = {
        1: 'the application hook is not loaded',
        2: 'the launch request could not be decoded',
        3: 'the application is not in the host allow-list',
        5: 'the application file was not found',
        6: 'the application failed to launch',
        7: 'the session is locked',
    };
    const why = reasons[execResult] || `error ${execResult}`;
    showToast(`Application failed to launch — ${why}.`);
    isUserDisconnect = true; // don't auto-reconnect into the same failure
    setTimeout(() => disconnect(), 50);
};

// Remove every RAIL window and restore the full-desktop canvas (on disconnect).
function teardownRailWindows() {
    for (const w of railWindows.values()) w.el.remove();
    railWindows.clear();
    railMaximizedFirst = false;
    railHadAppWindow = false;
    railActiveId = null;
    if (railExitTimer) { clearTimeout(railExitTimer); railExitTimer = null; }
    if (railTaskbarItems) railTaskbarItems.innerHTML = '';
    if (railTaskbar) { railTaskbar.hidden = true; railTaskbar.classList.remove('visible'); }
    if (railTaskbarZone) railTaskbarZone.hidden = true;
    if (railLauncherMenu) railLauncherMenu.hidden = true;
    if (railDesktop) railDesktop.hidden = true;
    canvas.hidden = false;
    railInUse = false;
}

// ── Transient toast ──────────────────────────────────────
let toastTimer = null;
function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) { console.warn('[toast]', msg); return; }
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

// ── Tab/window close guard ───────────────────────────────
// Confirm before leaving while a session is live (an accidental tab close kills
// the RDP session). On an actual leave, ask the host to log the session off so
// the remote app closes itself instead of lingering in a disconnected session.
window.addEventListener('beforeunload', (e) => {
    if (!session) return;
    e.preventDefault();
    e.returnValue = ''; // some browsers require this to show the prompt
});
window.addEventListener('pagehide', (e) => {
    if (e.persisted || !session) return; // bfcache stash, not a real close
    // ponytail: best-effort — shutdown() enqueues a Shutdown Request over the WS;
    // the browser flushes buffered WS bytes on unload but doesn't guarantee it.
    // Worst case degrades to a dropped socket (today's behavior), no regression.
    session.shutdown();
});

// ── Performance HUD Toggle ───────────────────────────────
fpsBadge.addEventListener('click', () => {
    hudVisible = !hudVisible;
    perfHud.hidden = !hudVisible;
    if (hudVisible) updateClipboardHud();
});
btnCloseHud.addEventListener('click', () => {
    hudVisible = false;
    perfHud.hidden = true;
});

// ── Audio Playback (RDPSND) ──────────────────────────────
// Pull-based playback via an AudioWorklet ring buffer (see audio-worklet.js).
// The audio device clock drives consumption, so there is no playback cursor to
// drift — fixing the lag-and-never-recover behavior of the old scheduler.
function initAudioContext() {
    if (audioContext) return;
    try {
        audioContext = new AudioContext();
        audioGain = audioContext.createGain();
        audioGain.gain.value = 1.0;
        audioGain.connect(audioContext.destination);
        console.log('[RDPSND] AudioContext created, sampleRate:', audioContext.sampleRate);

        audioContext.audioWorklet.addModule('./audio-worklet.js')
            .then(() => {
                audioWorkletReady = true;
                console.log('[RDPSND] Audio worklet loaded');
            })
            .catch((e) => console.warn('[RDPSND] Failed to load audio worklet:', e));
    } catch (e) {
        console.warn('[RDPSND] Failed to create AudioContext:', e);
    }
}

// Probe WebCodecs for Opus/AAC decode support. Returns { opus, aac }.
async function detectAudioCodecs() {
    const result = { opus: false, aac: false };
    if (typeof AudioDecoder === 'undefined' || !AudioDecoder.isConfigSupported) {
        return result;
    }
    try {
        const o = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
        result.opus = !!o.supported;
    } catch (_) {}
    try {
        const a = await AudioDecoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 });
        result.aac = !!a.supported;
    } catch (_) {}
    return result;
}

// Probe WebCodecs for H.264 (AVC420) decode support, Annex B / no description
// (RDP's AVC420 carries SPS/PPS inline). Returns a supported codec string, or
// null. Tried high-to-low profile since RDP servers commonly encode High or
// Main profile; browsers reject a config whose profile they can't decode.
async function pickH264Codec() {
    if (typeof VideoDecoder === 'undefined' || !VideoDecoder.isConfigSupported) {
        return null;
    }
    const candidates = ['avc1.640028', 'avc1.4d0028', 'avc1.42e01e'];
    for (const codec of candidates) {
        try {
            const support = await VideoDecoder.isConfigSupported({ codec, optimizeForLatency: true });
            if (support.supported) return codec;
        } catch (_) {}
    }
    return null;
}

// Ensure the worklet node matches the given format, then hand it per-channel PCM.
function postPcmToWorklet(channelData, channels, sourceRate) {
    if (!audioWorkletNode || audioFormat.channels !== channels || audioFormat.sourceRate !== sourceRate) {
        if (audioWorkletNode) {
            try { audioWorkletNode.disconnect(); } catch (_) {}
        }
        audioFormat = { channels, sourceRate };
        audioWorkletNode = new AudioWorkletNode(audioContext, 'rdp-audio', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [Math.max(1, channels)],
            processorOptions: { channels, sourceRate },
        });
        audioWorkletNode.connect(audioGain);
    }
    audioWorkletNode.port.postMessage(
        { type: 'pcm', channelData },
        channelData.map((a) => a.buffer),
    );
}

// Synthesize an OpusHead identification header for raw Opus packets (RDP does
// not Ogg-encapsulate, and WebCodecs' Opus decoder needs it as `description`).
function makeOpusHead(channels, sampleRate) {
    const h = new Uint8Array(19);
    h.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
    h[8] = 1;            // version
    h[9] = channels;     // channel count
    // preSkip (LE16) = 0 at [10..12]
    h[12] = sampleRate & 0xff;          // inputSampleRate LE32
    h[13] = (sampleRate >>> 8) & 0xff;
    h[14] = (sampleRate >>> 16) & 0xff;
    h[15] = (sampleRate >>> 24) & 0xff;
    // outputGain (LE16)=0 at [16..18], mapping family=0 at [18]
    return h;
}

function onDecodedAudio(audioData) {
    try {
        const channels = audioData.numberOfChannels;
        const frames = audioData.numberOfFrames;
        const rate = audioData.sampleRate;
        const channelData = [];
        for (let ch = 0; ch < channels; ch++) {
            const arr = new Float32Array(frames);
            audioData.copyTo(arr, { planeIndex: ch, format: 'f32-planar' });
            channelData.push(arr);
        }
        postPcmToWorklet(channelData, channels, rate);
    } catch (e) {
        console.warn('[RDPSND] decoded frame handling failed:', e);
    } finally {
        audioData.close();
    }
}

function ensureDecoder(codecStr, sampleRate, channels, description) {
    if (audioDecoder && audioDecoderCodec === codecStr &&
        audioDecoderRate === sampleRate && audioDecoderChannels === channels) {
        return audioDecoder;
    }
    if (audioDecoder) {
        try { audioDecoder.close(); } catch (_) {}
        audioDecoder = null;
    }
    try {
        audioDecoder = new AudioDecoder({
            output: onDecodedAudio,
            error: (e) => console.warn('[RDPSND] AudioDecoder error:', e),
        });
        const config = { codec: codecStr, sampleRate, numberOfChannels: channels };
        if (description && description.length) config.description = description;
        audioDecoder.configure(config);
        audioDecoderCodec = codecStr;
        audioDecoderRate = sampleRate;
        audioDecoderChannels = channels;
    } catch (e) {
        console.warn('[RDPSND] AudioDecoder configure failed:', e);
        audioDecoder = null;
    }
    return audioDecoder;
}

// ── Remote-file download notification ────────────────────
// Shown when the remote clipboard contains files. User must explicitly click
// "Download" — we never auto-download to avoid disrupting internal RDP copy-paste.
function showRemoteFilesNotification() {
    let toast = document.getElementById('rdp-file-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'rdp-file-toast';
        toast.className = 'rdp-file-toast';
        toast.innerHTML =
            '<span>Remote clipboard has files</span>' +
            '<button class="rdp-file-toast-dl">Download</button>' +
            '<button class="rdp-file-toast-dismiss" aria-label="Dismiss">✕</button>';
        document.body.appendChild(toast);
        toast.querySelector('.rdp-file-toast-dl').addEventListener('click', () => {
            if (session && wasm) {
                try { wasm.trigger_remote_file_download(session); } catch (e) {}
            }
            toast.hidden = true;
        });
        toast.querySelector('.rdp-file-toast-dismiss').addEventListener('click', () => {
            toast.hidden = true;
        });
    }
    toast.hidden = false;
}

window.__rdp_remote_has_files = fileClipboardEnabled ? showRemoteFilesNotification : null;

// codec: 0x0001 PCM, 0x704F Opus, 0xA106 AAC. extradata = codec config (AAC ASC).
let audioDropWarned = false;
window.__rdp_audio_data = function(codec, channels, sampleRate, bitsPerSample, uint8Array, extradata) {
    if (!audioContext || !audioWorkletReady) {
        // Drop packets before the worklet is ready — but say so once, so a
        // "no audio" report can distinguish delivery from playback failures.
        if (!audioDropWarned) {
            audioDropWarned = true;
            console.warn('[RDPSND] audio data arriving but AudioContext/worklet not ready — dropping until ready');
        }
        return;
    }

    if (audioContext.state === 'suspended') {
        audioContext.resume();
    }

    // Track the negotiated codec for the HUD.
    const codecName = codec === 0x704F ? 'Opus' : codec === 0xA106 ? 'AAC' : codec === 0x0001 ? 'PCM' : '?';
    if (codecName !== currentAudioCodec) {
        currentAudioCodec = codecName;
        if (hudAudioCodec) hudAudioCodec.textContent = codecName;
    }

    if (codec === 0x0001) {
        // PCM: deinterleave to per-channel Float32, then hand to the worklet.
        const bytesPerSample = bitsPerSample / 8;
        const totalSamples = Math.floor(uint8Array.length / bytesPerSample);
        const numFrames = Math.floor(totalSamples / channels);
        if (numFrames === 0) return;

        const channelData = [];
        if (bitsPerSample === 16) {
            const samples = new Int16Array(uint8Array.buffer, uint8Array.byteOffset, totalSamples);
            const scale = 1.0 / 32768.0;
            for (let ch = 0; ch < channels; ch++) {
                const arr = new Float32Array(numFrames);
                for (let i = 0; i < numFrames; i++) arr[i] = samples[i * channels + ch] * scale;
                channelData.push(arr);
            }
        } else if (bitsPerSample === 8) {
            for (let ch = 0; ch < channels; ch++) {
                const arr = new Float32Array(numFrames);
                for (let i = 0; i < numFrames; i++) arr[i] = (uint8Array[i * channels + ch] - 128) / 128.0;
                channelData.push(arr);
            }
        } else {
            return;
        }
        postPcmToWorklet(channelData, channels, sampleRate);
        return;
    }

    // Compressed codecs: decode via WebCodecs, output handler feeds the worklet.
    let codecStr, description;
    if (codec === 0x704F) {
        codecStr = 'opus';
        description = (extradata && extradata.length) ? extradata : makeOpusHead(channels, sampleRate);
    } else if (codec === 0xA106) {
        codecStr = 'mp4a.40.2';
        description = (extradata && extradata.length) ? extradata : null;
    } else {
        return;
    }

    const dec = ensureDecoder(codecStr, sampleRate, channels, description);
    if (!dec) return;
    try {
        dec.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: audioPts,
            duration: 0,
            data: uint8Array,
        }));
        audioPts += 20000; // ~20 ms; only needs to be monotonic
    } catch (e) {
        console.warn('[RDPSND] decode() failed:', e);
    }
};

// Called from WASM on a RDPSND Volume PDU. left/right are 0..0xFFFF per channel.
window.__rdp_audio_volume = function(left, right) {
    if (!audioGain) return;
    const g = Math.max(left, right) / 0xFFFF;
    audioGain.gain.value = Math.max(0, Math.min(1, g));
};

// ── AVC420 (H.264) Video Decode (WebCodecs) ──────────────
// One VideoDecoder per EGFX surface — surfaces are independent bitstreams, so
// a shared decoder would corrupt reference-frame state. Decoded frames are
// read back to RGBA via an offscreen canvas and handed to wasm, which writes
// them into the same surface framebuffer every other codec paints through
// (so multi-monitor clipping and mixed-codec compositing need no AVC420-
// specific logic on this side).
function getOrCreateAvc420Decoder(surfaceId, width, height) {
    let entry = avc420Decoders.get(surfaceId);
    if (entry && entry.width === width && entry.height === height) {
        return entry;
    }
    if (entry) {
        try { entry.decoder.close(); } catch (_) {}
        avc420Decoders.delete(surfaceId);
    }
    if (!h264Codec) return null;

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const decoder = new VideoDecoder({
        output: (frame) => {
            try {
                ctx.drawImage(frame, 0, 0, width, height, 0, 0, width, height);
                const rgba = ctx.getImageData(0, 0, width, height).data;
                if (session) {
                    session.on_avc420_decoded(surfaceId, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
                }
            } catch (e) {
                console.warn('[EGFX] AVC420 frame handling failed:', e);
            } finally {
                frame.close();
            }
        },
        error: (e) => {
            console.warn('[EGFX] AVC420 VideoDecoder error:', e);
            // The decoder is unusable after an error; drop it so the next
            // frame creates a fresh one (self-heals once a keyframe arrives).
            avc420Decoders.delete(surfaceId);
        },
    });
    try {
        decoder.configure({ codec: h264Codec, codedWidth: width, codedHeight: height, optimizeForLatency: true });
    } catch (e) {
        console.warn('[EGFX] AVC420 VideoDecoder configure failed:', e);
        return null;
    }
    entry = { decoder, canvas, ctx, width, height, pts: 0, awaitingKeyframe: true };
    avc420Decoders.set(surfaceId, entry);
    return entry;
}

// Called from WASM with a raw AVC420 (Annex B H.264) access unit for one EGFX
// surface (a full-surface frame — AVC420 access units are never partial
// regions). originX/originY are the surface's output position; unused here
// since decoded RGBA is handed back to wasm, which already tracks it.
window.__rdp_avc420_frame = function(surfaceId, originX, originY, width, height, isKeyframe, data) {
    const entry = getOrCreateAvc420Decoder(surfaceId, width, height);
    if (!entry) return;
    if (entry.awaitingKeyframe && !isKeyframe) {
        return; // WebCodecs requires the first chunk after configure() to be a keyframe
    }
    try {
        entry.decoder.decode(new EncodedVideoChunk({
            type: isKeyframe ? 'key' : 'delta',
            timestamp: entry.pts,
            data,
        }));
        entry.awaitingKeyframe = false;
        entry.pts += 1000; // no B-frames expected from a low-latency RDP encoder; only needs to be monotonic
    } catch (e) {
        console.warn('[EGFX] AVC420 decode() failed:', e);
    }
};

// Called from WASM when a surface carrying AVC420 is deleted, or on
// ResetGraphics (once per surviving surface) — release that surface's decoder.
window.__rdp_avc420_closed = function(surfaceId) {
    const entry = avc420Decoders.get(surfaceId);
    if (!entry) return;
    try { entry.decoder.close(); } catch (_) {}
    avc420Decoders.delete(surfaceId);
};

// ── Init ─────────────────────────────────────────────────
applyLoginMode();
loadWasm();
