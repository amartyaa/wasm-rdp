use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use rust_embed::Embed;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tower::Layer;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;
use tracing::{error, info, warn};

/// Embedded web assets (compiled into the binary).
#[derive(Embed)]
#[folder = "../web/"]
struct WebAssets;

#[derive(Parser, Clone)]
#[command(name = "ironbridge", version = env!("APP_VERSION"), disable_version_flag = true, about = "IronBridge — Browser-Native RDP Client")]
struct Args {
    /// Port to listen on
    #[arg(long, default_value = "8080")]
    port: u16,

    /// IP address to listen on. Use 127.0.0.1 when IronBridge sits behind a
    /// reverse proxy on the same machine. Default: 0.0.0.0 (all IPv4 interfaces).
    /// Also via IB_BIND (CLI wins).
    #[arg(long, env = "IB_BIND", default_value_t = IpAddr::V4(Ipv4Addr::UNSPECIFIED))]
    bind: IpAddr,

    /// Base URL path (e.g. "/rdp")
    #[arg(long, default_value = "/")]
    base_path: String,

    /// RDP target address
    #[arg(long, default_value = "localhost:3389")]
    rdp_target: String,

    /// Path to web static files (overrides embedded assets for development)
    #[arg(long)]
    web_dir: Option<PathBuf>,

    /// Run as a Windows service / Linux daemon
    #[arg(long)]
    service: bool,

    /// Application name shown on the login page and browser tab.
    /// Defaults to "Remote Desktop" when omitted.
    #[arg(long)]
    app_name: Option<String>,

    /// Enable bidirectional text/image clipboard sync between browser and remote.
    /// Default: disabled. Also controlled via IB_TEXT_CLIPBOARD_SYNC env var (CLI takes priority).
    #[arg(long, default_value_t = false, env = "IB_TEXT_CLIPBOARD_SYNC")]
    enable_text_clipboard_sync: bool,

    /// Enable bidirectional file clipboard transfer (CLIPRDR FileGroupDescriptorW).
    /// Default: disabled. Also controlled via IB_FILE_CLIPBOARD_SYNC env var (CLI takes priority).
    #[arg(long, default_value_t = false, env = "IB_FILE_CLIPBOARD_SYNC")]
    enable_file_clipboard_sync: bool,

    /// Enable RemoteApp (RAIL) publishing — the login page gains an optional
    /// Application picker; empty selection stays a full-desktop session.
    /// Windows hosts only. Default: disabled. Also via IB_ENABLE_REMOTE_APP (CLI wins).
    #[arg(long, default_value_t = false, env = "IB_ENABLE_REMOTE_APP")]
    enable_remote_app: bool,

    /// Published RemoteApp catalog entries, `"Name=||alias"` or `"Name=C:\\path.exe"`,
    /// shown as a dropdown when --enable-remote-app is set. Repeatable, or a
    /// `;`-separated list via IB_REMOTE_APPS. Purely a UI convenience (the host
    /// still gates what may launch via TSAppAllowList).
    #[arg(long = "app", env = "IB_REMOTE_APPS", value_delimiter = ';')]
    apps: Vec<String>,

    /// Live RemoteApp catalog file (one `Name=path` per line, `#` comments).
    /// Read on every login-page render, so admins publish/unpublish by editing
    /// the file — no flags, no restart. Defaults to `remote-apps.txt` beside the
    /// binary. Also via IB_REMOTE_APPS_FILE (CLI wins).
    #[arg(long, env = "IB_REMOTE_APPS_FILE")]
    apps_file: Option<PathBuf>,

    /// Same-origin relative URL (e.g. `credentials` or `/api/rdp-credentials`)
    /// that the web client POSTs to for `{username, password, domain?}` right
    /// before each connect and reconnect, instead of showing the login form.
    /// Must be a relative path: no scheme, no leading `//`, no `\`, `#`,
    /// whitespace or control characters, at most 512 characters.
    /// Default: off. Also via IB_CREDENTIALS_URL (CLI wins).
    #[arg(long, env = "IB_CREDENTIALS_URL")]
    credentials_url: Option<String>,

