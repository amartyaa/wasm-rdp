// External credentials provider (--credentials-url), --credentials-autoconnect,
// --bind and the startup URL validation, end to end.
//
//   node provider.js <server-binary> [rdp-target] [--creds=<file.json>]
//
// Each scenario starts its own IronBridge (bound to 127.0.0.1) behind a small
// Node front proxy on the same origin. The proxy plays the credentials
// provider (scripted per scenario: 200, 401, 404, 500, slow, bad JSON, ...),
// forwards everything else including the WebSocket, and can cut live sockets
// to force a reconnect.
//
// Cases that need a real sign-in take the RDP account from --creds (a JSON
// file {"username": "...", "password": "...", "domain": "..."}) or from
// IB_E2E_USER / IB_E2E_PASS / IB_E2E_DOMAIN, and connect to rdp-target
// (default 127.0.0.1:3389). Without an account they are reported as SKIP.
//
// Headless by default; HEADFUL=1 shows the browser. CHROME=/path overrides
// the browser location. Writes e2e-provider.json; exits non-zero on a failure.
const puppeteer = require('puppeteer-core');
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const os = require('os');
const fs = require('fs');

const CHROME = process.env.CHROME || (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : '/usr/bin/google-chrome');
const argv = process.argv.slice(2);
const [BIN, RDP_TARGET = '127.0.0.1:3389'] = argv.filter(a => !a.startsWith('--'));
const opt = (n) => { const a = argv.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const DEAD_TARGET = '127.0.0.1:9'; // nothing listens: for cases that never sign in
const PROVIDER_PATH = '/credentials';

if (!BIN) {
    console.error('usage: node provider.js <server-binary> [rdp-target] [--creds=<file.json>]');
    process.exit(2);
}

function loadAccount() {
    const file = opt('creds');
    if (file) {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { username: j.username, password: j.password, domain: j.domain || '' };
    }
    if (process.env.IB_E2E_USER && process.env.IB_E2E_PASS) {
        return { username: process.env.IB_E2E_USER, password: process.env.IB_E2E_PASS, domain: process.env.IB_E2E_DOMAIN || '' };
    }
    return null;
}
const ACCOUNT = loadAccount();

// ---- results ---------------------------------------------------------------
const results = [];
const record = (status, name, detail) => {
    results.push({ name, status, detail: detail || '' });
    console.log(`  ${status.padEnd(4)}  ${name.padEnd(46)} ${detail || ''}`);
};
const ok = (name, detail) => record('PASS', name, detail);
const bad = (name, detail) => record('FAIL', name, detail);
const skip = (name, detail) => record('SKIP', name, detail);
const check = (cond, name, detail) => (cond ? ok : bad)(name, detail);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, ms, step = 200) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) return v;
        await sleep(step);
    }
}

// ---- processes and ports ---------------------------------------------------
function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

// The parent's IB_* settings must not leak into a scenario.
function cleanEnv(extra = {}) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('IB_')) env[k] = v;
    return { ...env, RUST_LOG: 'info', ...extra };
}

