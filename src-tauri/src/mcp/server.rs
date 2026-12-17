//! The transport: a localhost HTTP endpoint speaking MCP's JSON-RPC.

use std::{net::SocketAddr, sync::Arc};

use axum::{
    extract::State,
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::RwLock,
    task::JoinSet,
};

use crate::commands::session_files::reset_session_command_queue;

use super::context::McpContext;
use super::registry::{call_tool, tools};
use super::McpServerInfo;

const DEFAULT_PORT: u16 = 3011;
const MAX_PORT: u16 = 3020;
const PROTOCOL_VERSION: &str = "2025-06-18";
/// The name `/health` answers with — how one instance recognises another.
const HEALTH_NAME: &str = "parley-templates";
/// How long a probed port may take to answer `/health` before it is assumed
/// to be a Parley instance that is still starting up.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(750);

#[derive(Deserialize)]
struct RpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

/// Bind the first free port, publish the endpoint, and serve until the app
/// exits. `state.endpoint` is filled in here, once the port is known.
pub(super) async fn run(
    mut state: McpContext,
    info: Arc<RwLock<McpServerInfo>>,
) -> anyhow::Result<()> {
    let (listener, addr) = bind_listener().await?;
    let endpoint = format!("http://{addr}/mcp");
    {
        let mut info = info.write().await;
        info.running = true;
        info.endpoint = endpoint.clone();
    }

    // The command queue and its results file live in the config dir, which a
    // dev and a release build SHARE. Empty both at startup so they don't grow
    // forever (the frontend re-reads the whole queue every poll) — but only
    // when no other instance is serving: emptying under a running one would
    // lose its unread commands and the results its MCP calls are waiting for.
    // Another instance is found the way MCP clients find us, by asking the
    // other ports in our range for `/health` (see `another_instance_running`).
    // A frontend that already read the queue notices the truncation and starts
    // over (src/lib/sessionCommandQueue.ts).
    if another_instance_running(addr.port()).await {
        eprintln!("[parley-mcp] another Parley instance is running; leaving the shared command queue as it is");
    } else {
        // RPC ids are minted per run, so stale results could never match anyway.
        let _ = std::fs::write(&state.results_path, "");
        if let Err(err) = reset_session_command_queue(&state.commands_path) {
            eprintln!("[parley-mcp] could not empty the command queue: {err}");
        }
    }

    state.endpoint = endpoint.clone();
    let app = Router::new()
        .route("/health", get(health))
        .route("/mcp", post(handle_rpc))
        .with_state(state);

    eprintln!("[parley-mcp] ready at {endpoint}");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn bind_listener() -> anyhow::Result<(TcpListener, SocketAddr)> {
    for port in DEFAULT_PORT..=MAX_PORT {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        match TcpListener::bind(addr).await {
            Ok(listener) => return Ok((listener, addr)),
            Err(_) => continue,
        }
    }
    anyhow::bail!("no available localhost port in {DEFAULT_PORT}..={MAX_PORT}");
}

/// Whether another Parley instance serves MCP on one of the other ports in our
/// range. Every instance binds the first free port of DEFAULT_PORT..=MAX_PORT,
/// so the range is the complete list of places to look. Probed concurrently;
/// refused ports answer at once, so this costs next to nothing in the usual
/// single-instance case.
async fn another_instance_running(own_port: u16) -> bool {
    let mut probes = JoinSet::new();
    for port in (DEFAULT_PORT..=MAX_PORT).filter(|&p| p != own_port) {
        probes.spawn(may_be_parley(port));
    }
    while let Some(found) = probes.join_next().await {
        if found.unwrap_or(true) {
            return true;
        }
    }
    false
}

/// Whether the server on `port` may be a Parley instance. Nothing listening, or
/// a server whose `/health` is not ours (other dev servers like the 3000s),
/// is not. Something that accepts but doesn't answer in time counts as one: an
/// instance that bound its port a moment ago and isn't serving yet looks like
/// that, and wrongly skipping a truncation only postpones it to the next start.
async fn may_be_parley(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(Ok(mut stream)) = tokio::time::timeout(PROBE_TIMEOUT, TcpStream::connect(addr)).await
    else {
        return false;
    };
    let exchange = async {
        stream
            .write_all(b"GET /health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await?;
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await?;
        Ok::<_, std::io::Error>(response)
    };
    match tokio::time::timeout(PROBE_TIMEOUT, exchange).await {
        Ok(Ok(response)) => String::from_utf8_lossy(&response).contains(&format!("\"{HEALTH_NAME}\"")),
        // Accepted but closed on us, or no answer yet: assume it is one.
        Ok(Err(_)) | Err(_) => true,
    }
}

async fn health(State(state): State<McpContext>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "name": HEALTH_NAME,
        "templatesPath": state.templates_path,
    }))
}

async fn handle_rpc(
    State(state): State<McpContext>,
    Json(req): Json<RpcRequest>,
) -> impl IntoResponse {
    if req.id.is_none() {
        return StatusCode::ACCEPTED.into_response();
    }

    let id = req.id.clone();
    let result = match handle_method(&state, &req.method, req.params).await {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err(err) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32000, "message": err.to_string() }
        }),
    };

    Json(result).into_response()
}

pub(super) async fn handle_method(
    state: &McpContext,
    method: &str,
    params: Value,
) -> anyhow::Result<Value> {
    state.activity.touch(method, &params).await;
    match method {
        "initialize" => Ok(json!({
            "protocolVersion": PROTOCOL_VERSION,
            "serverInfo": { "name": "parley", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "tools": { "listChanged": false } }
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let tool = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("?")
                .to_string();
            let result = call_tool(state, params).await;
            state.activity.record_call(&tool, &result).await;
            result
        }
        _ if method.starts_with("notifications/") => Ok(Value::Null),
        _ => anyhow::bail!("unsupported MCP method: {method}"),
    }
}

#[cfg(test)]
mod tests {
    use super::may_be_parley;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A server on a free port that answers every request with `body`
    /// (or, with `None`, accepts and never answers).
    async fn serve(body: Option<&'static str>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    match body {
                        Some(body) => {
                            let reply = format!(
                                "HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = socket.write_all(reply.as_bytes()).await;
                        }
                        None => tokio::time::sleep(std::time::Duration::from_secs(5)).await,
                    }
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn recognises_another_parley_by_its_health_answer() {
        let port = serve(Some(r#"{"ok":true,"name":"parley-templates"}"#)).await;
        assert!(may_be_parley(port).await);
    }

    #[tokio::test]
    async fn another_kind_of_server_is_not_parley() {
        let port = serve(Some("<html>vite dev server</html>")).await;
        assert!(!may_be_parley(port).await);
    }

    #[tokio::test]
    async fn a_free_port_is_not_parley() {
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
        }; // dropped: nothing listens there now
        assert!(!may_be_parley(port).await);
    }

    #[tokio::test]
    async fn a_server_that_does_not_answer_yet_counts_as_parley() {
        let port = serve(None).await;
        assert!(may_be_parley(port).await);
    }
}