    /// With --credentials-url, connect as soon as the page loads, without a
    /// click. Default: disabled. Also via IB_CREDENTIALS_AUTOCONNECT (CLI wins).
    #[arg(long, default_value_t = false, env = "IB_CREDENTIALS_AUTOCONNECT")]
    credentials_autoconnect: bool,

    /// Print version
    #[arg(short = 'v', short_alias = 'V', long = "version", action = clap::ArgAction::Version)]
    version: (),
}

#[derive(Clone)]
struct AppConfig {
    rdp_target: String,
    /// Injected into index.html as window.__APP_NAME so JS can brand the UI.
    app_name: Option<String>,
    enable_text_clipboard: bool,
    enable_file_clipboard: bool,
    enable_remote_app: bool,
    /// Raw `"Name=program"` catalog entries from CLI/env; the seed/fallback when
    /// `apps_file` is absent or empty.
    remote_apps: Vec<String>,
    /// Live catalog file, read per request (see `load_remote_apps`).
    apps_file: PathBuf,
    /// Validated same-origin path the web client fetches RDP credentials from
    /// (`window.__IB_CREDENTIALS_URL`). `None` keeps the normal login form.
    credentials_url: Option<String>,
    /// Connect on page load (`window.__IB_CREDENTIALS_AUTOCONNECT`). Only
    /// meaningful with `credentials_url`.
    credentials_autoconnect: bool,
}

/// Longest `--credentials-url` accepted.
const MAX_CREDENTIALS_URL_LEN: usize = 512;

/// Accept only a relative, same-origin path for `--credentials-url`, so the
/// browser can never be pointed at another host (or a `javascript:` URL) to
/// fetch credentials from. The client re-checks the resolved origin at runtime.
fn validate_credentials_url(url: &str) -> Result<(), &'static str> {
    if url.is_empty() {
        return Err("it is empty");
    }
    if url.len() > MAX_CREDENTIALS_URL_LEN {
        return Err("it is longer than 512 characters");
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("it contains whitespace or control characters");
    }
    if url.contains('\\') {
        return Err("it contains a backslash");
    }
    if url.contains('#') {
        return Err("it contains '#'");
    }
    if url.starts_with("//") {
        return Err("it starts with '//', which can point to another host");
    }
    if url.split('/').next().is_some_and(|first| first.contains(':')) {
        return Err("it has a scheme; only a relative path on this server is allowed");
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    let args = Args::parse();

    #[cfg(windows)]
    if args.service {
        run_as_windows_service();
        return;
    }

    run_server(args).await;
}