// Start the server; resolves once it listens, or with `exited` set if it quit.
async function startServer(args, { env = {}, bind = '127.0.0.1' } = {}) {
    const port = await freePort();
    const full = ['--port', String(port)].concat(bind ? ['--bind', bind] : [], args);
    const proc = spawn(BIN, full, { env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    const srv = { proc, port, output: '', exited: null };
    const onData = (d) => { srv.output += d.toString(); };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    const exited = new Promise(r => proc.once('exit', (code) => { srv.exited = { code }; r(); }));
    await Promise.race([exited, waitFor(() => srv.output.includes('listening on'), 10000, 50)]);
    srv.stop = () => { if (!srv.exited) proc.kill(); return exited; };
    return srv;
}

// ---- front proxy with the mock provider ------------------------------------
// front.respond(req, n) returns { status, body, headers, delayMs }, where
// n counts provider requests from 1. Everything else goes to IronBridge.
//
// front.rejectSuffix stands in for an NLA host rejecting a password: the
// page's /pkg/wasm.js becomes a wrapper whose connect() throws the CredSSP
// logon failure (0xc000006d) for a password ending in that suffix and
// otherwise calls the real module, so the right password still signs in to
// the real host. Needed because xrdp has no NLA: it accepts any password at
// the protocol level and reports a failed login inside the session.
const WASM_WRAPPER = (suffix) => `import init, * as real from './wasm.real.js';
export * from './wasm.real.js';
export default init;
export async function connect(...args) {
    if (typeof args[2] === 'string' && args[2].endsWith(${JSON.stringify(suffix)})) {
        throw new Error('CredSSP: authentication failed (simulated NLA logon failure 0xc000006d)');
    }
    return real.connect(...args);
}
`;
async function startFront(ibPort, { respond, rejectSuffix } = {}) {
    const front = {
        requests: [],
        sockets: new Set(),
        respond: respond || (() => ({ status: 404, body: 'no provider configured' })),
        rejectSuffix: rejectSuffix || null,
    };
    const server = http.createServer((req, res) => {
        let path = req.url.split('?')[0];
        if (front.rejectSuffix && path === '/pkg/wasm.js') {
            res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
            res.end(WASM_WRAPPER(front.rejectSuffix));
            return;
        }
        if (front.rejectSuffix && path === '/pkg/wasm.real.js') {
            path = req.url = '/pkg/wasm.js';
        }
        if (path === PROVIDER_PATH) {
            front.requests.push({ method: req.method, headers: req.headers, at: Date.now() });
            const r = front.respond(req, front.requests.length) || { status: 500 };
            const send = () => {
                if (res.destroyed) return;
                const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? '');
                res.writeHead(r.status, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-store',
                    ...(r.headers || {}),
                });
                res.end(body);
            };
            if (r.delayMs) setTimeout(send, r.delayMs); else send();
            return;
        }
        const up = http.request({
            host: '127.0.0.1', port: ibPort, method: req.method, path: req.url, headers: req.headers,
        }, (ur) => { res.writeHead(ur.statusCode, ur.headers); ur.pipe(res); });
        up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(up);
    });
    server.on('upgrade', (req, socket, head) => {
        const up = net.connect(ibPort, '127.0.0.1', () => {
            let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
            for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
            up.write(raw + '\r\n');
            if (head && head.length) up.write(head);
            socket.pipe(up).pipe(socket);
        });
        for (const s of [socket, up]) {
            front.sockets.add(s);
            s.on('close', () => front.sockets.delete(s));
            s.on('error', () => {});
        }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    front.port = server.address().port;
    front.url = `http://127.0.0.1:${front.port}/`;
    front.dropSockets = () => { for (const s of front.sockets) s.destroy(); };
    front.close = () => { front.dropSockets(); return new Promise(r => server.close(r)); };
    return front;
}

// ---- browser ---------------------------------------------------------------
let browser;
async function openPage(url, { onConsole } = {}) {
    const ctx = await browser.createBrowserContext(); // fresh storage per page
    const page = await ctx.newPage();
    const logs = [];
    page.on('console', m => { logs.push(m.text()); if (onConsole) onConsole(m.text()); });
    page.on('pageerror', e => logs.push(`[pageerror] ${e.message}`));
    // Count gesture-only API calls so autoconnect can prove it skipped them.
    await page.evaluateOnNewDocument(() => {
        window.__calls = { fullscreen: 0, screenDetails: 0, clipboardRead: 0 };
        const rf = Element.prototype.requestFullscreen;
        Element.prototype.requestFullscreen = function (...a) { window.__calls.fullscreen++; return rf.apply(this, a); };
        if (window.getScreenDetails) {
            const gs = window.getScreenDetails.bind(window);
            window.getScreenDetails = (...a) => { window.__calls.screenDetails++; return gs(...a); };
        }
        if (navigator.clipboard && navigator.clipboard.readText) {
            const rt = navigator.clipboard.readText.bind(navigator.clipboard);
            navigator.clipboard.readText = (...a) => { window.__calls.clipboardRead++; return rt(...a); };
        }
    });
    await page.goto(url, { waitUntil: 'load' });
    // WASM loaded (it logs once ready).
    await waitFor(() => logs.some(l => l.includes('IronRDP WASM loaded')), 15000, 100);
    return { page, ctx, logs, close: () => ctx.close() };
}

const state = (page) => page.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return !!el && !el.hidden && el.offsetParent !== null; };
    const text = (id) => { const el = document.getElementById(id); return el && !el.hidden ? el.textContent.trim() : ''; };
    const storage = {};
    for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) storage[s.key(i)] = s.getItem(s.key(i));
    return {
        formFields: vis('username') && vis('password') && vis('domain'),
        manualLink: vis('manual-login-link'),
        connectBtn: vis('connect-btn'),
        loginScreen: vis('login-screen'),
        canvasShown: !document.getElementById('canvas-container').hidden,
        reconnecting: !document.getElementById('reconnect-overlay').hidden,
        notice: text('login-notice'),
        error: text('login-error'),
        storage,
        href: location.href,
        calls: window.__calls,
        globals: { url: window.__IB_CREDENTIALS_URL, auto: window.__IB_CREDENTIALS_AUTOCONNECT },
    };
});

// Connected = canvas shown and painted with something other than black.
const painted = (page) => page.evaluate(() => {
    const c = document.getElementById('rdp-canvas');
    if (document.getElementById('canvas-container').hidden || !c || !c.width) return false;
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
    let lit = 0, n = 0;
    for (let i = 0; i < d.length; i += 4 * 997) { n++; if (d[i] > 12 || d[i + 1] > 12 || d[i + 2] > 12) lit++; }
    return lit / n > 0.05;
});

// ---- scenario plumbing -----------------------------------------------------
// respond / rejectSuffix are set on the front proxy before the page loads
// (autoconnect fetches during load).
async function withSetup({ args = [], target = DEAD_TARGET, path = '', respond, rejectSuffix }, fn) {
    const ib = await startServer(['--rdp-target', target].concat(args));
    if (ib.exited) throw new Error(`server exited: ${ib.output}`);
    const front = await startFront(ib.port, { respond, rejectSuffix });
    let pg;
    try {
        pg = await openPage(front.url + path);
        await fn({ ib, front, ...pg });
    } finally {
        if (pg) await pg.close().catch(() => {});
        await front.close();
        await ib.stop();
    }
}

const providerArgs = ['--credentials-url', PROVIDER_PATH.slice(1)];
const accountBody = () => ({ username: ACCOUNT.username, password: ACCOUNT.password, domain: ACCOUNT.domain });
const MSG_EXPIRED = 'Your sign-in session has expired';
const MSG_UNAVAILABLE = "Automatic sign-in isn't available";
const MSG_FAILED = 'Automatic sign-in failed';

async function clickConnect(page) {
    await page.click('#connect-btn');
}

// Assert nothing about the provider credentials stuck around in the page.
function assertNoLeak(name, st, logs) {
    const secret = ACCOUNT.password;
    const stored = JSON.stringify(st.storage);
    check(!('rdp_username' in st.storage) && !('rdp_domain' in st.storage) && !stored.includes(secret),
        `${name}: nothing in local/sessionStorage`, Object.keys(st.storage).join(',') || '(empty)');
    check(!st.href.includes(secret) && !st.href.includes(encodeURIComponent(secret)), `${name}: not in the URL`);
    check(!logs.some(l => l.includes(secret)), `${name}: not in the console`, `${logs.length} lines checked`);
}

// ---- scenarios ---------------------------------------------------------------
const scenarios = [];
const scenario = (name, fn, { login = false } = {}) => scenarios.push({ name, fn, login });