async fn run_server(args: Args) {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=debug".into()),
        )
        .init();

    // Default the live catalog file to `remote-apps.txt` beside the binary, so the
    // Windows service (CWD = system32) still finds it.
    let apps_file = args.apps_file.clone().unwrap_or_else(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("remote-apps.txt")))
            .unwrap_or_else(|| PathBuf::from("remote-apps.txt"))
    });

    let config = AppConfig {
        rdp_target: args.rdp_target.clone(),
        app_name: args.app_name.clone(),
        enable_text_clipboard: args.enable_text_clipboard_sync,
        enable_file_clipboard: args.enable_file_clipboard_sync,
        enable_remote_app: args.enable_remote_app,
        remote_apps: args.apps.clone(),
        apps_file,
        credentials_url: None,
        credentials_autoconnect: false,
    };
    let config = match args.credentials_url.as_deref() {
        None | Some("") => {
            if args.credentials_autoconnect {
                warn!("--credentials-autoconnect has no effect without --credentials-url");
            }
            config
        }
        Some(url) => {
            if let Err(why) = validate_credentials_url(url) {
                error!("Refusing to start: --credentials-url / IB_CREDENTIALS_URL must be a relative path on this server, but {why}");
                std::process::exit(2);
            }
            info!(
                "Credentials provider: {url} (autoconnect {})",
                if args.credentials_autoconnect { "on" } else { "off" }
            );
            AppConfig {
                credentials_url: Some(url.to_string()),
                credentials_autoconnect: args.credentials_autoconnect,
                ..config
            }
        }
    };

    if let Some(name) = &config.app_name {
        info!("App name: {name}");
    }
    info!("Text clipboard sync: {}", if config.enable_text_clipboard { "enabled" } else { "disabled" });
    info!("File clipboard sync: {}", if config.enable_file_clipboard { "enabled" } else { "disabled" });
    let (rail_enabled, rail_apps) = load_remote_apps(&config);
    info!("RemoteApp publishing: {}", if rail_enabled { "enabled" } else { "disabled" });
    if rail_enabled {
        info!("RemoteApp catalog: {} app(s) (live file: {})", rail_apps.len(), config.apps_file.display());
    }

    let base = args.base_path.trim_end_matches('/').to_string();

    let app = if let Some(web_dir) = &args.web_dir {
        info!("Serving web assets from disk: {}", web_dir.display());
        // ServeDir sends Last-Modified and answers If-Modified-Since, but with
        // no Cache-Control a browser still caches heuristically; force a
        // revalidation so an edited asset shows up on a plain reload.
        let serve_dir = SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache"),
        )
        .layer(ServeDir::new(web_dir));

        if base.is_empty() {
            Router::new()
                .route("/ws", axum::routing::get(ws_handler))
                .route("/ping", axum::routing::get(ping_handler))
                .fallback_service(serve_dir)
                .with_state(config)
        } else {
            let nested = Router::new()
                .route("/ws", axum::routing::get(ws_handler))
                .route("/ping", axum::routing::get(ping_handler))
                .fallback_service(serve_dir)
                .with_state(config);
            Router::new().nest(&base, nested)
        }
    } else {
        info!("Serving embedded web assets");

        if base.is_empty() {
            Router::new()
                .route("/ws", axum::routing::get(ws_handler))
                .route("/ping", axum::routing::get(ping_handler))
                .fallback(embedded_handler)
                .with_state(config)
        } else {
            let nested = Router::new()
                .route("/ws", axum::routing::get(ws_handler))
                .route("/ping", axum::routing::get(ping_handler))
                .fallback(embedded_handler)
                .with_state(config);
            Router::new().nest(&base, nested)
        }
    };

    let addr = SocketAddr::new(args.bind, args.port);
    info!("IronBridge listening on http://{addr}{}/", if base.is_empty() { "" } else { &base });
    info!("RDP target: {}", args.rdp_target);

    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}

/// Resolve the effective RemoteApp catalog for this request. A `remote-apps.txt`
/// beside the binary (one `Name=path` per line, `#` comments) is read live, so
/// admins publish/unpublish by editing the file — no flags, no restart. Present
/// with ≥1 valid entry ⇒ it *is* the catalog and enables RemoteApp; otherwise
/// fall back to the CLI/env catalog. Returns `(enabled, entries)`.
fn load_remote_apps(config: &AppConfig) -> (bool, Vec<String>) {
    if let Ok(text) = std::fs::read_to_string(&config.apps_file) {
        let entries: Vec<String> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#') && l.contains('='))
            .map(String::from)
            .collect();
        if !entries.is_empty() {
            return (true, entries);
        }
    }
    (config.enable_remote_app, config.remote_apps.clone())
}