scenario('server: startup validation', async () => {
    for (const bad of ['https://evil', '//evil', 'a\\b', 'creds\n', 'cre ds', 'creds#x', 'javascript:alert(1)', 'a'.repeat(513)]) {
        const s = await startServer(['--rdp-target', DEAD_TARGET, '--credentials-url', bad]);
        await waitFor(() => s.exited, 3000, 50);
        check(s.exited && s.exited.code !== 0 && s.output.includes('Refusing to start'),
            `refuses --credentials-url ${JSON.stringify(bad.length > 20 ? bad.slice(0, 12) + '…' : bad)}`,
            s.exited ? `exit ${s.exited.code}` : 'still running');
        await s.stop();
    }
    const env = await startServer(['--rdp-target', DEAD_TARGET], { env: { IB_CREDENTIALS_URL: '//evil' } });
    await waitFor(() => env.exited, 3000, 50);
    check(env.exited && env.exited.code !== 0, 'refuses IB_CREDENTIALS_URL=//evil', env.exited ? `exit ${env.exited.code}` : 'still running');
    await env.stop();
    for (const good of ['credentials', './credentials', '../auth/rdp', '/api/rdp-credentials']) {
        const s = await startServer(['--rdp-target', DEAD_TARGET, '--credentials-url', good]);
        check(!s.exited, `accepts --credentials-url ${good}`);
        await s.stop();
    }
});

async function getIndex(port) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
            let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(b));
        }).on('error', reject);
    });
}

scenario('server: env vars, CLI precedence', async () => {
    const s = await startServer(['--rdp-target', DEAD_TARGET],
        { env: { IB_CREDENTIALS_URL: '/from-env', IB_CREDENTIALS_AUTOCONNECT: 'true' } });
    const html = await getIndex(s.port);
    check(html.includes('window.__IB_CREDENTIALS_URL="/from-env";window.__IB_CREDENTIALS_AUTOCONNECT=true;'),
        'IB_CREDENTIALS_URL / _AUTOCONNECT from env');
    await s.stop();
    const c = await startServer(['--rdp-target', DEAD_TARGET, '--credentials-url', '/from-cli'],
        { env: { IB_CREDENTIALS_URL: '/from-env' } });
    check((await getIndex(c.port)).includes('window.__IB_CREDENTIALS_URL="/from-cli"'), 'CLI wins over env');
    await c.stop();
    const off = await startServer(['--rdp-target', DEAD_TARGET], { env: { IB_CREDENTIALS_AUTOCONNECT: 'true' } });
    check(!(await getIndex(off.port)).includes('__IB_CREDENTIALS'), 'autoconnect alone injects nothing');
    await off.stop();
});

function nonLoopbackIPv4() {
    for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
    }
    return null;
}
const canConnect = (host, port) => new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 2000 }, () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
});

scenario('server: --bind', async () => {
    const ext = nonLoopbackIPv4();
    const lo = await startServer(['--rdp-target', DEAD_TARGET], { bind: '127.0.0.1' });
    check(lo.output.includes(`listening on http://127.0.0.1:${lo.port}/`), '--bind 127.0.0.1 logs the address');
    check(await canConnect('127.0.0.1', lo.port), '--bind 127.0.0.1 reachable on loopback');
    if (ext) check(!(await canConnect(ext, lo.port)), `--bind 127.0.0.1 not reachable on ${ext}`);
    else skip('--bind 127.0.0.1 not reachable externally', 'no non-loopback IPv4 interface');
    await lo.stop();

    const env = await startServer(['--rdp-target', DEAD_TARGET], { bind: null, env: { IB_BIND: '127.0.0.1' } });
    check(env.output.includes(`listening on http://127.0.0.1:${env.port}/`), 'IB_BIND=127.0.0.1 from env');
    await env.stop();

    const def = await startServer(['--rdp-target', DEAD_TARGET], { bind: null });
    check(def.output.includes(`listening on http://0.0.0.0:${def.port}/`), 'default listens on 0.0.0.0');
    if (ext) check(await canConnect(ext, def.port), `default reachable on ${ext}`);
    await def.stop();

    const bogus = await startServer(['--rdp-target', DEAD_TARGET], { bind: 'not-an-ip' });
    await waitFor(() => bogus.exited, 3000, 50);
    check(bogus.exited && bogus.exited.code !== 0, '--bind not-an-ip refused');
    await bogus.stop();
});

scenario('injection: hostile URL stays a string', async () => {
    // Passes startup validation (no whitespace, #, \, scheme or //) on purpose:
    // only the serialisation stands between this and script injection.
    const hostile = '/x"</script><script>window.__pwned=1</script><!--';
    const s = await startServer(['--rdp-target', DEAD_TARGET, '--credentials-url', hostile]);
    check(!s.exited, 'hostile-but-relative URL accepted by validation');
    const front = await startFront(s.port);
    const pg = await openPage(front.url);
    const r = await pg.page.evaluate(() => ({
        url: window.__IB_CREDENTIALS_URL, pwned: window.__pwned,
        scripts: document.scripts.length, link: !document.getElementById('manual-login-link').hidden,
    }));
    check(r.url === hostile, '__IB_CREDENTIALS_URL round-trips exactly');
    check(r.pwned === undefined, 'no injected script ran');
    check(r.link, 'app script still ran (provider mode active)');
    await pg.close(); await front.close(); await s.stop();
});

scenario('1. option off: normal form, no fetch', async () => {
    await withSetup({}, async ({ front, page }) => {
        const st = await state(page);
        check(st.formFields && !st.manualLink && !st.notice, 'login form shown as before');
        check(st.globals.url === undefined && st.globals.auto === undefined, 'no provider globals');
        await page.type('#username', 'someone'); await page.type('#password', 'x');
        await clickConnect(page);
        await sleep(2000);
        check(front.requests.length === 0, 'provider never called', `${front.requests.length} requests`);
    });
});

scenario('8. ?login=manual: form, no fetch', async () => {
    await withSetup({ args: providerArgs, path: '?login=manual' }, async ({ front, page }) => {
        const st = await state(page);
        check(st.formFields && !st.manualLink, '?login=manual shows the normal form');
        await page.type('#username', 'someone'); await page.type('#password', 'x');
        await clickConnect(page);
        await sleep(2000);
        check(front.requests.length === 0, '?login=manual never calls the provider', `${front.requests.length} requests`);
    });
});

scenario('provider mode UI and request shape', async () => {
    await withSetup({ args: providerArgs, path: '?app=x' }, async ({ front, page }) => {
        const st = await state(page);
        check(!st.formFields && st.connectBtn && st.manualLink, 'fields hidden, Connect and "Sign in manually" shown');
        check(front.requests.length === 0, 'nothing fetched on page load');
        const href = await page.$eval('#manual-login-link', a => a.getAttribute('href'));
        check(href.includes('login=manual') && href.includes('app=x'), 'manual link keeps other params', href);
        await page.setCookie({ name: 'portal_session', value: 'abc', url: front.url });
        front.respond = () => ({ status: 404 });
        await clickConnect(page);
        await waitFor(() => front.requests.length > 0, 5000);
        const r = front.requests[0] || { headers: {} };
        check(r.method === 'POST', 'POST', r.method);
        check(r.headers['x-ironbridge-request'] === 'credentials', 'X-IronBridge-Request: credentials');
        check((r.headers.cookie || '').includes('portal_session=abc'), 'same-origin cookies sent');
        check(r.headers['sec-fetch-site'] === 'same-origin', 'Sec-Fetch-Site: same-origin', r.headers['sec-fetch-site']);
        check((r.headers.accept || '').includes('application/json'), 'Accept: application/json');
    });
});

const unavailable = [
    ['404', () => ({ status: 404, body: 'not found' })],
    ['500', () => ({ status: 500, body: 'oops' })],
    ['invalid JSON', () => ({ status: 200, body: '{"username": "a", ' })],
    ['missing password', () => ({ status: 200, body: { username: 'a' } })],
    ['empty username', () => ({ status: 200, body: { username: '', password: 'x' } })],
    ['redirect', () => ({ status: 302, body: '', headers: { Location: '/elsewhere' } })],
    ['timeout (>10 s)', () => ({ status: 200, body: { username: 'a', password: 'b' }, delayMs: 12000 })],
];
for (const [label, respond] of unavailable) {
    scenario(`3. provider ${label} → manual form`, async () => {
        await withSetup({ args: providerArgs }, async ({ front, page }) => {
            front.respond = respond;
            await clickConnect(page);
            const st = await waitFor(async () => { const s = await state(page); return s.notice ? s : null; }, 15000);
            check(st && st.notice.includes(MSG_UNAVAILABLE) && st.formFields && !st.manualLink,
                `${label}: falls back to the form with a notice`, st ? st.notice : 'no notice');
            await sleep(1500);
            check(front.requests.length === 1, `${label}: asked exactly once`, `${front.requests.length} requests`);
        });
    });
}