/// Serve files from the embedded `WebAssets`.
/// Build a JSON array of `{name, program}` from `"Name=program"` catalog entries
/// for injection as `window.__IB_REMOTE_APPS`. Malformed entries (no `=`) are
/// skipped. Hand-rolled escaping keeps the server free of a JSON dependency.
fn remote_apps_json(entries: &[String]) -> String {
    fn esc(s: &str) -> String {
        s.replace('\\', "\\\\").replace('"', "\\\"")
    }
    let items: Vec<String> = entries
        .iter()
        .filter_map(|e| e.split_once('='))
        .map(|(name, program)| {
            format!(r#"{{"name":"{}","program":"{}"}}"#, esc(name.trim()), esc(program.trim()))
        })
        .collect();
    format!("[{}]", items.join(","))
}

/// The feature-flag globals injected into index.html, as one line of JS.
fn index_globals(config: &AppConfig) -> String {
    let ver = env!("APP_VERSION").replace('\\', "\\\\").replace('"', "\\\"");
    let mut vars = format!(
        r#"window.__IB_VERSION="{ver}";window.__IB_TEXT_CLIPBOARD={};window.__IB_FILE_CLIPBOARD={};"#,
        config.enable_text_clipboard,
        config.enable_file_clipboard,
    );
    if let Some(name) = &config.app_name {
        let safe = name.replace('\\', "\\\\").replace('"', "\\\"");
        vars.push_str(&format!(r#"window.__APP_NAME="{safe}";"#));
    }
    // Live catalog: read remote-apps.txt per request so publishing
    // needs no flags or restart (falls back to CLI/env entries).
    let (enable_remote_app, remote_apps) = load_remote_apps(config);
    vars.push_str(&format!("window.__IB_REMOTE_APP={};", enable_remote_app));
    vars.push_str(&format!(
        "window.__IB_REMOTE_APPS={};",
        remote_apps_json(&remote_apps)
    ));
    // Credentials provider globals only exist when the option is set, so
    // without it the injected script is unchanged.
    if let Some(url) = &config.credentials_url {
        vars.push_str(&format!(
            "window.__IB_CREDENTIALS_URL={};window.__IB_CREDENTIALS_AUTOCONNECT={};",
            script_string_literal(url),
            config.credentials_autoconnect,
        ));
    }
    vars
}

/// A JS string literal that is safe inside an inline `<script>`: serde_json
/// escapes quotes, backslashes and control characters, and every `<` becomes
/// `\u003c` so the value can never form `</script>` or `<!--`.
fn script_string_literal(s: &str) -> String {
    serde_json::to_string(s)
        .expect("a string always serialises")
        .replace('<', "\\u003c")
}

/// Quoted hex of the embedded file's sha256, used as the asset's ETag.
fn etag_for(content: &rust_embed::EmbeddedFile) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(66);
    s.push('"');
    for b in content.metadata.sha256_hash() {
        let _ = write!(s, "{b:02x}");
    }
    s.push('"');
    s
}

/// For `index.html`, injects `window.__APP_NAME` when `--app-name` was given so
/// JS can brand the login page title, heading, and popup titles without a rebuild.
async fn embedded_handler(
    uri: Uri,
    headers: HeaderMap,
    State(config): State<AppConfig>,
) -> impl IntoResponse {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    match WebAssets::get(path) {
        Some(content) => {
            let mime = mime_guess::from_path(path)
                .first_or_octet_stream()
                .to_string();

            // Without a validator a browser heuristically caches app.js and the
            // wasm, so a rebuilt server keeps serving the previous build until
            // someone hard-refreshes. `no-cache` means "revalidate", not "don't
            // store": the ETag turns an unchanged asset into a cheap 304 and a
            // rebuilt one into fresh bytes. index.html is exempt because it is
            // rewritten per request (feature flags + the live RemoteApp
            // catalog), so the embedded file's hash would not track its body.
            let etag = (path != "index.html").then(|| etag_for(&content));
            if let Some(tag) = &etag {
                let matched = headers
                    .get(header::IF_NONE_MATCH)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.split(',').any(|c| c.trim() == tag));
                if matched {
                    return Response::builder()
                        .status(StatusCode::NOT_MODIFIED)
                        .header(header::CACHE_CONTROL, "no-cache")
                        .header(header::ETAG, tag.as_str())
                        .body(Body::empty())
                        .unwrap();
                }
            }

            // Config injection: patch index.html with a <script> that sets
            // feature-flag globals so JS can gate clipboard and branding at
            // runtime without a rebuild. All other assets are served verbatim.
            let body = if path == "index.html" {
                if let Ok(html) = std::str::from_utf8(&content.data) {
                    let script = format!("<script>{}</script>", index_globals(&config));
                    let patched = html.replace("</head>", &format!("{script}</head>"));
                    Body::from(patched.into_bytes())
                } else {
                    Body::from(content.data.to_vec())
                }
            } else {
                Body::from(content.data.to_vec())
            };

            let res = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, HeaderValue::from_str(&mime).unwrap());
            let res = match &etag {
                Some(tag) => res
                    .header(header::CACHE_CONTROL, "no-cache")
                    .header(header::ETAG, tag.as_str()),
                None => res.header(header::CACHE_CONTROL, "no-store"),
            };
            res.body(body).unwrap()
        }
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("404 Not Found"))
            .unwrap(),
    }
}