scenario('4. provider 401/403 → expired, no form, no loop', async () => {
    for (const status of [401, 403]) {
        await withSetup({ args: providerArgs }, async ({ front, page }) => {
            front.respond = () => ({ status });
            await clickConnect(page);
            const st = await waitFor(async () => { const s = await state(page); return s.error ? s : null; }, 5000);
            check(st && st.error.includes(MSG_EXPIRED) && !st.formFields,
                `${status}: session-expired message, form stays hidden`, st ? st.error : 'no message');
            await sleep(3000);
            check(front.requests.length === 1, `${status}: no retry loop`, `${front.requests.length} requests`);
        });
    }
});

scenario('5a. autoconnect: fetches on load, no gesture APIs', async () => {
    await withSetup({ args: providerArgs.concat('--credentials-autoconnect') }, async ({ front, page }) => {
        front.respond = () => ({ status: 404 });
        // The page was already loaded by withSetup; the fetch happens without any click.
        await waitFor(() => front.requests.length > 0, 5000);
        check(front.requests.length === 1, 'autoconnect asks the provider once without a click');
        const st = await waitFor(async () => { const s = await state(page); return s.notice ? s : null; }, 5000);
        check(st && st.formFields, 'autoconnect + unavailable provider → manual form');
        const calls = (await state(page)).calls;
        check(calls.fullscreen === 0 && calls.screenDetails === 0 && calls.clipboardRead === 0,
            'no fullscreen / getScreenDetails / clipboard prompt', JSON.stringify(calls));
    });
});

// ---- cases that need a real sign-in ------------------------------------------
scenario('2. provider 200 → connects, nothing stored', async () => {
    await withSetup({ args: providerArgs, target: RDP_TARGET }, async ({ front, page, logs }) => {
        front.respond = () => ({ status: 200, body: accountBody() });
        await clickConnect(page);
        check(await waitFor(() => painted(page), 30000), 'connected and painting');
        const st = await state(page);
        check(front.requests.length === 1, 'one provider request per connect', `${front.requests.length}`);
        assertNoLeak('provider creds', st, logs);
    });
}, { login: true });

scenario('5b. autoconnect → connects on load', async () => {
    const respond = () => ({ status: 200, body: accountBody() });
    await withSetup({ args: providerArgs.concat('--credentials-autoconnect'), target: RDP_TARGET, respond }, async ({ front, page, logs }) => {
        check(await waitFor(() => painted(page), 30000), 'connected with no click');
        check(front.requests.length === 1, 'one provider request', `${front.requests.length}`);
        const st = await state(page);
        check(st.calls.fullscreen === 0 && st.calls.screenDetails === 0 && st.calls.clipboardRead === 0,
            'fullscreen not requested', JSON.stringify(st.calls));
        assertNoLeak('autoconnect', st, logs);
    });
}, { login: true });

scenario('6. reconnect re-fetches (single-use credentials)', async () => {
    await withSetup({ args: providerArgs, target: RDP_TARGET }, async ({ front, page }) => {
        // Each credential is handed out once; a reconnect that reused the first
        // one would not ask again.
        const issued = new Set();
        front.respond = (_req, n) => { issued.add(n); return { status: 200, body: { ...accountBody(), nonce: n } }; };
        await clickConnect(page);
        check(await waitFor(() => painted(page), 30000), 'initial connect');
        await sleep(13000); // past the flap window, so a drop is a plain network blip
        front.dropSockets();
        check(await waitFor(async () => (await state(page)).reconnecting, 5000), 'drop → reconnect overlay');
        check(await waitFor(async () => !(await state(page)).reconnecting && await painted(page), 40000), 'reconnected');
        check(front.requests.length === 2, 'provider asked again for the reconnect', `${front.requests.length} requests`);

        // Provider briefly down: that attempt fails, the next one succeeds.
        await sleep(13000);
        const before = front.requests.length;
        front.respond = (_req, n) => (n === before + 1 ? { status: 500 } : { status: 200, body: accountBody() });
        front.dropSockets();
        check(await waitFor(async () => !(await state(page)).reconnecting && await painted(page) && front.requests.length >= before + 2, 60000),
            'unavailable provider counts as one failed attempt, then reconnects', `${front.requests.length - before} requests`);

        // Provider session ended: stop reconnecting with the expired message.
        await sleep(13000);
        const mark = front.requests.length;
        front.respond = () => ({ status: 401 });
        front.dropSockets();
        const st = await waitFor(async () => { const s = await state(page); return s.error ? s : null; }, 30000);
        check(st && st.error.includes(MSG_EXPIRED) && st.loginScreen && !st.formFields,
            '401 during reconnect → expired message, no form', st ? st.error : 'no message');
        await sleep(5000);
        check(front.requests.length === mark + 1, '401 during reconnect → no further attempts', `${front.requests.length - mark} requests`);
    });
}, { login: true });

scenario('7. sign-in rejected → one retry, then form', async () => {
    const SUFFIX = '-wrong';
    const wrong = () => ({ ...accountBody(), password: ACCOUNT.password + SUFFIX });

    // What the real host does with a wrong password, for the record: an NLA
    // host fails the connect; xrdp connects and shows its own login failure.
    await withSetup({ args: providerArgs, target: RDP_TARGET, respond: () => ({ status: 200, body: wrong() }) },
        async ({ front, page }) => {
            await clickConnect(page);
            const outcome = await waitFor(async () => {
                const s = await state(page);
                if (s.notice || s.error) return 'rejected at sign-in';
                return (await painted(page)) ? 'connected (host reports the failure in-session)' : null;
            }, 30000);
            ok('real host, wrong password (informational)', `${outcome || 'no outcome'}; ${front.requests.length} provider request(s)`);
        });

    // Simulated NLA rejection (see WASM_WRAPPER): first credential rejected,
    // the re-fetched one accepted by the real host.
    await withSetup({
        args: providerArgs, target: RDP_TARGET, rejectSuffix: SUFFIX,
        respond: (_req, n) => ({ status: 200, body: n === 1 ? wrong() : accountBody() }),
    }, async ({ front, page }) => {
        await clickConnect(page);
        const connected = await waitFor(() => painted(page), 45000);
        const st = await state(page);
        check(connected && front.requests.length === 2, 'first rejected, second accepted → connects',
            `${front.requests.length} requests${st.error ? `, error: ${st.error}` : ''}`);
    });

    // Both rejected: manual form after exactly two provider requests.
    await withSetup({
        args: providerArgs, target: RDP_TARGET, rejectSuffix: SUFFIX,
        respond: () => ({ status: 200, body: wrong() }),
    }, async ({ front, page }) => {
        await clickConnect(page);
        const st = await waitFor(async () => { const s = await state(page); return s.notice || s.error ? s : null; }, 30000);
        check(st && st.notice.includes(MSG_FAILED) && st.formFields && !st.manualLink,
            'both rejected → manual form', st ? (st.notice || st.error) : 'nothing shown');
        await sleep(2000);
        check(front.requests.length === 2, 'both rejected → exactly 2 provider requests', `${front.requests.length}`);
    });
}, { login: true });

// ---- run ---------------------------------------------------------------------------
(async () => {
    browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: !process.env.HEADFUL,
        args: ['--window-size=1280,860'],
        defaultViewport: { width: 1280, height: 800 },
    });
    const only = opt('only');
    for (const s of scenarios) {
        if (only && !s.name.includes(only)) continue;
        console.log(`\n# ${s.name}`);
        if (s.login && !ACCOUNT) { skip(s.name, 'no RDP account (--creds or IB_E2E_USER/IB_E2E_PASS)'); continue; }
        try {
            await s.fn();
        } catch (e) {
            bad(s.name, `threw: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`);
        }
    }
    await browser.close();
    const n = (st) => results.filter(r => r.status === st).length;
    console.log(`\n=== provider: ${n('PASS')} passed, ${n('FAIL')} failed, ${n('SKIP')} skipped ===`);
    fs.writeFileSync('e2e-provider.json', JSON.stringify(results, null, 2));
    process.exit(n('FAIL') ? 1 : 0);
})();