/// Latency probe for the HUD. `no-store`, or a reverse proxy / CDN in front of
/// us may answer from its cache and the HUD measures that hop instead.
async fn ping_handler() -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "no-store")], "pong")
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(config): State<AppConfig>,
) -> impl IntoResponse {
    info!("WebSocket upgrade request");
    ws.on_upgrade(move |socket| handle_ws(socket, config))
}

/// WebSocket ↔ TCP proxy with TLS upgrade support.
///
/// Protocol:
///   1. Initially relays binary WS messages to raw TCP (pre-TLS X.224 negotiation).
///   2. When WASM client sends a text message `{"cmd":"tls_upgrade"}`, the proxy:
///      a. Upgrades the TCP connection to TLS (accepting any certificate).
///      b. Extracts the server's TLS certificate as DER bytes.
///      c. Sends back `{"cmd":"tls_ready","server_cert":"<hex>"}`.
///   3. After TLS upgrade, continues relaying binary WS ↔ TLS-TCP.
async fn handle_ws(ws: WebSocket, config: AppConfig) {
    info!("Connecting to RDP target: {}", config.rdp_target);

    let tcp = match TcpStream::connect(&config.rdp_target).await {
        Ok(stream) => stream,
        Err(e) => {
            error!("Failed to connect to RDP target: {e}");
            return;
        }
    };

    // Disable Nagle's algorithm: RDP is latency-sensitive and interactive,
    // so small input/graphics PDUs must not be delayed waiting to coalesce.
    if let Err(e) = tcp.set_nodelay(true) {
        error!("Failed to set TCP_NODELAY: {e}");
    }

    let (mut ws_write, mut ws_read) = ws.split();

    // Phase 1: Raw TCP relay until TLS upgrade command
    let (mut tcp_read, mut tcp_write) = tcp.into_split();

    // Reusable read buffer — hoisted out of the loop to avoid a 64 KB
    // allocation + zero-fill on every select! iteration.
    let mut buf = vec![0u8; 65536];

    loop {
        tokio::select! {
            // WS → TCP
            msg = ws_read.next() => {
                match msg {
                    Some(Ok(Message::Binary(data))) => {
                        if tcp_write.write_all(&data).await.is_err() {
                            info!("TCP write failed during pre-TLS phase");
                            return;
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        // Check for TLS upgrade command
                        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                            if json.get("cmd").and_then(|v| v.as_str()) == Some("tls_upgrade") {
                                info!("TLS upgrade requested by client");

                                // Reunite the TCP halves for TLS upgrade
                                let tcp_stream = tcp_read.reunite(tcp_write).unwrap();

                                // Perform TLS handshake (accept any cert — the WASM client validates)
                                let tls_connector = native_tls::TlsConnector::builder()
                                    .danger_accept_invalid_certs(true)
                                    .danger_accept_invalid_hostnames(true)
                                    .use_sni(false)
                                    .build()
                                    .unwrap();
                                let tls_connector = tokio_native_tls::TlsConnector::from(tls_connector);

                                let tls_stream = match tls_connector.connect("rdp", tcp_stream).await {
                                    Ok(s) => s,
                                    Err(e) => {
                                        error!("TLS handshake failed: {e}");
                                        let err_msg = serde_json::json!({
                                            "cmd": "tls_error",
                                            "error": format!("{e}")
                                        });
                                        let _ = ws_write.send(Message::Text(err_msg.to_string().into())).await;
                                        return;
                                    }
                                };

                                // Extract server certificate DER bytes
                                let server_cert_der = tls_stream.get_ref()
                                    .peer_certificate()
                                    .ok()
                                    .flatten()
                                    .map(|cert| cert.to_der().unwrap_or_default())
                                    .unwrap_or_default();

                                let cert_hex = hex_encode(&server_cert_der);

                                info!("TLS upgrade complete, cert {} bytes", server_cert_der.len());

                                // Send cert to WASM client
                                let ready_msg = serde_json::json!({
                                    "cmd": "tls_ready",
                                    "server_cert": cert_hex
                                });
                                if ws_write.send(Message::Text(ready_msg.to_string().into())).await.is_err() {
                                    error!("Failed to send tls_ready");
                                    return;
                                }

                                // Phase 2: TLS relay
                                run_tls_relay(tls_stream, ws_read, ws_write).await;
                                return;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                        info!("WebSocket closed during pre-TLS phase");
                        return;
                    }
                    _ => {}
                }
            }
            // TCP → WS
            n = tcp_read.read(&mut buf) => {
                match n {
                    Ok(0) | Err(_) => {
                        info!("TCP closed during pre-TLS phase");
                        return;
                    }
                    Ok(n) => {
                        if ws_write.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                            info!("WS write failed during pre-TLS phase");
                            return;
                        }
                    }
                }
            }
        }
    }
}

/// Relay between WebSocket and a TLS-wrapped TCP stream.
async fn run_tls_relay(
    tls_stream: tokio_native_tls::TlsStream<TcpStream>,
    mut ws_read: futures_util::stream::SplitStream<WebSocket>,
    mut ws_write: futures_util::stream::SplitSink<WebSocket, Message>,
) {
    let (mut tls_read, mut tls_write) = tokio::io::split(tls_stream);

    let ws_to_tls = async {
        while let Some(msg) = ws_read.next().await {
            match msg {
                Ok(Message::Binary(data)) => {
                    if tls_write.write_all(&data).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    };

    let tls_to_ws = async {
        let mut buf = vec![0u8; 65536];
        loop {
            match tls_read.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws_write
                        .send(Message::Binary(buf[..n].to_vec().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    };

    tokio::select! {
        _ = ws_to_tls => info!("WS→TLS stream ended"),
        _ = tls_to_ws => info!("TLS→WS stream ended"),
    }

    info!("TLS WebSocket session closed");
}

/// Simple hex encoder (avoids adding the `hex` crate dependency).
fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ── Windows Service Support ──────────────────────────────────
#[cfg(windows)]
fn run_as_windows_service() {
    use std::ffi::OsString;
    use windows_service::{
        define_windows_service,
        service_dispatcher,
        service::{
            ServiceControl, ServiceControlAccept, ServiceExitCode,
            ServiceState, ServiceStatus, ServiceType,
        },
        service_control_handler::{self, ServiceControlHandlerResult},
    };

    const SERVICE_NAME: &str = "IronBridgeRDP";

    define_windows_service!(ffi_service_main, service_main);

    fn service_main(_arguments: Vec<OsString>) {
        if let Err(e) = run_service() {
            eprintln!("Service error: {e}");
        }
    }

    fn run_service() -> Result<(), Box<dyn std::error::Error>> {
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let shutdown_tx = std::sync::Mutex::new(Some(shutdown_tx));

        let status_handle = service_control_handler::register(
            SERVICE_NAME,
            move |control_event| -> ServiceControlHandlerResult {
                match control_event {
                    ServiceControl::Stop => {
                        if let Some(tx) = shutdown_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        ServiceControlHandlerResult::NoError
                    }
                    ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
                    _ => ServiceControlHandlerResult::NotImplemented,
                }
            },
        )?;

        status_handle.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Running,
            controls_accepted: ServiceControlAccept::STOP,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: std::time::Duration::default(),
            process_id: None,
        })?;

        let rt = tokio::runtime::Runtime::new()?;
        rt.block_on(async {
            let args = Args::parse();
            let server_future = run_server(args);
            tokio::select! {
                _ = server_future => {},
                _ = shutdown_rx => {
                    tracing::info!("Service stop requested");
                },
            }
        });

        status_handle.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Stopped,
            controls_accepted: ServiceControlAccept::empty(),
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: std::time::Duration::default(),
            process_id: None,
        })?;

        Ok(())
    }

    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
        .expect("Failed to start service dispatcher");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(extra: &[&str]) -> Args {
        let mut argv = vec!["ironbridge"];
        argv.extend_from_slice(extra);
        Args::try_parse_from(argv).expect("args should parse")
    }

    #[test]
    fn bind_defaults_to_all_ipv4_interfaces() {
        // SAFETY: tests touching IB_BIND run in this one test only.
        unsafe { std::env::remove_var("IB_BIND") };
        assert_eq!(parse(&[]).bind, IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    }

    #[test]
    fn bind_accepts_ipv4_and_ipv6_and_rejects_garbage() {
        assert_eq!(parse(&["--bind", "127.0.0.1"]).bind, IpAddr::V4(Ipv4Addr::LOCALHOST));
        assert_eq!(parse(&["--bind", "::1"]).bind, "::1".parse::<IpAddr>().unwrap());
        assert!(Args::try_parse_from(["ironbridge", "--bind", "localhost"]).is_err());
    }

    #[test]
    fn credentials_url_accepts_relative_paths() {
        for url in [
            "credentials",
            "./credentials",
            "../auth/rdp",
            "/api/rdp-credentials",
            "/api/rdp?target=a:b",
            "creds%2Fx",
            &"a".repeat(MAX_CREDENTIALS_URL_LEN),
        ] {
            assert_eq!(validate_credentials_url(url), Ok(()), "{url:?} should be accepted");
        }
    }

    #[test]
    fn credentials_url_rejects_anything_that_could_leave_the_origin() {
        for url in [
            "",
            "https://evil.example/creds",
            "javascript:alert(1)",
            "HTTP:/evil",
            "//evil.example/creds",
            "/\\evil.example",
            "a\\b",
            "creds\n",
            "creds\r\nX-Injected: 1",
            "cre\u{0}ds",
            "cre ds",
            "creds\u{2028}",
            "creds#frag",
            &"a".repeat(MAX_CREDENTIALS_URL_LEN + 1),
        ] {
            assert!(validate_credentials_url(url).is_err(), "{url:?} should be rejected");
        }
    }

    fn test_config() -> AppConfig {
        AppConfig {
            rdp_target: "localhost:3389".into(),
            app_name: None,
            enable_text_clipboard: false,
            enable_file_clipboard: false,
            enable_remote_app: false,
            remote_apps: Vec::new(),
            apps_file: PathBuf::from("/nonexistent/ironbridge-test/remote-apps.txt"),
            credentials_url: None,
            credentials_autoconnect: false,
        }
    }

    #[test]
    fn index_globals_unchanged_without_credentials_url() {
        let ver = env!("APP_VERSION").replace('\\', "\\\\").replace('"', "\\\"");
        let expected = format!(
            r#"window.__IB_VERSION="{ver}";window.__IB_TEXT_CLIPBOARD=false;window.__IB_FILE_CLIPBOARD=false;window.__IB_REMOTE_APP=false;window.__IB_REMOTE_APPS=[];"#
        );
        assert_eq!(index_globals(&test_config()), expected);
        // Autoconnect alone injects nothing either.
        let config = AppConfig { credentials_autoconnect: true, ..test_config() };
        assert_eq!(index_globals(&config), expected);
    }

    #[test]
    fn index_globals_carry_credentials_settings() {
        let config = AppConfig {
            credentials_url: Some("/api/rdp-credentials".into()),
            credentials_autoconnect: true,
            ..test_config()
        };
        assert!(index_globals(&config).ends_with(
            r#"window.__IB_CREDENTIALS_URL="/api/rdp-credentials";window.__IB_CREDENTIALS_AUTOCONNECT=true;"#
        ));
    }

    #[test]
    fn credentials_url_cannot_break_out_of_the_script_element() {
        // Bypasses startup validation on purpose: the serialisation must be
        // safe on its own.
        let hostile = "x\"</script><script>alert(1)</script><!--\n\u{2028}\\";
        let literal = script_string_literal(hostile);
        assert!(!literal.contains('<'), "{literal}");
        assert!(!literal.contains('\n'), "{literal}");
        assert!(literal.starts_with('"') && literal.ends_with('"'));
        // Still a faithful JSON (and so JS) string literal of the input.
        assert_eq!(serde_json::from_str::<String>(&literal).unwrap(), hostile);

        let config = AppConfig { credentials_url: Some(hostile.into()), ..test_config() };
        let script = format!("<script>{}</script>", index_globals(&config));
        assert_eq!(script.matches("</script").count(), 1);
        assert!(!script.contains("<!--"));
    }
}
