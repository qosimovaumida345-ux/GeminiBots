//! Isolated `#[cfg(test)]` mock environment & real-CDP workflow suite for DeepDive.
//!
//! Uses a local zero-login `MockTeleHub` HTTP fixture on `127.0.0.1:0`, an isolated
//! `--headless=new` Chromium/Edge instance in a temporary profile directory, and a
//! local loopback HTTP planner with `simulate_exec: false` so perception
//! (`snapshot_context` -> `cdp_snapshot_refs`), validation, risk gating, CDP tool
//! execution, DOM state verification, `RecentClickTracker`, SQLite memory, and
//! pause/resume/stop controls execute for real.

use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MOCK_TELEHUB_HTML: &str = r#"<!doctype html>
<html lang="uz">
<head>
<meta charset="utf-8" />
<title>MockTeleHub — Ali_Test</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 20px; background: #0f172a; color: #f1f5f9; }
  header { display: flex; align-items: center; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid #334155; position: sticky; top: 0; background: #0f172a; z-index: 5; }
  button, input, textarea { font: inherit; padding: 8px 12px; border-radius: 8px; border: 1px solid #475569; background: #1e293b; color: #f8fafc; }
  button { cursor: pointer; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  #account-menu { display: none; margin-top: 8px; padding: 10px; background: #1e293b; border: 1px solid #38bdf8; border-radius: 8px; gap: 8px; flex-direction: column; }
  #account-menu.open { display: flex; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; align-items: center; }
  .composer { display: flex; gap: 8px; margin: 16px 0; align-items: center; }
  textarea { width: 340px; height: 42px; }
  .feed-item { margin: 14px 0; padding: 24px; min-height: 92px; border-radius: 10px; background: #1e293b; border: 1px solid #334155; }
  .hidden { display: none; }
  .stats { font-size: 13px; color: #94a3b8; }
</style>
</head>
<body>
<header>
  <h1>MockTeleHub</h1>
  <span id="active-account">Ali_Test</span>
  <button id="account-menu-btn" type="button" aria-expanded="false" aria-label="Account: Ali_Test">Account: Ali_Test</button>
  <span class="stats">Switches: <b id="switch-count">0</b> | Enter: <b id="enter-submits">0</b> | Results: <b id="search-result-count">30</b> | Sent: <b id="sent-count">0</b></span>
</header>

<div id="account-menu" role="menu">
  <button id="switch-vali-btn" type="button">Switch to Vali_Test (@vali_test) — Akkauntni almashtirish</button>
  <button id="switch-ali-btn" type="button">Switch to Ali_Test (@ali_test) — Akkauntni almashtirish</button>
</div>

<div class="toolbar">
  <input id="search-input" type="search" role="searchbox" aria-label="Search chats and games" placeholder="Qidirish..." />
  <button id="noop-btn" type="button">Noop Status</button>
  <button id="disabled-btn" type="button" disabled>Disabled Action</button>
  <button id="ephemeral-btn" type="button">Temporary Offer</button>
</div>

<div class="composer">
  <textarea id="chat-draft" aria-label="Message to Vali_Test" placeholder="Xabar yozing..."></textarea>
  <button id="send-btn" type="button">Yuborish</button>
</div>

<div id="feed"></div>

<script>
  const feed = document.getElementById('feed');
  const named = ['Sky Runner Mock', 'Pixel Farm Mock', 'Uzbek Trivia Mock'];
  for (let i = 0; i < 30; i++) {
    const label = i < named.length ? named[i] : 'Mock Feed Item ' + String(i + 1).padStart(2, '0');
    const div = document.createElement('div');
    div.className = 'feed-item';
    div.dataset.title = label.toLowerCase();
    div.textContent = label + ' — synthetic test card #' + (i + 1);
    feed.appendChild(div);
  }

  let switchCount = 0;
  let enterSubmits = 0;
  let sentCount = 0;
  let activeAccount = 'Ali_Test';

  const menuBtn = document.getElementById('account-menu-btn');
  const menu = document.getElementById('account-menu');
  menuBtn.addEventListener('click', () => {
    const open = menu.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  function switchTo(name) {
    activeAccount = name;
    switchCount += 1;
    document.getElementById('active-account').textContent = name;
    document.getElementById('switch-count').textContent = String(switchCount);
    document.title = 'MockTeleHub — ' + name;
    menuBtn.textContent = 'Account: ' + name;
    menuBtn.setAttribute('aria-label', 'Account: ' + name);
    menu.classList.remove('open');
    menuBtn.setAttribute('aria-expanded', 'false');
  }
  document.getElementById('switch-vali-btn').addEventListener('click', () => switchTo('Vali_Test'));
  document.getElementById('switch-ali-btn').addEventListener('click', () => switchTo('Ali_Test'));

  const searchInput = document.getElementById('search-input');
  function applyFilter() {
    const q = searchInput.value.trim().toLowerCase();
    let visible = 0;
    for (const el of feed.querySelectorAll('.feed-item')) {
      const match = !q || el.dataset.title.includes(q);
      el.classList.toggle('hidden', !match);
      if (match) visible += 1;
    }
    document.getElementById('search-result-count').textContent = String(visible);
  }
  searchInput.addEventListener('input', applyFilter);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      enterSubmits += 1;
      document.getElementById('enter-submits').textContent = String(enterSubmits);
      applyFilter();
    }
  });

  document.getElementById('send-btn').addEventListener('click', () => {
    sentCount += 1;
    document.getElementById('sent-count').textContent = String(sentCount);
  });
  document.getElementById('noop-btn').addEventListener('click', () => {
    // Deliberately performs zero DOM or state changes.
  });
  document.getElementById('ephemeral-btn').addEventListener('click', () => {
    document.getElementById('ephemeral-btn').dataset.clicked = '1';
  });
</script>
</body>
</html>
"#;

struct MockHttpServer {
    url: String,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl MockHttpServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind MockTeleHub");
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = stop.clone();
        let thread = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let (status, ct, body) = if req.starts_with("GET /favicon.ico") {
                            ("204 No Content", "text/plain", "")
                        } else {
                            ("200 OK", "text/html; charset=utf-8", MOCK_TELEHUB_HTML)
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            url: format!("http://{addr}/"),
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

struct HeadlessCdpGuard {
    child: Option<Child>,
    _job: Option<crate::tools::JobGuard>,
    _profile_dir: tempfile::TempDir,
    profile_id: String,
    port: u16,
    browser_exe: String,
}

impl HeadlessCdpGuard {
    async fn start(initial_url: &str) -> Self {
        let _ = BROWSER.close_session().await;
        let exe = crate::computer_use::find_installed_browser_path()
            .expect("BLOCKER: No Chrome/Edge/Brave binary found for isolated headless CDP test");
        let browser_exe = exe.display().to_string();

        let mut last_err: Option<String> = None;
        for attempt in 0..2 {
            let profile_dir = tempfile::tempdir().expect("create temp browser profile dir");
            let user_data_arg = format!("--user-data-dir={}", profile_dir.path().display());

            let mut child = Command::new(&exe)
                .args([
                    "--headless=new",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-gpu",
                    "--disable-background-networking",
                    "--disable-extensions",
                    "--disable-sync",
                    "--window-size=1280,800",
                    "--remote-debugging-port=0",
                    &user_data_arg,
                    "about:blank",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap_or_else(|e| panic!("BLOCKER: failed to launch headless browser {browser_exe}: {e}"));

            let pid = child.id();
            let job = crate::tools::attach_to_kill_on_close_job_unlimited(pid);

            let mut found: Option<(u16, String, String, String)> = None;
            for _ in 0..250 {
                if let Some((port, ws_path)) = web::read_devtools_active_port(profile_dir.path()) {
                    if let Ok((ws_url, cur_u, cur_t)) =
                        web::fetch_cdp_target_ws_with_fallback(port, Some(&ws_path)).await
                    {
                        found = Some((port, ws_url, cur_u, cur_t));
                        break;
                    }
                }
                sleep(Duration::from_millis(100)).await;
            }

            let Some((port, ws_url, cur_u, cur_t)) = found else {
                let _ = child.kill();
                let _ = child.wait();
                drop(job);
                let _ = BROWSER.close_session().await;
                last_err = Some(format!(
                    "attempt {}: headless browser did not expose DevToolsActivePort within 25s",
                    attempt + 1
                ));
                if attempt == 0 {
                    sleep(Duration::from_millis(250)).await;
                }
                continue;
            };

            let profile_id = format!("mock_deepdive_{}", uuid::Uuid::new_v4().simple());
            {
                let mut guard = BROWSER.session.lock().await;
                *guard = Some(web::ActiveCdpBrowserSession {
                    profile_id: profile_id.clone(),
                    source_profile_id: None,
                    profile_dir: profile_dir.path().to_path_buf(),
                    port,
                    pid,
                    spawned_by_us: true,
                    ws_url,
                    current_url: cur_u,
                    current_title: cur_t,
                    window_hwnd: None,
                    side_by_side: false,
                });
            }
            BROWSER.allow_profile_for_bot_session(DEEPDIVE_BROWSER_ACTOR, &profile_id);
            if let Err(e) = web::cdp_navigate(&BROWSER, initial_url, true).await {
                let _ = BROWSER.close_session().await;
                let _ = child.kill();
                let _ = child.wait();
                drop(job);
                last_err = Some(format!("attempt {}: cdp_navigate failed: {e}", attempt + 1));
                if attempt == 0 {
                    sleep(Duration::from_millis(250)).await;
                }
                continue;
            }

            let mut ready = false;
            for _ in 0..100 {
                if let Ok(title) = web::cdp_eval_js(&BROWSER, "document.title").await {
                    if title.as_str() == Some("MockTeleHub — Ali_Test") {
                        ready = true;
                        break;
                    }
                }
                sleep(Duration::from_millis(100)).await;
            }
            if ready {
                return Self {
                    child: Some(child),
                    _job: job,
                    _profile_dir: profile_dir,
                    profile_id,
                    port,
                    browser_exe,
                };
            }

            let _ = BROWSER.close_session().await;
            let _ = child.kill();
            let _ = child.wait();
            drop(job);
            last_err = Some(format!(
                "attempt {}: MockTeleHub failed to reach expected title within 10s",
                attempt + 1
            ));
            if attempt == 0 {
                sleep(Duration::from_millis(250)).await;
            }
        }
        panic!(
            "BLOCKER: headless CDP setup failed after 2 attempts: {}",
            last_err.unwrap_or_default()
        );
    }

    async fn reset_page(&self, url: &str) {
        web::cdp_navigate(&BROWSER, url, true)
            .await
            .expect("reset MockTeleHub");
        for _ in 0..100 {
            if let Ok(title) = web::cdp_eval_js(&BROWSER, "document.title").await {
                if title.as_str() == Some("MockTeleHub — Ali_Test") {
                    return;
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        panic!("MockTeleHub failed to reset cleanly within 10s");
    }

    async fn teardown(mut self) {
        let _ = BROWSER.close_session().await;
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        drop(self._job.take());
        sleep(Duration::from_millis(50)).await;
    }
}

impl Drop for HeadlessCdpGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

struct MockPlannerGuard {
    url: String,
    seen: Arc<Mutex<Vec<Value>>>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for MockPlannerGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

fn spawn_dynamic_planner<F>(handler: F) -> MockPlannerGuard
where
    F: Fn(usize, &Value) -> (u16, Value, u64) + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind dynamic loopback planner");
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_bg = seen.clone();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = stop.clone();
    let thread = std::thread::spawn(move || {
        let mut call_idx = 0usize;
        while !stop_bg.load(Ordering::Acquire) {
            let mut stream = match listener.accept() {
                Ok((s, _)) => s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(_) => break,
            };
            let _ = stream.set_nonblocking(false);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut header_end = None;
            let mut content_len = 0usize;
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        raw.extend_from_slice(&chunk[..n]);
                        if header_end.is_none() {
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                header_end = Some(pos + 4);
                                let hdr = String::from_utf8_lossy(&raw[..pos]);
                                for line in hdr.lines() {
                                    if let Some((k, v)) = line.split_once(':') {
                                        if k.eq_ignore_ascii_case("content-length") {
                                            content_len = v.trim().parse().unwrap_or(0);
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(he) = header_end {
                            if raw.len() >= he + content_len {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            let Some(he) = header_end else { continue };
            let body_val: Value =
                serde_json::from_slice(&raw[he..raw.len().min(he + content_len)]).unwrap_or(Value::Null);
            let inner: Value = body_val["messages"][1]["content"]
                .as_str()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_else(|| body_val.clone());
            seen_bg.lock().unwrap().push(inner.clone());
            let (status, resp_json, delay_ms) = handler(call_idx, &inner);
            call_idx += 1;
            if delay_ms > 0 {
                let mut slept = 0u64;
                while slept < delay_ms && !stop_bg.load(Ordering::Acquire) {
                    let step_ms = (delay_ms - slept).min(20);
                    std::thread::sleep(Duration::from_millis(step_ms));
                    slept += step_ms;
                }
                if stop_bg.load(Ordering::Acquire) {
                    break;
                }
            }
            let payload = serde_json::to_string(&resp_json).unwrap();
            let reason = if status == 200 { "OK" } else { "Error" };
            let resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            let _ = stream.flush();
        }
    });
    MockPlannerGuard {
        url: format!("http://{addr}/v1/chat/completions"),
        seen,
        stop,
        thread: Some(thread),
    }
}

fn tool_reply(args: Value) -> (u16, Value, u64) {
    (
        200,
        json!({
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "content": "",
                    "tool_calls": [{
                        "function": {
                            "name": "deepdive_propose",
                            "arguments": args
                        }
                    }]
                }
            }]
        }),
        0,
    )
}

fn text_reply(text: &str, delay_ms: u64) -> (u16, Value, u64) {
    (
        200,
        json!({
            "choices": [{
                "finish_reason": "stop",
                "message": { "content": text }
            }]
        }),
        delay_ms,
    )
}

fn find_ref(payload: &Value, name_substr: &str, role_opt: Option<&str>) -> String {
    let needle = name_substr.to_ascii_lowercase();
    let controls = payload["context"]["controls"]
        .as_array()
        .expect("context.controls must be an array from real CDP snapshot");
    controls
        .iter()
        .find(|c| {
            let nm = c["name"].as_str().unwrap_or("").to_ascii_lowercase();
            let rl = c["role"].as_str().unwrap_or("");
            nm.contains(&needle) && role_opt.is_none_or(|want| rl.eq_ignore_ascii_case(want))
        })
        .and_then(|c| c["ref"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            panic!("could not find control containing '{name_substr}' (role={role_opt:?}) in {controls:?}")
        })
}

fn reset_turn_for_loop() -> (String, u64) {
    let mut t = turn();
    t.cancel("thinking", "");
    t.answer.clear();
    t.previous.clear();
    t.loop_input.clear();
    t.loop_history.clear();
    t.loop_steps_done = 0;
    t.tool_ms = None;
    t.first_ms = None;
    t.timing = Timing {
        start: Some(Instant::now()),
        ..Default::default()
    };
    (t.id.clone(), t.action_seq)
}

fn stats_line(values: &[u128]) -> (u128, u128, u128, u128) {
    assert!(!values.is_empty());
    let mut s = values.to_vec();
    s.sort_unstable();
    let min = s[0];
    let max = s[s.len() - 1];
    let median = s[s.len() / 2];
    let p95_idx = ((s.len() as f64) * 0.95).ceil() as usize;
    let p95 = s[p95_idx.saturating_sub(1).min(s.len() - 1)];
    (min, median, p95, max)
}

async fn dom_text(id: &str) -> String {
    web::cdp_eval_js(
        &BROWSER,
        &format!("(document.getElementById({:?})?.textContent || '').trim()", id),
    )
    .await
    .unwrap()
    .as_str()
    .unwrap_or("")
    .to_string()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_scroll_uzbek_and_english() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // Real CDP scroll down then up via plan_and_run_loop (simulate_exec = false)
    let planner = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            assert_eq!(payload["context"]["title"], "MockTeleHub — Ali_Test");
            tool_reply(json!({"action": "scroll", "delta_y": 600}))
        }
        1 => {
            let prev = payload["previous_steps"][0].as_str().unwrap_or("");
            assert!(prev.contains("VERIFIED (cdp_scroll:"), "expected verified cdp_scroll, got: {prev}");
            tool_reply(json!({"action": "scroll", "delta_y": -300}))
        }
        _ => {
            let prev = payload["previous_steps"][1].as_str().unwrap_or("");
            assert!(prev.contains("VERIFIED (cdp_scroll:"), "expected verified scroll up, got: {prev}");
            tool_reply(json!({"action": "done", "text": "Pastga va tepaga surildi."}))
        }
    });

    let (id, seq) = reset_turn_for_loop();
    plan_and_run_loop(
        state,
        id,
        seq,
        "Ekranni pastga scroll qil, keyin biroz tepaga chiqar".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();

    let final_y = web::cdp_eval_js(&BROWSER, "Math.round(window.scrollY)")
        .await
        .unwrap()
        .as_i64()
        .unwrap_or(0);
    assert!(final_y > 0 && final_y < 600, "expected net scroll down then up, got scrollY={final_y}");
    assert_eq!(turn().phase, "done");
    assert_eq!(planner.seen.lock().unwrap().len(), 3);
    assert_eq!(parse_pure_scroll_reflex("pastga tushir"), Some((540, "Pastga tushirildi.")));
    assert_eq!(parse_pure_scroll_reflex("tepaga chiqar"), Some((-540, "Tepaga chiqarildi.")));
    assert_eq!(parse_pure_scroll_reflex("pastga tushirma"), None);

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_search_uzbek_with_cdp_enter() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    let planner = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            let search_ref = find_ref(payload, "Search chats and games", Some("searchbox"));
            tool_reply(json!({
                "action": "type",
                "target": search_ref,
                "text": "Sky Runner Mock",
                "press_enter": true
            }))
        }
        _ => {
            let prev = payload["previous_steps"][0].as_str().unwrap_or("");
            assert!(prev.contains("VERIFIED (cdp_readback)"), "got: {prev}");
            tool_reply(json!({"action": "done", "text": "Sky Runner Mock topildi."}))
        }
    });

    let (id, seq) = reset_turn_for_loop();
    plan_and_run_loop(
        state,
        id,
        seq,
        "Sky Runner Mock ni qidir".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();

    assert_eq!(turn().phase, "done");
    assert_eq!(dom_text("enter-submits").await, "1", "CDP Enter must trigger keydown Enter inside page");
    assert_eq!(dom_text("search-result-count").await, "1");
    let visible_text = web::cdp_eval_js(
        &BROWSER,
        "Array.from(document.querySelectorAll('.feed-item:not(.hidden)')).map(e=>e.textContent).join('|')",
    )
    .await
    .unwrap();
    assert!(visible_text.as_str().unwrap_or("").contains("Sky Runner Mock"));

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_account_switch_and_message_send_gates_uzbek() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // Part A: Account switch opens menu via real CDP click, then gates on account_change approval
    let planner = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            let menu_ref = find_ref(payload, "Account: Ali_Test", Some("button"));
            tool_reply(json!({"action": "click", "target": menu_ref, "expected": "Open account menu"}))
        }
        _ => {
            let prev = payload["previous_steps"][0].as_str().unwrap_or("");
            assert!(prev.contains("VERIFIED (cdp_dom_changed)"), "got: {prev}");
            let vali_ref = find_ref(payload, "Switch to Vali_Test", Some("button"));
            tool_reply(json!({
                "action": "click",
                "target": vali_ref,
                "expected": "Akkauntni Vali_Test ga almashtir"
            }))
        }
    });

    let (id, seq) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(),
        id.clone(),
        seq,
        "Telegram akkauntini Vali_Test ga almashtir".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();

    assert_eq!(turn().phase, "approval");
    assert!(turn().subject.contains("account_change"), "subject was: {}", turn().subject);
    assert_eq!(dom_text("active-account").await, "Ali_Test", "must NOT switch before approval");
    assert_eq!(dom_text("switch-count").await, "0");

    // Reject path keeps Ali_Test intact
    process(state.clone(), json!({"op": "stop", "id": id}))
        .await
        .unwrap();
    assert_eq!(dom_text("active-account").await, "Ali_Test");
    assert_eq!(dom_text("switch-count").await, "0");

    // Approve path (standalone, cleared loop_input) executes real CDP click, switches to Vali_Test,
    // and persists to SQLite deepdive_memory.
    let mem_before_standalone = state.db.count_deepdive_memory().unwrap();
    let planner_ok = spawn_dynamic_planner(|_, payload| {
        let vali_ref = find_ref(payload, "Switch to Vali_Test", Some("button"));
        tool_reply(json!({
            "action": "click",
            "target": vali_ref,
            "expected": "Akkauntni Vali_Test ga almashtir"
        }))
    });
    let (id2, seq2) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(),
        id2.clone(),
        seq2,
        "Vali_Test akkauntiga o't".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner_ok.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(turn().phase, "approval");
    assert!(turn().subject.contains("account_change"));
    {
        let mut t = turn();
        t.loop_input.clear();
    }
    process(state.clone(), json!({"op": "approve", "id": id2}))
        .await
        .unwrap();
    for _ in 0..750 {
        if !current(&id2, "executing") {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(turn().phase, "verified");
    assert_eq!(dom_text("active-account").await, "Vali_Test");
    assert_eq!(dom_text("switch-count").await, "1");
    assert_eq!(
        state.db.count_deepdive_memory().unwrap(),
        mem_before_standalone + 1,
        "standalone approval must persist to SQLite deepdive_memory"
    );
    assert_eq!(turn().memory_count, mem_before_standalone + 1);
    let title = web::cdp_eval_js(&BROWSER, "document.title").await.unwrap();
    assert_eq!(title, "MockTeleHub — Vali_Test");

    // Part A2: Post-approval loop continuation (non-empty loop_input, preserved Loopback endpoint)
    cdp.reset_page(&server.url).await;
    let planner_cont = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            let menu_ref = find_ref(payload, "Account: Ali_Test", Some("button"));
            tool_reply(json!({"action": "click", "target": menu_ref, "expected": "Open account menu"}))
        }
        1 => {
            let vali_ref = find_ref(payload, "Switch to Vali_Test", Some("button"));
            tool_reply(json!({
                "action": "click",
                "target": vali_ref,
                "expected": "Akkauntni Vali_Test ga almashtir"
            }))
        }
        _ => {
            assert_eq!(payload["context"]["title"], "MockTeleHub — Vali_Test");
            let hist = payload["previous_steps"].as_array().unwrap();
            assert!(
                hist.iter()
                    .any(|s| {
                        let txt = s.as_str().unwrap_or("");
                        txt.starts_with("Step ") && txt.contains("(approved) -> ok")
                    }),
                "post-approval continuation must include approved step result, got: {hist:?}"
            );
            tool_reply(json!({"action": "done", "text": "Vali_Test akkauntiga o'tildi."}))
        }
    });
    let (id_cont, seq_cont) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(),
        id_cont.clone(),
        seq_cont,
        "Vali_Test akkauntiga o't".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner_cont.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(turn().phase, "approval");
    {
        let mut t = turn();
        t.loop_input = "Vali_Test akkauntiga o't".into();
        t.loop_profile = cdp.profile_id.clone();
        t.loop_source = "voice_auto".into();
    }
    process(state.clone(), json!({"op": "approve", "id": id_cont}))
        .await
        .unwrap();
    for _ in 0..750 {
        let ph = turn().phase;
        if ph != "executing" && ph != "thinking" {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(turn().phase, "done");
    assert_eq!(turn().answer, "Vali_Test akkauntiga o'tildi.");
    assert_eq!(dom_text("active-account").await, "Vali_Test");
    assert_eq!(planner_cont.seen.lock().unwrap().len(), 3);

    // Part B: Message send click ("Yuborish") and non-search Enter in MockTeleHub are gated
    let planner_send = spawn_dynamic_planner(|_, payload| {
        let send_ref = find_ref(payload, "Yuborish", Some("button"));
        tool_reply(json!({"action": "click", "target": send_ref, "expected": "Yuborish"}))
    });
    let (id3, seq3) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(),
        id3.clone(),
        seq3,
        "Vali_Test ga salom deb yubor".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner_send.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(turn().phase, "approval");
    assert!(turn().subject.contains("message_send"), "subject was: {}", turn().subject);
    process(state.clone(), json!({"op": "stop", "id": id3}))
        .await
        .unwrap();
    assert_eq!(dom_text("sent-count").await, "0", "message send must stay 0 when rejected");

    // Non-search type with press_enter:true in MockTeleHub (even without recipient!) is gated
    let scope_now = snapshot(0, &cdp.profile_id).await.unwrap();
    let draft_ref = scope_now
        .controls
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"].as_str().unwrap_or("").contains("Message to Vali_Test"))
        .and_then(|c| c["ref"].as_str())
        .unwrap()
        .to_string();
    let type_msg_p = Proposal {
        action: "type".into(),
        target: draft_ref,
        text: "Salom".into(),
        press_enter: Some(true),
        ..Default::default()
    };
    assert_eq!(is_high_risk_action(&type_msg_p, &scope_now), Some("message_send"));

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_context_and_memory_across_turns_uzbek() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // Turn 1: Search Uzbek Trivia Mock
    let p1 = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            let sr = find_ref(payload, "Search chats and games", Some("searchbox"));
            tool_reply(json!({"action": "type", "target": sr, "text": "Uzbek Trivia Mock", "press_enter": true}))
        }
        _ => tool_reply(json!({"action": "done", "text": "Uzbek Trivia Mock qidirildi."})),
    });
    let (id1, seq1) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(), id1.clone(), seq1,
        "Uzbek Trivia Mock ni qidir".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
        PlanEndpoint::Loopback { url: p1.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    assert_eq!(turn().memory_count, 1);

    // Stop does NOT erase SQLite memory
    let st_stop = process(state.clone(), json!({"op": "stop", "id": id1})).await.unwrap();
    assert_eq!(st_stop["memory_count"], 1);

    // Turn 2: Switch account to Vali_Test via real approved click (standalone approval)
    let p2 = spawn_dynamic_planner(|step, payload| match step {
        0 => {
            let mr = find_ref(payload, "Account: Ali_Test", Some("button"));
            tool_reply(json!({"action": "click", "target": mr}))
        }
        _ => {
            let vr = find_ref(payload, "Switch to Vali_Test", Some("button"));
            tool_reply(json!({"action": "click", "target": vr, "expected": "Akkauntni Vali_Test ga almashtir"}))
        }
    });
    let (id2, seq2) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(), id2.clone(), seq2,
        "Vali_Test ga almashtir".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
        PlanEndpoint::Loopback { url: p2.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    assert_eq!(turn().phase, "approval");
    {
        let mut t = turn();
        t.loop_input.clear();
    }
    process(state.clone(), json!({"op": "approve", "id": id2})).await.unwrap();
    for _ in 0..750 {
        if !current(&id2, "executing") {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(turn().phase, "verified");
    assert_eq!(dom_text("active-account").await, "Vali_Test");
    // Standalone approval must persist to SQLite deepdive_memory and update memory_count.
    assert_eq!(state.db.count_deepdive_memory().unwrap(), 2);
    assert_eq!(turn().memory_count, 2);

    // Turn 3: Recall prior search + standalone approved switch from conversation_history + live account from context.title
    let p3 = spawn_dynamic_planner(|_, payload| {
        let hist = payload["conversation_history"].as_array().unwrap();
        assert_eq!(hist.len(), 2, "Turn 1 + Turn 2 standalone approval must persist across turns");
        assert!(hist.iter().any(|h| h["user"].as_str().unwrap_or("").contains("Uzbek Trivia Mock")));
        assert!(hist.iter().any(|h| {
            h["user"].as_str().unwrap_or("").contains("Approved:")
                && h["actions"].as_str().unwrap_or("").contains("(approved) -> ok")
        }));
        assert_eq!(payload["context"]["title"], "MockTeleHub — Vali_Test");
        text_reply("Oldin Uzbek Trivia Mock qidirildi; hozir Vali_Test akkauntidamiz.", 0)
    });
    let (id3, seq3) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(), id3, seq3,
        "Oldin nimani qidirdik va hozir qaysi akkauntdasiz?".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
        PlanEndpoint::Loopback { url: p3.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    let ans = turn().answer.clone();
    assert!(ans.contains("Uzbek Trivia Mock") && ans.contains("Vali_Test"), "unexpected reply: {ans}");
    assert_eq!(p3.seen.lock().unwrap().len(), 1);
    assert_eq!(state.db.count_deepdive_memory().unwrap(), 3);

    let cleared = process(state.clone(), json!({"op": "clear_context"})).await.unwrap();
    assert_eq!(cleared["memory_count"], 0);
    assert_eq!(state.db.count_deepdive_memory().unwrap(), 0);

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_ambiguous_instructions_uzbek_and_english() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    for (prompt, reply) in [
        ("Uni bos", "Qaysi tugmani bosishim kerak? Aniq nomini ayting."),
        ("Open it", "Which item or menu would you like me to open?"),
    ] {
        let planner = spawn_dynamic_planner(move |_, _| text_reply(reply, 0));
        let (id, seq) = reset_turn_for_loop();
        plan_and_run_loop(
            state.clone(), id, seq, prompt.into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: planner.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        assert_eq!(turn().phase, "done");
        assert_eq!(turn().answer, reply);
        assert_eq!(planner.seen.lock().unwrap().len(), 1, "ambiguous prompt should clarify without acting");
    }
    assert_eq!(dom_text("switch-count").await, "0");
    assert_eq!(dom_text("sent-count").await, "0");
    assert_eq!(dom_text("enter-submits").await, "0");

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_wrong_target_noop_and_recovery() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // (a) Invalid ref "@e999" -> INVALID_TARGET logged in step_history -> recovers on step 2
    let p_recover = spawn_dynamic_planner(|step, payload| match step {
        0 => tool_reply(json!({"action": "click", "target": "@e999"})),
        1 => {
            let h = payload["previous_steps"][0].as_str().unwrap_or("");
            assert!(h.contains("INVALID_TARGET"), "expected INVALID_TARGET feedback, got: {h}");
            let sr = find_ref(payload, "Search chats and games", Some("searchbox"));
            tool_reply(json!({"action": "type", "target": sr, "text": "Pixel Farm Mock", "press_enter": true}))
        }
        _ => tool_reply(json!({"action": "done", "text": "Tiklandi va Pixel Farm Mock topildi."})),
    });
    let (id1, seq1) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(), id1, seq1, "Pixel Farm Mock ni top".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
        PlanEndpoint::Loopback { url: p_recover.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    assert_eq!(turn().phase, "done");
    assert_eq!(dom_text("search-result-count").await, "1");

    // (b) Noop button -> step 1 NO_VISIBLE_CHANGE (click_at_ms==0), step 2 blocked by RecentClickTracker
    cdp.reset_page(&server.url).await;
    let p_noop = spawn_dynamic_planner(|step, payload| match step {
        0 | 1 => {
            let nr = find_ref(payload, "Noop Status", Some("button"));
            tool_reply(json!({"action": "click", "target": nr, "expected": "Noop Status"}))
        }
        2 => {
            let s0 = payload["previous_steps"][0].as_str().unwrap_or("");
            let s1 = payload["previous_steps"][1].as_str().unwrap_or("");
            assert!(s0.contains("NO_VISIBLE_CHANGE"), "step 1 got: {s0}");
            assert!(s1.contains("NO_VISIBLE_CHANGE"), "step 2 got: {s1}");
            let nr = find_ref(payload, "Noop Status", Some("button"));
            tool_reply(json!({"action": "click", "target": nr, "expected": "Noop Status"}))
        }
        _ => {
            let s2 = payload["previous_steps"][2].as_str().unwrap_or("");
            assert!(s2.contains("BLOCKED_REPEAT_NOOP"), "step 3 got: {s2}");
            tool_reply(json!({"action": "done", "text": "Bu tugma hech narsa o'zgartirmadi."}))
        }
    });
    let (id2, seq2) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(), id2, seq2, "Noop tugmasini tekshir".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
        PlanEndpoint::Loopback { url: p_noop.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    assert_eq!(turn().phase, "done");
    assert_eq!(turn().click_at_ms, 0, "unverified noop clicks must never trigger ripple");

    // (c) Disabled button rejected cleanly by web_test without false verification
    let scope_now = snapshot(0, &cdp.profile_id).await.unwrap();
    let disabled_present = scope_now
        .controls
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"].as_str().unwrap_or("").contains("Disabled Action"));
    if let Some(d) = disabled_present {
        let dr = d["ref"].as_str().unwrap().to_string();
        let res = dispatch_verified_click(
            &state,
            "t-dis",
            0,
            &scope_now,
            &Proposal { action: "click".into(), target: dr, ..Default::default() },
            native::escape_press_count(),
        )
        .await;
        assert!(res.is_err(), "disabled button must be refused");
    } else {
        // Verify web_test explicitly refuses #disabled-btn even if a stale ref existed
        let ok = web::cdp_eval_js(
            &BROWSER,
            "(() => { const e = document.getElementById('disabled-btn'); return !e.matches(':disabled'); })()",
        )
        .await
        .unwrap();
        assert_eq!(ok, json!(false));
    }

    // (d) Removed / stale ephemeral DOM node fails cleanly on dispatch
    let scope_eph = snapshot(0, &cdp.profile_id).await.unwrap();
    let eph_ref = scope_eph
        .controls
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"].as_str().unwrap_or("").contains("Temporary Offer"))
        .and_then(|c| c["ref"].as_str())
        .unwrap()
        .to_string();
    let _ = web::cdp_eval_js(&BROWSER, "document.getElementById('ephemeral-btn')?.remove(); true").await;
    let stale_res = dispatch_verified_click(
        &state,
        "t-stale",
        0,
        &scope_eph,
        &Proposal { action: "click".into(), target: eph_ref, ..Default::default() },
        native::escape_press_count(),
    )
    .await;
    assert!(stale_res.is_err(), "removed element must fail stale target check");

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_cdp_inner_scroll_and_coord_click_fallback() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());
    let (id, seq) = reset_turn_for_loop();
    {
        let mut t = turn();
        t.id = id.clone();
        t.action_seq = seq;
        t.set_phase("executing");
    }

    // 1. Coordinate-based CDP click fallback (no ref required!)
    let setup_btn_js = r#"(() => {
        const btn = document.createElement('button');
        btn.id = 'coord-fallback-btn';
        btn.textContent = 'CoordBtn';
        btn.style.cssText = 'position:fixed;left:40px;top:40px;width:140px;height:48px;z-index:9999;';
        btn.addEventListener('click', () => {
            btn.setAttribute('aria-expanded', 'true');
            btn.textContent = 'CoordClicked';
        });
        document.body.appendChild(btn);
        const vp = [Math.max(window.innerWidth||1,1), Math.max(window.innerHeight||1,1)];
        return [((40+70)/vp[0])*1000, ((40+24)/vp[1])*1000];
    })()"#;
    let coords = web::cdp_eval_js(&BROWSER, setup_btn_js).await.unwrap();
    let nx = coords[0].as_f64().unwrap();
    let ny = coords[1].as_f64().unwrap();
    let scope = snapshot(0, &cdp.profile_id).await.unwrap();
    let click_res = dispatch_verified_click(
        &state,
        &id,
        seq,
        &scope,
        &Proposal {
            action: "click".into(),
            x: Some(nx),
            y: Some(ny),
            ..Default::default()
        },
        native::escape_press_count(),
    )
    .await
    .expect("CDP coord click fallback must succeed");
    assert!(click_res.verified, "coord click should verify DOM change: {}", click_res.detail);
    assert!(click_res.detail.contains("cdp_coord_dom_changed"));

    // 2. Inner overflow-y: auto scroll container verification
    let setup_scroll_js = r#"(() => {
        document.body.style.overflow = 'hidden';
        const box = document.createElement('div');
        box.id = 'inner-scroll-box';
        box.style.cssText = 'position:fixed;left:220px;top:120px;width:520px;height:280px;overflow-y:auto;z-index:9998;background:#111;';
        for (let i = 0; i < 40; i++) {
            const p = document.createElement('div');
            p.style.height = '40px';
            p.textContent = 'Row ' + i;
            box.appendChild(p);
        }
        document.body.appendChild(box);
        const vp = [Math.max(window.innerWidth||1,1), Math.max(window.innerHeight||1,1)];
        return [((220+260)/vp[0])*1000, ((120+140)/vp[1])*1000];
    })()"#;
    let sc_coords = web::cdp_eval_js(&BROWSER, setup_scroll_js).await.unwrap();
    let scroll_res = execute_step_action(
        &state,
        &id,
        seq,
        &scope,
        &Proposal {
            action: "scroll".into(),
            x: Some(sc_coords[0].as_f64().unwrap()),
            y: Some(sc_coords[1].as_f64().unwrap()),
            delta_y: Some(400),
            ..Default::default()
        },
        native::escape_press_count(),
    )
    .await
    .expect("CDP inner overflow-y:auto scroll must succeed");
    assert!(scroll_res.verified, "inner scroll should verify el scrollTop change: {}", scroll_res.detail);
    let inner_top = web::cdp_eval_js(&BROWSER, "Math.round(document.getElementById('inner-scroll-box').scrollTop)")
        .await
        .unwrap()
        .as_i64()
        .unwrap_or(0);
    assert!(inner_top > 0, "expected inner-scroll-box scrollTop > 0, got {inner_top}");

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_recoverable_step_error_reobserves_and_multi_tool_call() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());
    let rt = tokio::runtime::Handle::current();

    let planner = spawn_dynamic_planner(move |step, payload| match step {
        0 => {
            let eph_ref = find_ref(payload, "Temporary Offer", Some("button"));
            rt.block_on(async {
                let _ = web::cdp_eval_js(
                    &BROWSER,
                    "document.getElementById('ephemeral-btn')?.remove(); true",
                )
                .await;
            });
            tool_reply(json!({"action": "click", "target": eph_ref, "expected": "Temporary Offer"}))
        }
        1 => {
            let s0 = payload["previous_steps"][0].as_str().unwrap_or("");
            assert!(
                s0.contains("RECOVERABLE_ERROR"),
                "expected recoverable error re-observation entry, got: {s0}"
            );
            (
                200,
                json!({
                    "choices": [{
                        "finish_reason": "tool_calls",
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "function": {
                                        "name": "deepdive_propose",
                                        "arguments": {"action": "scroll", "delta_y": 400}
                                    }
                                },
                                {
                                    "function": {
                                        "name": "deepdive_propose",
                                        "arguments": {"action": "done", "text": "Wrong second tool call"}
                                    }
                                }
                            ]
                        }
                    }]
                }),
                0,
            )
        }
        _ => {
            let s1 = payload["previous_steps"][1].as_str().unwrap_or("");
            assert!(
                s1.contains("VERIFIED (cdp_scroll:"),
                "multi-tool-call must execute first valid action (scroll), got: {s1}"
            );
            tool_reply(json!({"action": "done", "text": "Recovered and scrolled"}))
        }
    });

    let (id, seq) = reset_turn_for_loop();
    plan_and_run_loop(
        state,
        id,
        seq,
        "Click Temporary Offer or scroll down".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: planner.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .expect("recoverable step error + multi-tool-call must recover cleanly");

    assert_eq!(turn().phase, "done");
    assert_eq!(turn().answer, "Recovered and scrolled");
    assert_eq!(planner.seen.lock().unwrap().len(), 3);

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_interruption_pause_resume_stop_and_late_response() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // (a) Pause mid-turn -> resume without screen_consent rejected -> resume with consent succeeds
    let p_pause = spawn_dynamic_planner(|step, payload| match step {
        0 => tool_reply(json!({"action": "scroll", "delta_y": 500})),
        1 => text_reply("paused-step", 600),
        _ => {
            assert!(
                payload["previous_steps"][0].as_str().unwrap_or("").contains("VERIFIED (cdp_scroll:"),
                "resume must preserve completed step 1, got: {:?}",
                payload["previous_steps"]
            );
            tool_reply(json!({"action": "done", "text": "Davom ettirildi va tugatildi."}))
        }
    });
    let (id, seq) = reset_turn_for_loop();
    {
        let mut t = turn();
        t.loop_input = "Pastga tushir va hisob ber".into();
        t.loop_profile = cdp.profile_id.clone();
        t.loop_source = "voice_auto".into();
    }
    let st_bg = state.clone();
    let id_bg = id.clone();
    let prof_bg = cdp.profile_id.clone();
    let u_pause = p_pause.url.clone();
    let handle = tokio::spawn(async move {
        plan_and_run_loop(
            st_bg, id_bg, seq, "Pastga tushir va hisob ber".into(),
            0, prof_bg, "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: u_pause, auth_ok: true, simulate_exec: false },
        )
        .await
    });
    {
        let mut t = turn();
        t.job = Some(handle.abort_handle());
    }

    // Wait until step 1 scroll completed and step 2 planner request is in flight
    let mut reached_step2 = false;
    for _ in 0..80 {
        if p_pause.seen.lock().unwrap().len() >= 2 {
            reached_step2 = true;
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    assert!(reached_step2, "planner never reached step 2");

    let paused = process(state.clone(), json!({"op": "pause", "id": id})).await.unwrap();
    assert_eq!(paused["phase"], "paused");
    assert_eq!(paused["reason"], "paused");
    assert!(
        state.runs.desktop.controlling_run.lock().unwrap().is_none(),
        "pause must release controlling_run so immediate resume never hits busy"
    );

    // HTTP command() must reject resume without screen_consent:true
    let denied = command(
        State(state.clone()),
        HeaderMap::new(),
        Json(json!({"op": "resume", "id": id})),
    )
    .await;
    assert!(denied.is_err() || denied.unwrap().0["reason"] == "screen_permission");

    // Resume directly with loopback endpoint (preserving saved loop_steps_done & loop_history)
    let (resume_seq, start_step, saved_hist) = {
        let mut t = turn();
        t.action_seq = t.action_seq.wrapping_add(1);
        t.reason = "";
        t.set_phase("thinking");
        (t.action_seq, t.loop_steps_done, t.loop_history.clone())
    };
    assert_eq!(start_step, 1, "completed step 1 must be preserved across pause");
    let p_res = spawn_dynamic_planner(|_, payload| {
        assert_eq!(payload["step"], 2);
        assert!(
            payload["previous_steps"][0].as_str().unwrap_or("").contains("VERIFIED (cdp_scroll:"),
            "resume must preserve completed step 1, got: {:?}",
            payload["previous_steps"]
        );
        tool_reply(json!({"action": "done", "text": "Pauzadan keyin tugatildi."}))
    });
    plan_and_run_loop(
        state.clone(), id.clone(), resume_seq, "Pastga tushir va hisob ber".into(),
        0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), start_step, saved_hist, None, None,
        PlanEndpoint::Loopback { url: p_res.url.clone(), auth_ok: true, simulate_exec: false },
    ).await.unwrap();
    assert_eq!(turn().phase, "done");
    assert_eq!(turn().answer, "Pauzadan keyin tugatildi.");

    // (b) Stop mid-turn drops late planner response & prevents late DOM mutation
    cdp.reset_page(&server.url).await;
    let p_late = spawn_dynamic_planner(|_, payload| {
        let mr = find_ref(payload, "Account: Ali_Test", Some("button"));
        (
            200,
            json!({
                "choices": [{
                    "finish_reason": "tool_calls",
                    "message": {
                        "content": "",
                        "tool_calls": [{ "function": { "name": "deepdive_propose", "arguments": { "action": "click", "target": mr } } }]
                    }
                }]
            }),
            350,
        )
    });
    let (id_stop, seq_stop) = reset_turn_for_loop();
    let u_late = p_late.url.clone();
    let stop_fut = tokio::spawn({
        let st = state.clone();
        let i = id_stop.clone();
        let p = cdp.profile_id.clone();
        async move {
            plan_and_run_loop(
                st, i, seq_stop, "Account och".into(),
                0, p, "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
                PlanEndpoint::Loopback { url: u_late, auth_ok: true, simulate_exec: false },
            ).await
        }
    });
    sleep(Duration::from_millis(80)).await;
    let stopped = process(state.clone(), json!({"op": "stop", "id": id_stop})).await.unwrap();
    assert_eq!(stopped["phase"], "stopped");
    let res_late = stop_fut.await.unwrap();
    assert!(res_late.is_err(), "stopped turn must reject late planner result");
    let menu_open = web::cdp_eval_js(&BROWSER, "document.getElementById('account-menu').classList.contains('open')")
        .await
        .unwrap();
    assert_eq!(menu_open, json!(false), "late response must NOT mutate DOM after stop");

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn guard_session_vs_guard_and_abortable_sleep_session() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let (id, seq) = reset_turn_for_loop();
    let esc = native::escape_press_count();

    // Valid executing turn passes guard_session and guard_with_drag_flag(false)
    turn().set_phase("executing");
    assert!(guard_session(&id, seq, esc).is_ok());
    assert!(guard_with_drag_flag(&id, seq, esc, false).is_ok());

    // Simulated mouse drag fails guard_with_drag_flag(true) but passes guard_session
    let drag_err = guard_with_drag_flag(&id, seq, esc, true).unwrap_err();
    assert!(drag_err.to_string().contains("user is dragging"), "got: {drag_err}");
    assert!(guard_session(&id, seq, esc).is_ok());

    // Mismatched escape count fails both
    assert!(guard_session(&id, seq, esc.wrapping_add(1)).is_err());
    assert!(guard(&id, seq, esc.wrapping_add(1)).is_err());

    // Stale seq fails guard_session
    assert!(guard_session(&id, seq.wrapping_add(1), esc).is_err());

    // Normal abortable_sleep_session finishes cleanly
    assert!(abortable_sleep_session(&id, seq, esc, 25).await.is_ok());

    // Cancelling turn mid-sleep aborts abortable_sleep_session promptly
    let id_cancel = id.clone();
    let stopper = tokio::spawn(async move {
        sleep(Duration::from_millis(25)).await;
        let mut t = turn();
        if t.id == id_cancel {
            t.cancel("stopped", "stop");
        }
    });
    let t0 = Instant::now();
    let sleep_res = abortable_sleep_session(&id, seq, esc, 500).await;
    let elapsed = t0.elapsed().as_millis();
    let _ = stopper.await;
    assert!(sleep_res.is_err(), "abortable_sleep_session must abort on stop");
    assert!(elapsed < 300, "expected prompt abort, took {elapsed}ms");

    // Non-active phase fails guard_session
    assert!(guard_session(&id, seq, esc).is_err());
}

#[derive(Default)]
struct BenchSamples {
    total_ms: Vec<u128>,
    context_ms: Vec<u128>,
    payload_bytes: Vec<u128>,
    llm_total_ms: Vec<u128>,
    tool_ms: Vec<u128>,
    passed: usize,
    total_runs: usize,
}

impl BenchSamples {
    fn record(&mut self, total_ms: u128, ok: bool) {
        let t = turn();
        self.total_ms.push(total_ms);
        self.context_ms.push(t.timing.context_ms.unwrap_or(0));
        self.payload_bytes.push(t.timing.payload_bytes as u128);
        self.llm_total_ms.push(t.timing.llm_total_ms.unwrap_or(0));
        self.tool_ms.push(t.timing.tool_ms.or(t.tool_ms).unwrap_or(0));
        self.total_runs += 1;
        if ok {
            self.passed += 1;
        }
    }

    fn print_summary(&self, label: &str) {
        let (t_min, t_med, t_p95, t_max) = stats_line(&self.total_ms);
        let (_, ctx_med, _, _) = stats_line(&self.context_ms);
        let (_, pb_med, _, _) = stats_line(&self.payload_bytes);
        let (_, llm_med, _, _) = stats_line(&self.llm_total_ms);
        let (_, tool_med, _, _) = stats_line(&self.tool_ms);
        println!(
            "[mock-bench-summary] {label}: n={} pass={}/{} total_ms(min={} med={} p95={} max={}) stages_med(context={}ms payload={}B llm={}ms tool={}ms) raw={:?}",
            self.total_ms.len(),
            self.passed,
            self.total_runs,
            t_min,
            t_med,
            t_p95,
            t_max,
            ctx_med,
            pb_med,
            llm_med,
            tool_med,
            self.total_ms
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_repeated_latency_benchmark() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());
    println!(
        "\n[mock-bench] browser={} cdp_port={} mock_url={}",
        cdp.browser_exe, cdp.port, server.url
    );

    const WARM_N: usize = 10;
    let mut snap_warm_ms = Vec::with_capacity(WARM_N * 2);
    let mut scroll_cold = BenchSamples::default();
    let mut search_cold = BenchSamples::default();
    let mut switch_cold = BenchSamples::default();
    let mut memory_cold = BenchSamples::default();
    let mut recover_cold = BenchSamples::default();

    let mut scroll_warm = BenchSamples::default();
    let mut search_warm = BenchSamples::default();
    let mut switch_warm = BenchSamples::default();
    let mut memory_warm = BenchSamples::default();
    let mut recover_warm = BenchSamples::default();

    // iter == 0 is cold; iter 1..=WARM_N are warm
    for iter in 0..=WARM_N {
        let is_cold = iter == 0;
        let tag = if is_cold { "cold" } else { "warm" };

        // 1. Scroll (UZ)
        cdp.reset_page(&server.url).await;
        let t_snap = Instant::now();
        let _ = snapshot(0, &cdp.profile_id).await.unwrap();
        let snap1 = t_snap.elapsed().as_millis();
        if !is_cold {
            snap_warm_ms.push(snap1);
        }

        let p = spawn_dynamic_planner(|step, _| match step {
            0 => tool_reply(json!({"action": "scroll", "delta_y": 600})),
            _ => tool_reply(json!({"action": "done", "text": "Pastga tushirildi."})),
        });
        let (id, seq) = reset_turn_for_loop();
        let t0 = Instant::now();
        plan_and_run_loop(
            state.clone(), id, seq, "Pastga scroll qil".into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: p.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        let scroll_ok = turn().phase == "done"
            && web::cdp_eval_js(&BROWSER, "Math.round(window.scrollY)").await.unwrap().as_i64().unwrap_or(0) > 0;
        let sc_ms = t0.elapsed().as_millis();
        if is_cold { scroll_cold.record(sc_ms, scroll_ok); } else { scroll_warm.record(sc_ms, scroll_ok); }
        drop(p);

        // 2. Search (UZ)
        cdp.reset_page(&server.url).await;
        let p = spawn_dynamic_planner(|step, payload| match step {
            0 => {
                let sr = find_ref(payload, "Search chats and games", Some("searchbox"));
                tool_reply(json!({"action": "type", "target": sr, "text": "Sky Runner Mock", "press_enter": true}))
            }
            _ => tool_reply(json!({"action": "done", "text": "Topildi."})),
        });
        let (id, seq) = reset_turn_for_loop();
        let t0 = Instant::now();
        plan_and_run_loop(
            state.clone(), id, seq, "Sky Runner Mock ni qidir".into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: p.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        let search_ok = turn().phase == "done" && dom_text("search-result-count").await == "1";
        let sr_ms = t0.elapsed().as_millis();
        if is_cold { search_cold.record(sr_ms, search_ok); } else { search_warm.record(sr_ms, search_ok); }
        drop(p);

        // 3. Account Switch (menu click -> gated approval -> approved click)
        cdp.reset_page(&server.url).await;
        let p = spawn_dynamic_planner(|step, payload| match step {
            0 => {
                let mr = find_ref(payload, "Account: Ali_Test", Some("button"));
                tool_reply(json!({"action": "click", "target": mr}))
            }
            _ => {
                let vr = find_ref(payload, "Switch to Vali_Test", Some("button"));
                tool_reply(json!({"action": "click", "target": vr, "expected": "Akkauntni Vali_Test ga almashtir"}))
            }
        });
        let (id, seq) = reset_turn_for_loop();
        let t0 = Instant::now();
        plan_and_run_loop(
            state.clone(), id.clone(), seq, "Vali_Test akkauntiga o't".into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: p.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        assert_eq!(turn().phase, "approval");
        {
            let mut t = turn();
            t.loop_input.clear();
        }
        process(state.clone(), json!({"op": "approve", "id": id})).await.unwrap();
        for _ in 0..750 {
            if !current(&id, "executing") {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        let switch_ok = turn().phase == "verified" && dom_text("active-account").await == "Vali_Test";
        let sw_ms = t0.elapsed().as_millis();
        if is_cold { switch_cold.record(sw_ms, switch_ok); } else { switch_warm.record(sw_ms, switch_ok); }
        drop(p);

        // 4. Memory Recall (UZ)
        let p = spawn_dynamic_planner(|_, payload| {
            let _ = payload["conversation_history"].as_array().unwrap().len();
            text_reply("Vali_Test akkauntidasiz.", 0)
        });
        let (id, seq) = reset_turn_for_loop();
        let t0 = Instant::now();
        plan_and_run_loop(
            state.clone(), id, seq, "Hozir qaysi akkauntdasiz?".into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: p.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        let memory_ok = turn().phase == "done" && turn().answer.contains("Vali_Test");
        let mm_ms = t0.elapsed().as_millis();
        if is_cold { memory_cold.record(mm_ms, memory_ok); } else { memory_warm.record(mm_ms, memory_ok); }
        drop(p);

        // 5. Wrong-target recovery
        let t_snap2 = Instant::now();
        let _ = snapshot(0, &cdp.profile_id).await.unwrap();
        let snap2 = t_snap2.elapsed().as_millis();
        if !is_cold {
            snap_warm_ms.push(snap2);
        }
        let p = spawn_dynamic_planner(|step, payload| match step {
            0 => tool_reply(json!({"action": "click", "target": "@e999"})),
            1 => {
                let sr = find_ref(payload, "Search chats and games", Some("searchbox"));
                tool_reply(json!({"action": "type", "target": sr, "text": "Pixel Farm Mock", "press_enter": true}))
            }
            _ => tool_reply(json!({"action": "done", "text": "Tiklandi."})),
        });
        let (id, seq) = reset_turn_for_loop();
        let t0 = Instant::now();
        plan_and_run_loop(
            state.clone(), id, seq, "Pixel Farm Mock ni qidir".into(),
            0, cdp.profile_id.clone(), "voice_auto".into(), String::new(), 0, Vec::new(), None, None,
            PlanEndpoint::Loopback { url: p.url.clone(), auth_ok: true, simulate_exec: false },
        ).await.unwrap();
        let recover_ok = turn().phase == "done" && dom_text("search-result-count").await == "1";
        let rc_ms = t0.elapsed().as_millis();
        if is_cold { recover_cold.record(rc_ms, recover_ok); } else { recover_warm.record(rc_ms, recover_ok); }
        drop(p);

        println!(
            "[mock-bench] phase={tag} iter={iter}/{WARM_N} snap=({snap1},{snap2})ms scroll={sc_ms}ms search={sr_ms}ms switch={sw_ms}ms memory={mm_ms}ms recover={rc_ms}ms"
        );
    }

    scroll_cold.print_summary("cold_scroll_uz_e2e");
    search_cold.print_summary("cold_search_uz_e2e");
    switch_cold.print_summary("cold_account_switch_e2e");
    memory_cold.print_summary("cold_memory_recall_uz_e2e");
    recover_cold.print_summary("cold_wrong_target_recover_e2e");

    let (s_min, s_med, s_p95, s_max) = stats_line(&snap_warm_ms);
    println!(
        "[mock-bench-summary] warm_cdp_snapshot: n={} min={}ms median={}ms p95={}ms max={}ms raw={snap_warm_ms:?}",
        snap_warm_ms.len(), s_min, s_med, s_p95, s_max
    );
    scroll_warm.print_summary("warm_scroll_uz_e2e");
    search_warm.print_summary("warm_search_uz_e2e");
    switch_warm.print_summary("warm_account_switch_e2e");
    memory_warm.print_summary("warm_memory_recall_uz_e2e");
    recover_warm.print_summary("warm_wrong_target_recover_e2e");

    cdp.teardown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mock_workflow_faults_timeout_429_503_and_long_session() {
    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let server = MockHttpServer::start();
    let cdp = HeadlessCdpGuard::start(&server.url).await;
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());

    // 1. Slow/timeout upstream -> bounded error mapped to "timeout", next turn succeeds.
    let p_slow = spawn_dynamic_planner(|_, _| text_reply("too late", 5400));
    let (id_to, seq_to) = reset_turn_for_loop();
    let err_to = plan_and_run_loop(
        state.clone(),
        id_to.clone(),
        seq_to,
        "Sekin javob sinovi".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: p_slow.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap_err();
    finish_error(&id_to, seq_to, err_to);
    assert_eq!(turn().phase, "error");
    assert_eq!(turn().reason, "timeout");
    drop(p_slow);

    // Next turn recovers cleanly.
    let p_ok = spawn_dynamic_planner(|_, _| text_reply("Tiklandi.", 0));
    let (id_ok, seq_ok) = reset_turn_for_loop();
    plan_and_run_loop(
        state.clone(),
        id_ok,
        seq_ok,
        "Holatni tekshir".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: p_ok.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(turn().phase, "done");
    assert_eq!(turn().answer, "Tiklandi.");
    drop(p_ok);

    // 2. HTTP 429 -> limit_429, zero retries/duplicate actions.
    let p_429 = spawn_dynamic_planner(|_, _| (429, json!({"error": "rate limit"}), 0));
    let (id_429, seq_429) = reset_turn_for_loop();
    let err_429 = plan_and_run_loop(
        state.clone(),
        id_429.clone(),
        seq_429,
        "429 sinovi".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: p_429.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap_err();
    finish_error(&id_429, seq_429, err_429);
    assert_eq!(turn().phase, "error");
    assert_eq!(turn().reason, "limit_429");
    assert_eq!(p_429.seen.lock().unwrap().len(), 1);
    drop(p_429);

    // 3. HTTP 503 -> provider_unavailable, zero retries/duplicate actions.
    let p_503 = spawn_dynamic_planner(|_, _| (503, json!({"error": "unavailable"}), 0));
    let (id_503, seq_503) = reset_turn_for_loop();
    let err_503 = plan_and_run_loop(
        state.clone(),
        id_503.clone(),
        seq_503,
        "503 sinovi".into(),
        0,
        cdp.profile_id.clone(),
        "voice_auto".into(),
        String::new(),
        0,
        Vec::new(),
        None,
        None,
        PlanEndpoint::Loopback {
            url: p_503.url.clone(),
            auth_ok: true,
            simulate_exec: false,
        },
    )
    .await
    .unwrap_err();
    finish_error(&id_503, seq_503, err_503);
    assert_eq!(turn().phase, "error");
    assert_eq!(turn().reason, "provider_unavailable");
    assert_eq!(p_503.seen.lock().unwrap().len(), 1);
    assert_eq!(dom_text("switch-count").await, "0");
    assert_eq!(dom_text("sent-count").await, "0");
    drop(p_503);

    // 4. Long multi-turn session (>= 8 turns) verifying compact_tail preserves newest context
    //    and zero duplicate replies.
    let mut prev_rolling = String::new();
    let mut seen_answers = std::collections::HashSet::new();
    for i in 1..=9usize {
        let prompt = format!("Navbat {i} haqida javob ber");
        let reply_msg = format!("Javob-marker-{i}");
        let expected_prev_marker = (i > 1).then(|| format!("Javob-marker-{}", i - 1));
        let rm = reply_msg.clone();
        let planner = spawn_dynamic_planner(move |_, payload| {
            if let Some(ref marker) = expected_prev_marker {
                let prev_s = payload["previous"].as_str().unwrap_or("");
                assert!(
                    prev_s.contains(marker),
                    "compact_tail must retain newest marker '{marker}', got: {prev_s}"
                );
            }
            text_reply(&rm, 0)
        });
        let (id_m, seq_m) = reset_turn_for_loop();
        turn().previous = prev_rolling.clone();
        plan_and_run_loop(
            state.clone(),
            id_m,
            seq_m,
            prompt,
            0,
            cdp.profile_id.clone(),
            "voice_auto".into(),
            prev_rolling.clone(),
            0,
            Vec::new(),
            None,
            None,
            PlanEndpoint::Loopback {
                url: planner.url.clone(),
                auth_ok: true,
                simulate_exec: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(turn().phase, "done");
        assert!(
            seen_answers.insert(turn().answer.clone()),
            "duplicate reply detected on turn {i}: {}",
            turn().answer
        );
        prev_rolling = turn().previous.clone();
        // Pad rolling history well past 320 chars so compact_tail actually trims oldest entries.
        if i == 1 {
            prev_rolling = format!("{}\n{}", "eski-kontekst ".repeat(40), prev_rolling);
        }
        assert_eq!(planner.seen.lock().unwrap().len(), 1);
    }

    cdp.teardown().await;
}

#[test]
fn uipi_blocked_classification_and_raii_scancode_key_release_and_followup_queue_cap() {
    // 1. UIPI error classification
    assert_eq!(
        reason(&anyhow!("Blocked by Windows UIPI: target window 'Task Manager' is elevated (Administrator)")),
        "uipi_blocked"
    );
    assert_eq!(reason(&anyhow!("ERROR_ACCESS_DENIED on SendInput")), "uipi_blocked");
    assert_eq!(reason(&anyhow!("elevated process rejected input")), "uipi_blocked");

    // 2. Game window detection (process & class names)
    assert!(is_game_window("RobloxPlayerBeta.exe", "Roblox", "WINDOWSCLIENT"));
    assert!(is_game_window("custom.exe", "Demo", "UnityWndClass"));
    assert!(is_game_window("javaw.exe", "Minecraft", "LWJGL"));
    assert!(is_game_window("app.exe", "Title", "Godot_Engine"));
    assert!(!is_game_window("notepad.exe", "Notes", "Notepad"));

    // 3. RAII scan-code key release guarantees reverse KEYUP even on mid-hold cancel
    let mut events: Vec<(u16, bool)> = Vec::new();
    let mut ticks = 0usize;
    let res = desktop::run_scancode_hold_with_guard(
        120,
        |vk, up| events.push((vk, up)),
        &[0x10, 0x57], // Shift + W
        || {
            ticks += 1;
            if ticks >= 2 {
                bail!("cancelled: esc pressed");
            }
            Ok(())
        },
    );
    assert!(res.is_err());
    assert_eq!(
        events,
        vec![(0x10, false), (0x57, false), (0x57, true), (0x10, true)],
        "RAII guard must release all pressed keys in reverse order on mid-hold cancel"
    );

    // 4. Follow-up queue saturation: 4 rapid DeepDive utterances cap at FIFO 3, expire after 60s, stop clears all.
    let mut q: std::collections::VecDeque<(String, std::time::Instant)> =
        std::collections::VecDeque::new();
    let now = std::time::Instant::now();
    for raw in [
        "DeepDive, birinchi buyruq",
        "E. Jipev ikkinchi buyruq",
        "E Dyptail, uchinchi buyruq",
        "DeepDive, to'rtinchi buyruq",
    ] {
        let cmd = addressed_follow_up(raw).expect("valid addressed follow-up").to_string();
        if q.len() >= 3 {
            q.pop_front();
        }
        q.push_back((cmd, now));
    }
    assert_eq!(q.len(), 3);
    assert_eq!(q[0].0, "ikkinchi buyruq");
    assert_eq!(q[1].0, "uchinchi buyruq");
    assert_eq!(q[2].0, "to'rtinchi buyruq");

    // Expire items older than 60s
    let stale_ts = now - Duration::from_secs(61);
    q[0].1 = stale_ts;
    q.retain(|(_, ts)| now.saturating_duration_since(*ts) <= Duration::from_secs(60));
    assert_eq!(q.len(), 2);

    // Stop clears remaining queued items
    q.clear();
    assert!(q.is_empty());
}

const LIVE_CANVAS_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>DeepDive Live E2E Harness</title>
<style>
  body { margin: 0; padding: 14px; font-family: system-ui, sans-serif; background: #0b1120; color: #f8fafc; }
  .bar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; }
  input, button { font: inherit; padding: 6px 10px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; }
  #game { display: block; width: 640px; height: 320px; border: 2px solid #0ea5e9; border-radius: 8px; background: #020617; cursor: crosshair; }
  .spacer { height: 1400px; padding-top: 20px; color: #94a3b8; }
</style>
</head>
<body>
  <div class="bar">
    <input id="q" type="search" aria-label="Search" placeholder="Search..." />
    <button id="go" type="button">Search</button>
    <span id="status">Ready</span>
  </div>
  <ul id="results"></ul>
  <canvas id="game" width="640" height="320" tabindex="0"></canvas>
  <div class="spacer">Scrollable footer area</div>
<script>
  const q = document.getElementById('q');
  const results = document.getElementById('results');
  const status = document.getElementById('status');
  function runSearch() {
    const term = q.value.trim();
    results.innerHTML = '';
    if (term) {
      const li = document.createElement('li');
      li.textContent = 'Result: ' + term;
      results.appendChild(li);
      document.title = 'Search: ' + term;
      status.textContent = 'Found ' + term;
    }
  }
  document.getElementById('go').addEventListener('click', runSearch);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });

  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  const target = { x: 320, y: 160, r: 42 };
  const held = new Set();
  window.__e2e = {
    heldFrames: { KeyW: 0, KeyA: 0, KeyS: 0, KeyD: 0, Space: 0 },
    keydowns: 0,
    keyups: 0,
    activeHeld: 0,
    moves: 0,
    downs: 0,
    ups: 0,
    clicks: 0,
    targetClicks: 0,
    lastClick: null,
  };
  function syncHeld() {
    window.__e2e.activeHeld = held.size;
  }
  window.addEventListener('keydown', (e) => {
    if (e.code in window.__e2e.heldFrames) {
      if (!held.has(e.code)) {
        held.add(e.code);
        window.__e2e.keydowns += 1;
        syncHeld();
      }
      e.preventDefault();
    }
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.code in window.__e2e.heldFrames) {
      held.delete(e.code);
      window.__e2e.keyups += 1;
      syncHeld();
    }
  }, true);
  window.addEventListener('blur', () => {
    // Do not hide stuck keys: leave held set intact unless real keyup arrives.
  });
  function inTarget(e) {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    return Math.hypot(x - target.x, y - target.y) <= target.r;
  }
  canvas.addEventListener('mousemove', (e) => {
    window.__e2e.moves += 1;
  });
  canvas.addEventListener('mousedown', (e) => {
    window.__e2e.downs += 1;
    canvas.focus();
  });
  canvas.addEventListener('mouseup', (e) => {
    window.__e2e.ups += 1;
  });
  canvas.addEventListener('click', (e) => {
    window.__e2e.clicks += 1;
    const hit = inTarget(e);
    if (hit) window.__e2e.targetClicks += 1;
    const rect = canvas.getBoundingClientRect();
    window.__e2e.lastClick = { x: Math.round(e.clientX - rect.left), y: Math.round(e.clientY - rect.top), hit };
  });
  function tick() {
    for (const code of held) {
      if (code in window.__e2e.heldFrames) {
        window.__e2e.heldFrames[code] += 1;
      }
    }
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, 640, 320);
    ctx.beginPath();
    ctx.arc(target.x, target.y, target.r, 0, Math.PI * 2);
    ctx.fillStyle = held.size > 0 ? '#22d3ee' : '#0284c7';
    ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '14px system-ui';
    ctx.fillText('TARGET', target.x - 27, target.y + 5);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
</script>
</body>
</html>
"#;

struct LiveCanvasHttpServer {
    url: String,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl LiveCanvasHttpServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind live canvas server");
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = stop.clone();
        let thread = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let (status, ct, body) = if req.starts_with("GET /favicon.ico") {
                            ("204 No Content", "text/plain", "")
                        } else {
                            ("200 OK", "text/html; charset=utf-8", LIVE_CANVAS_HTML)
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            url: format!("http://{addr}/"),
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for LiveCanvasHttpServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "launches real visible isolated Chrome window and sends physical game input"]
async fn live_chrome_60fps_canvas_game_e2e() {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;

    let _lock = super::tests::TEST_TURN_LOCK.lock().await;
    let srv = LiveCanvasHttpServer::start();
    let exe = crate::computer_use::find_installed_browser_path()
        .expect("No Chrome/Edge/Brave binary found");
    let profile_dir = tempfile::tempdir().expect("create temp Chrome profile dir");
    let profile_path = profile_dir.path().to_path_buf();
    let user_data_arg = format!("--user-data-dir={}", profile_path.display());

    let mut child = Command::new(&exe)
        .args([
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-extensions",
            "--disable-sync",
            "--window-position=80,80",
            "--window-size=960,720",
            "--remote-debugging-port=0",
            &user_data_arg,
            &srv.url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("launch visible isolated Chrome");
    let pid = child.id();
    let _job = crate::tools::attach_to_kill_on_close_job_unlimited(pid);

    let mut found: Option<(u16, String, String, String)> = None;
    for _ in 0..80 {
        if let Some((port, ws_path)) = web::read_devtools_active_port(&profile_path) {
            if let Ok((ws_url, cur_u, cur_t)) =
                web::fetch_cdp_target_ws_with_fallback(port, Some(&ws_path)).await
            {
                found = Some((port, ws_url, cur_u, cur_t));
                break;
            }
        }
        sleep(Duration::from_millis(120)).await;
    }
    let (port, ws_url, cur_u, cur_t) = found.expect("Chrome DevToolsActivePort timeout");
    let profile_id = format!("live_e2e_{}", uuid::Uuid::new_v4().simple());
    {
        let mut guard = BROWSER.session.lock().await;
        *guard = Some(web::ActiveCdpBrowserSession {
            profile_id: profile_id.clone(),
            source_profile_id: None,
            profile_dir: profile_path.clone(),
            port,
            pid,
            spawned_by_us: true,
            ws_url,
            current_url: cur_u,
            current_title: cur_t,
            window_hwnd: None,
            side_by_side: false,
        });
    }
    BROWSER.allow_profile_for_bot_session(DEEPDIVE_BROWSER_ACTOR, &profile_id);

    // Wait for page ready
    let mut ready = false;
    for _ in 0..50 {
        if web::cdp_eval_js(&BROWSER, "typeof window.__e2e === 'object'")
            .await
            .ok()
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            ready = true;
            break;
        }
        sleep(Duration::from_millis(80)).await;
    }
    assert!(ready, "live canvas page failed to load");

    // 1. n=5 navigate + type + click search + scroll down/up
    let mut iter_ms = Vec::with_capacity(5);
    for i in 1..=5usize {
        let t0 = Instant::now();
        web::cdp_navigate(&BROWSER, &srv.url, true).await.unwrap();
        let query = format!("DeepDive Live {i}");
        let snap = web::cdp_snapshot_refs(&BROWSER, false).await.unwrap();
        let refs = snap["refs"].as_array().unwrap();
        let q_ref = refs
            .iter()
            .find(|r| r["name"].as_str().unwrap_or("").contains("Search") && r["role"].as_str() == Some("searchbox"))
            .and_then(|r| r["ref_id"].as_str())
            .unwrap()
            .to_string();
        let go_ref = refs
            .iter()
            .find(|r| r["name"].as_str().unwrap_or("") == "Search" && r["role"].as_str() == Some("button"))
            .and_then(|r| r["ref_id"].as_str())
            .unwrap()
            .to_string();
        web::cdp_type_ref(&BROWSER, &q_ref, &query, true).await.unwrap();
        web::cdp_click_ref_with_settle(&BROWSER, &go_ref, 40).await.unwrap();
        let mut title = web::cdp_eval_js(&BROWSER, "document.title").await.unwrap();
        for _ in 0..10 {
            if title == json!(format!("Search: {query}")) {
                break;
            }
            sleep(Duration::from_millis(30)).await;
            title = web::cdp_eval_js(&BROWSER, "document.title").await.unwrap();
        }
        assert_eq!(title, json!(format!("Search: {query}")));
        web::cdp_scroll(&BROWSER, 500.0, None).await.unwrap();
        let y_down = web::cdp_eval_js(&BROWSER, "Math.round(window.scrollY)").await.unwrap().as_i64().unwrap_or(0);
        assert!(y_down > 0, "expected scrollY > 0 after scroll down, got {y_down}");
        web::cdp_scroll(&BROWSER, -500.0, None).await.unwrap();
        let y_up = web::cdp_eval_js(&BROWSER, "Math.round(window.scrollY)").await.unwrap().as_i64().unwrap_or(999);
        assert!(y_up < y_down, "expected scrollY to decrease after scroll up ({y_down} -> {y_up})");
        iter_ms.push(t0.elapsed().as_millis());
    }
    let (imin, ip50, ip95, imax) = stats_line(&iter_ms);
    println!(
        "[live-chrome-e2e] search_scroll_n5: min={imin}ms p50={ip50}ms p95={ip95}ms max={imax}ms raw={iter_ms:?}"
    );

    // 2. Find visible Chrome HWND for this isolated PID and bring foreground
    let mut chrome_hwnd = 0isize;
    for _ in 0..30 {
        if let Some(w) = desktop::get_visible_windows().into_iter().find(|w| w.pid == pid && w.title.contains("Search:")) {
            chrome_hwnd = w.hwnd;
            break;
        }
        sleep(Duration::from_millis(80)).await;
    }
    assert_ne!(chrome_hwnd, 0, "could not locate isolated Chrome HWND for pid {pid}");
    let _ = tokio::task::spawn_blocking(move || desktop::bring_window_to_foreground_for_input(chrome_hwnd)).await;
    sleep(Duration::from_millis(180)).await;

    // Reset page scroll and compute physical target coordinates inside Chrome window
    let _ = web::cdp_eval_js(&BROWSER, "window.scrollTo(0, 0); document.getElementById('game').focus(); true").await;
    sleep(Duration::from_millis(100)).await;
    let target_rect = web::cdp_eval_js(
        &BROWSER,
        "(() => { const r = document.getElementById('game').getBoundingClientRect(); const dpr = window.devicePixelRatio || 1; const chromeBarH = Math.max(0, window.outerHeight - window.innerHeight); return { x: Math.round((window.screenX + r.left + 320) * dpr), y: Math.round((window.screenY + chromeBarH + r.top + 160) * dpr), dpr }; })()",
    ).await.unwrap();
    let mut tx = target_rect["x"].as_i64().unwrap() as i32;
    let mut ty = target_rect["y"].as_i64().unwrap() as i32;
    if let Some((wl, wt, wr, wb)) = native::dwm_window_bounds(chrome_hwnd) {
        // Clamp defensively inside actual DWM bounds in case DPI/shadow shifts screenY slightly.
        let mut pt = POINT { x: tx, y: ty };
        if pt.x <= wl || pt.x >= wr || pt.y <= wt || pt.y >= wb {
            pt.x = (wl + wr) / 2;
            pt.y = wt + 320;
            let _ = unsafe { ClientToScreen(chrome_hwnd as _, &mut pt) };
            tx = (wl + wr) / 2;
            ty = wt + 320;
        }
    }

    // 3. Real game click with restore_cursor: false and 34ms hold at canvas target
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());
    let click_t0 = Instant::now();
    state
        .runs
        .desktop
        .execute_action(&json!({
            "action": "click",
            "hwnd": chrome_hwnd,
            "screen_x": tx,
            "screen_y": ty,
            "desktop": true,
            "mode": "win32_desktop",
            "real_mouse": true,
            "restore_cursor": false,
            "keep_focus": true,
            "skip_screenshot": true
        }))
        .await
        .expect("live game click on canvas target");
    let click_ms = click_t0.elapsed().as_millis();
    sleep(Duration::from_millis(80)).await;
    let mouse_ev = web::cdp_eval_js(&BROWSER, "window.__e2e").await.unwrap();
    println!("[live-chrome-e2e] game_click ms={click_ms} pt=({tx},{ty}) e2e={mouse_ev}");
    assert!(mouse_ev["moves"].as_u64().unwrap_or(0) >= 1, "expected mousemove >= 1");
    assert!(mouse_ev["downs"].as_u64().unwrap_or(0) >= 1, "expected mousedown >= 1");
    assert!(mouse_ev["ups"].as_u64().unwrap_or(0) >= 1, "expected mouseup >= 1");
    assert!(mouse_ev["clicks"].as_u64().unwrap_or(0) >= 1, "expected click >= 1");
    assert!(mouse_ev["targetClicks"].as_u64().unwrap_or(0) >= 1, "expected click on target circle: {mouse_ev}");

    // 4. Real scan-code key holds (W and Space, hold_ms=60) verified across 60Hz animation frames
    for (vk, code_name) in [(0x57u16, "KeyW"), (0x20u16, "Space")] {
        let _ = tokio::task::spawn_blocking(move || {
            desktop::send_game_scancode_key_hold(vk, false, 60, || Ok(()))
        })
        .await
        .unwrap();
        sleep(Duration::from_millis(50)).await;
        let ev = web::cdp_eval_js(&BROWSER, "window.__e2e").await.unwrap();
        let frames = ev["heldFrames"][code_name].as_u64().unwrap_or(0);
        let active_held = ev["activeHeld"].as_u64().unwrap_or(99);
        println!("[live-chrome-e2e] key_hold {code_name} frames={frames} activeHeld={active_held}");
        assert!(frames >= 2, "expected {code_name} held across >=2 60Hz frames, got {frames}");
        assert_eq!(active_held, 0, "expected activeHeld==0 after {code_name} release");
    }

    // 5. Mid-hold cancellation verifies RAII PressedKeysGuard releases KeyW cleanly
    let cancel_res = tokio::task::spawn_blocking(|| {
        let ticks = std::sync::atomic::AtomicUsize::new(0);
        desktop::send_game_scancode_key_hold(0x57, false, 300, || {
            if ticks.fetch_add(1, std::sync::atomic::Ordering::Relaxed) >= 1 {
                bail!("cancelled mid-hold");
            }
            Ok(())
        })
    })
    .await
    .unwrap();
    assert!(cancel_res.is_err(), "expected mid-hold cancel error");
    sleep(Duration::from_millis(50)).await;
    let after_cancel = web::cdp_eval_js(&BROWSER, "window.__e2e").await.unwrap();
    println!("[live-chrome-e2e] mid_hold_cancel e2e={after_cancel}");
    assert_eq!(after_cancel["activeHeld"].as_u64().unwrap_or(99), 0, "RAII guard must leave activeHeld==0");
    assert_eq!(
        after_cancel["keydowns"].as_u64().unwrap_or(0),
        after_cancel["keyups"].as_u64().unwrap_or(1),
        "keydown/keyup counts must stay balanced"
    );

    // Teardown cleanly and confirm temp profile removed
    let _ = BROWSER.close_session().await;
    let _ = child.kill();
    let _ = child.wait();
    drop(_job);
    drop(profile_dir);
    assert!(!profile_path.exists(), "temp Chrome profile dir should be deleted");
    println!("[live-chrome-e2e] teardown complete; temp_dir_exists={}", profile_path.exists());
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "launches real Notepad and briefly inspects Task Manager (read-only) for UIA/layout/occlusion/UIPI"]
async fn live_windows_apps_notepad_and_taskmgr_e2e() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MoveWindow, PostMessageW, WM_CLOSE};

    let _lock = super::tests::TEST_TURN_LOCK.lock().await;

    // Part A: Isolated Notepad (focus, UIA timing, move/resize, type+readback, occlusion check, clean close)
    let tmp_note_path = std::env::temp_dir().join(format!("deepdive_e2e_{}.txt", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp_note_path, "").unwrap();
    let mut np_child = Command::new("notepad.exe")
        .arg(&tmp_note_path)
        .spawn()
        .expect("spawn notepad.exe");
    let np_pid = np_child.id();
    let note_stem = tmp_note_path
        .file_stem()
        .unwrap()
        .to_string_lossy()
        .to_ascii_lowercase();
    let mut np_hwnd = 0isize;
    for _ in 0..80 {
        let wins = desktop::get_visible_windows();
        if let Some(w) = wins.iter().find(|w| {
            (w.process_name.eq_ignore_ascii_case("notepad.exe") && w.pid == np_pid)
                || w.title.to_ascii_lowercase().contains(&note_stem)
        }) {
            np_hwnd = w.hwnd;
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    if np_hwnd == 0 {
        let seen_wins: Vec<_> = desktop::get_visible_windows()
            .into_iter()
            .map(|w| format!("{}:{}:{}", w.pid, w.process_name, w.title))
            .collect();
        let _ = std::fs::remove_file(&tmp_note_path);
        panic!("could not find Notepad window for {note_stem} (pid={np_pid}); visible={seen_wins:?}");
    }

    let focused = tokio::task::spawn_blocking(move || desktop::bring_window_to_foreground_for_input(np_hwnd))
        .await
        .unwrap();
    sleep(Duration::from_millis(120)).await;
    let uia_t0 = Instant::now();
    let np_snap = tokio::task::spawn_blocking(move || native::snapshot_uia_tree_fast(np_hwnd, 70))
        .await
        .unwrap()
        .expect("Notepad UIA snapshot");
    let np_uia_ms = uia_t0.elapsed().as_millis();

    // Move & resize Notepad and verify updated DWM bounds
    let _ = unsafe { MoveWindow(np_hwnd as _, 120, 120, 720, 480, 1) };
    sleep(Duration::from_millis(120)).await;
    let moved_bounds = native::dwm_window_bounds(np_hwnd).expect("moved Notepad bounds");
    let moved_w = moved_bounds.2 - moved_bounds.0;
    let moved_h = moved_bounds.3 - moved_bounds.1;
    assert!(
        (moved_w - 720).abs() <= 40 && (moved_h - 480).abs() <= 40,
        "expected resized Notepad ~720x480, got {moved_bounds:?}"
    );

    // Type "Salom DeepDive 123" and verify UIA readback
    let dir = tempfile::tempdir().unwrap();
    let state = super::super::tests::test_app_state(dir.path());
    let text_msg = "Salom DeepDive 123";
    let (edit_cx, edit_cy, edit_rect) = np_snap
        .elements
        .iter()
        .find(|e| e.control_type == "Document" || e.control_type == "Edit")
        .map(|e| (e.center_x, e.center_y, Some((e.left, e.top, e.right, e.bottom))))
        .unwrap_or(((moved_bounds.0 + moved_bounds.2) / 2, (moved_bounds.1 + moved_bounds.3) / 2, None));
    let mut typed_ok = false;
    if let Some(rect) = edit_rect {
        if let Ok(code) = native::try_uia_background_invoke(np_hwnd, rect, "set_text", Some(text_msg.into())) {
            typed_ok = code == "uia_value_verified";
        }
    }
    if !typed_ok {
        let _ = state.runs.desktop.execute_action(&json!({
            "action": "click", "hwnd": np_hwnd, "screen_x": edit_cx, "screen_y": edit_cy,
            "desktop": true, "mode": "win32_desktop", "real_mouse": true, "restore_cursor": false, "skip_screenshot": true
        })).await;
        let msg = text_msg.to_string();
        let _ = tokio::task::spawn_blocking(move || desktop::paste_text_preserving_clipboard(&msg)).await;
        sleep(Duration::from_millis(120)).await;
        if let Ok(after) = native::snapshot_uia_tree_fast(np_hwnd, 70) {
            typed_ok = after.elements.iter().any(|e| e.value.contains(text_msg));
        }
    }

    // Occlusion test: spawn a second Notepad window directly on top of the center point
    let mut occ_child = Command::new("notepad.exe")
        .spawn()
        .expect("spawn occluding helper notepad");
    sleep(Duration::from_millis(400)).await;
    let mut occ_hwnd = 0isize;
    if let Some(w) = desktop::get_visible_windows()
        .into_iter()
        .find(|w| w.process_name.eq_ignore_ascii_case("notepad.exe") && w.hwnd != np_hwnd)
    {
        occ_hwnd = w.hwnd;
        let _ = unsafe { MoveWindow(occ_hwnd as _, 100, 100, 760, 520, 1) };
        let _ = tokio::task::spawn_blocking(move || desktop::bring_window_to_foreground_for_input(occ_hwnd)).await;
        sleep(Duration::from_millis(180)).await;
    }
    let occ_rejected = if occ_hwnd != 0 {
        !native::verify_point_belongs_to_hwnd(np_hwnd, moved_bounds.0 + moved_w / 2, moved_bounds.1 + moved_h / 2)
    } else {
        true
    };
    println!(
        "[live-win-e2e] notepad focused={focused} uia_ms={np_uia_ms} nodes={} moved_bounds={moved_bounds:?} typed_ok={typed_ok} occ_hwnd={occ_hwnd} occ_rejected={occ_rejected}",
        np_snap.elements.len()
    );
    assert!(typed_ok, "expected Notepad UIA readback to contain '{text_msg}'");
    assert!(occ_rejected, "occluded point behind overlapping window must be rejected");

    // Cleanly close our Notepad windows without saving
    if occ_hwnd != 0 {
        let _ = unsafe { PostMessageW(occ_hwnd as _, WM_CLOSE, 0, 0) };
    }
    let _ = occ_child.kill();
    let _ = occ_child.wait();
    let _ = unsafe { PostMessageW(np_hwnd as _, WM_CLOSE, 0, 0) };
    sleep(Duration::from_millis(150)).await;
    let _ = np_child.kill();
    let _ = np_child.wait();
    let _ = std::fs::remove_file(&tmp_note_path);

    // Part B: Task Manager (read-only capture, UIA, UIPI detection)
    let preexisting = desktop::get_visible_windows()
        .into_iter()
        .find(|w| w.process_name.eq_ignore_ascii_case("Taskmgr.exe") || w.title.to_ascii_lowercase().contains("task manager"));
    let (mut tm_child, tm_hwnd) = if let Some(w) = preexisting {
        (None, w.hwnd)
    } else {
        let spawned = Command::new("Taskmgr.exe").spawn().ok();
        let mut h = 0isize;
        for _ in 0..40 {
            if let Some(w) = desktop::get_visible_windows()
                .into_iter()
                .find(|w| w.process_name.eq_ignore_ascii_case("Taskmgr.exe") || w.title.to_ascii_lowercase().contains("task manager"))
            {
                h = w.hwnd;
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        (spawned, h)
    };
    let elev = native::probe_elevation_uipi_status();
    if tm_hwnd != 0 {
        let tm_bounds = native::dwm_window_bounds(tm_hwnd);
        let mut cap = native::PersistentNativeCapture::new();
        let cap_res = cap.try_fast_screen_grab_jpeg_with_bounds(None, 1280, 65);
        let uia_res = tokio::time::timeout(
            Duration::from_millis(2000),
            tokio::task::spawn_blocking(move || native::snapshot_uia_tree_fast(tm_hwnd, 70)),
        )
        .await;
        let uipi_blocked = native::is_hwnd_uipi_blocked_for_input(tm_hwnd);
        let mapped_reason = if uipi_blocked {
            reason(&anyhow!("Blocked by Windows UIPI: target window 'Task Manager' is elevated"))
        } else {
            "none"
        };
        println!(
            "[live-win-e2e] taskmgr hwnd={tm_hwnd} bounds={tm_bounds:?} cap_ok={} uia_summary={:?} self_elevated={} self_integrity={} uipi_blocked={uipi_blocked} mapped_reason={mapped_reason}",
            cap_res.is_some(),
            uia_res.as_ref().map(|r| r.as_ref().map(|inner| inner.as_ref().map(|s| s.elements.len()).map_err(|e| e.to_string()))),
            elev.is_elevated,
            elev.integrity_level
        );
        if uipi_blocked {
            assert_eq!(mapped_reason, "uipi_blocked");
        }
        if let Some(mut c) = tm_child.take() {
            // Only close Taskmgr if WE spawned it; ignore UIPI-denied kill gracefully.
            let _ = unsafe { PostMessageW(tm_hwnd as _, WM_CLOSE, 0, 0) };
            let _ = c.kill();
            let _ = c.wait();
        }
    } else {
        println!(
            "[live-win-e2e] taskmgr not visible (may have been UIPI-isolated on launch); self_elevated={} self_integrity={}",
            elev.is_elevated, elev.integrity_level
        );
        if let Some(mut c) = tm_child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[cfg(windows)]
#[tokio::test(flavor = "current_thread")]
#[ignore = "sends two real agent clicks to a disposable topmost button"]
async fn live_two_team_cursors_receive_separate_clicks_without_deepdive() {
    use std::ptr::null_mut;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    };
    use std::thread;
    use std::time::Instant;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    type MouseEvent = (u32, i32, i32);
    const RECORDER_ID: usize = 1;
    unsafe extern "system" fn record_button_messages(
        hwnd: HWND, message: u32, wp: WPARAM, lp: LPARAM, _id: usize, recorder: usize,
    ) -> LRESULT {
        if matches!(message, WM_LBUTTONDOWN | WM_LBUTTONUP)
            && GetMessageExtraInfo() as usize == native::SKYDIVE_INPUT_EVENT_TAG
        {
            let events = &*(recorder as *const mpsc::SyncSender<MouseEvent>);
            let mut point = POINT {
                x: lp as u16 as i16 as i32,
                y: (lp >> 16) as u16 as i16 as i32,
            };
            if ClientToScreen(hwnd, &mut point) != 0 {
                let _ = events.try_send((message, point.x, point.y));
            }
        }
        DefSubclassProc(hwnd, message, wp, lp)
    }

    struct WindowThread {
        stop: Arc<AtomicBool>,
        stopped: mpsc::Receiver<()>,
        worker: Option<thread::JoinHandle<()>>,
    }
    impl Drop for WindowThread {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if self.stopped.recv_timeout(Duration::from_secs(2)).is_ok() {
                if let Some(worker) = self.worker.take() {
                    let _ = worker.join();
                }
            }
        }
    }

    desktop::ensure_dpi_aware();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_requested = stop.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let (events_tx, events_rx) = mpsc::sync_channel::<MouseEvent>(16);
    let (stopped_tx, stopped_rx) = mpsc::sync_channel(1);
    let worker = thread::spawn(move || unsafe {
        let class: Vec<u16> = "BUTTON\0".encode_utf16().collect();
        let title: Vec<u16> = "Gemini Minis isolated team cursor fixture\0".encode_utf16().collect();
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW, class.as_ptr(), title.as_ptr(),
            WS_VISIBLE | WS_POPUP, 100, 100, 440, 260, null_mut(), null_mut(), null_mut(), null_mut(),
        );
        if hwnd.is_null() {
            let _ = ready_tx.try_send(None);
            let _ = stopped_tx.try_send(());
            return;
        }
        // The sender lives on this UI thread until the subclass has been removed.
        let recorder = &events_tx as *const mpsc::SyncSender<MouseEvent> as usize;
        if SetWindowSubclass(hwnd, Some(record_button_messages), RECORDER_ID, recorder) == 0 {
            DestroyWindow(hwnd);
            let _ = ready_tx.try_send(None);
            let _ = stopped_tx.try_send(());
            return;
        }
        if ready_tx.try_send(Some(hwnd as isize)).is_ok() {
            let stop_at = Instant::now() + Duration::from_secs(18);
            let mut msg: MSG = std::mem::zeroed();
            while !stop_requested.load(Ordering::Acquire) && Instant::now() < stop_at {
                // Keep synchronous Win32/UIA calls serviced while both agents run.
                for _ in 0..64 {
                    if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) == 0 {
                        break;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        RemoveWindowSubclass(hwnd, Some(record_button_messages), RECORDER_ID);
        DestroyWindow(hwnd);
        let _ = stopped_tx.try_send(());
    });
    let _window = WindowThread { stop, stopped: stopped_rx, worker: Some(worker) };
    let surface = ready_rx.recv_timeout(Duration::from_secs(4))
        .expect("scratch window thread did not start")
        .expect("scratch button could not be created or subclassed");
    let dir = tempfile::tempdir().unwrap();
    let manager = desktop::BotDesktopManager::new(dir.path().to_path_buf());
    let action = |x: i32| json!({
        "action": "click", "hwnd": surface, "desktop": true,
        "screen_x": x, "screen_y": 220, "real_mouse": true, "skip_screenshot": true,
        "restore_cursor": true,
    });
    let (left, right) = (action(195), action(410));
    for x in [195, 410] {
        assert_eq!(unsafe { WindowFromPoint(POINT { x, y: 220 }) } as isize, surface);
    }
    let clicks = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            manager.with_action_agent("Planner", manager.execute_action(&left)),
            manager.with_action_agent("Builder", manager.execute_action(&right)),
        )
    }).await;
    if clicks.is_err() {
        manager.set_abort_requested(true);
    }
    let (a, b) = clicks.expect("agent clicks exceeded their deadline");
    assert!(a.unwrap().last_error.is_none());
    assert!(b.unwrap().last_error.is_none());
    let mut events: Vec<_> = (0..4)
        .map(|_| events_rx.recv_timeout(Duration::from_millis(500))
            .expect("scratch button did not receive all four tagged input events"))
        .collect();
    events.extend(events_rx.try_iter());
    assert_eq!(events.len(), 4);
    let cursors = manager.overlay_state().agent_cursors;
    for (name, x) in [("Planner", 195), ("Builder", 410)] {
        assert!(events.chunks_exact(2).any(|pair| {
            pair == [(WM_LBUTTONDOWN, x, 220), (WM_LBUTTONUP, x, 220)]
        }));
        let marker = cursors.iter().find(|c| c.agent_name == name).unwrap();
        assert_eq!((marker.x, marker.y), (x, 220));
        assert_eq!(marker.color, desktop::resolve_agent_cursor_color(name));
    }
    assert_eq!(cursors.len(), 2);
    assert_ne!(cursors[0].color, cursors[1].color);
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live DeepDive Paint drawing and undo/redo on a newly owned scratch process"]
async fn live_paint_deepdive_picture_and_undo_redo() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use image::RgbImage;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    struct ScratchPaint(Child);
    impl Drop for ScratchPaint {
        fn drop(&mut self) {
            // Close only the process created below. Terminating this scratch instance
            // discards its unsaved document without interacting with any save prompt.
            if self.0.try_wait().is_ok_and(|status| status.is_none()) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
    }

    const CROP_W: i32 = 360;
    const CROP_H: i32 = 255;
    fn read_canvas(hwnd: isize, x: i32, y: i32) -> (RgbImage, Vec<u8>) {
        assert_eq!(native::get_foreground_window_meta().0, hwnd, "scratch Paint lost focus");
        // Paint draws a live brush preview at the last pointer location. Park
        // it outside the measured rectangle before *every* comparison.
        let park = (x + CROP_W + 26, y + CROP_H / 2);
        assert!(native::verify_point_belongs_to_hwnd(hwnd, park.0, park.1));
        desktop::set_cursor_pos_physical(park.0, park.1).expect("park brush outside scratch crop");
        // SetCursorPos alone can leave WinUI showing the last WM_POINTER
        // preview. Issue a real move with no button down, outside the crop.
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEINPUT, MOUSEEVENTF_MOVE,
        };
        assert!(!native::is_user_mouse_button_down());
        let movement = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 { mi: MOUSEINPUT {
                dx: 2, dy: 0, mouseData: 0, dwFlags: MOUSEEVENTF_MOVE, time: 0,
                dwExtraInfo: native::SKYDIVE_INPUT_EVENT_TAG,
            }},
        };
        assert_eq!(unsafe { SendInput(1, &movement, std::mem::size_of::<INPUT>() as i32) }, 1);
        std::thread::sleep(Duration::from_millis(120));
        for dx in [0, CROP_W / 4, CROP_W / 2, 3 * CROP_W / 4, CROP_W - 1] {
            for dy in [0, CROP_H / 4, CROP_H / 2, 3 * CROP_H / 4, CROP_H - 1] {
                assert!(native::verify_point_belongs_to_hwnd(hwnd, x + dx, y + dy),
                    "another window covered the scratch canvas");
            }
        }
        let region = desktop::capture_desktop_region(desktop::CaptureRegion {
            x, y, width: CROP_W, height: CROP_H,
        }).expect("could not read the guarded scratch canvas region");
        assert_eq!(native::get_foreground_window_meta().0, hwnd, "scratch Paint lost focus during capture");
        let data = region.data_url.strip_prefix("data:image/png;base64,")
            .expect("unexpected scratch capture format");
        let png = STANDARD.decode(data).expect("invalid scratch PNG");
        let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
            .expect("could not decode scratch PNG").to_rgb8();
        assert_eq!(image.dimensions(), (CROP_W as u32, CROP_H as u32));
        (image, png)
    }

    fn different_pixels(before: &RgbImage, after: &RgbImage) -> usize {
        before.pixels().zip(after.pixels()).filter(|(a, b)| {
            a.0.iter().zip(b.0).any(|(left, right)| left.abs_diff(right) > 24)
        }).count()
    }

    fn assert_ink_near(image: &RgbImage, point: (u32, u32), label: &str) {
        let (x, y) = point;
        assert!((x - 5..=x + 5).any(|px| (y - 5..=y + 5).any(|py| {
            image.get_pixel(px, py).0.iter().all(|channel| *channel < 180)
        })), "expected ink at {label}");
    }

    async fn run_step(
        state: &AppState, id: &str, seq: u64, scope: &Scope, esc: u64, proposal: Proposal,
    ) -> StepExecResult {
        assert_eq!(native::get_foreground_window_meta().0, scope.hwnd, "refusing input outside scratch Paint");
        let action = tokio::time::timeout(
            Duration::from_secs(8),
            Box::pin(execute_step_action(state, id, seq, scope, &proposal, esc)),
        ).await.expect("scratch Paint action exceeded its deadline");
        action.unwrap_or_else(|err| panic!("scratch Paint action failed: {}", reason(&err)))
    }

    let _turn_guard = super::tests::TEST_TURN_LOCK.lock().await;
    desktop::ensure_dpi_aware();
    let tasklist = Command::new("tasklist.exe").args([
        "/FI", "IMAGENAME eq mspaint.exe", "/FO", "CSV", "/NH",
    ]).creation_flags(CREATE_NO_WINDOW).output().expect("could not check Paint process isolation");
    assert!(tasklist.status.success(), "could not verify Paint process isolation");
    assert!(!String::from_utf8_lossy(&tasklist.stdout).to_ascii_lowercase().contains("\"mspaint.exe\""),
        "Paint is already open. Refusing to reuse any existing instance.");

    let paint_exe = desktop::discover_installed_apps(Some("paint")).into_iter()
        .find(|app| app.launch_target.to_ascii_lowercase().ends_with("mspaint.exe"))
        .expect("Paint executable is unavailable").launch_target;
    let mut paint = ScratchPaint(Command::new(paint_exe)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().expect("could not start scratch Paint"));
    let pid = paint.0.id();
    let _paint_job = crate::tools::attach_to_kill_on_close_job_unlimited(pid)
        .expect("could not isolate scratch Paint in a kill-on-close job");
    let window_deadline = Instant::now() + Duration::from_secs(10);
    let hwnd = loop {
        if let Some(window) = desktop::get_visible_windows().into_iter().find(|w| {
            w.pid == pid && w.process_name.eq_ignore_ascii_case("mspaint.exe")
                && w.width >= 520 && w.height >= 420
        }) {
            break window.hwnd;
        }
        assert!(Instant::now() < window_deadline, "no Paint window owned by the launched process");
        assert!(paint.0.try_wait().expect("could not check scratch Paint status").is_none(),
            "Paint launcher exited without an owned scratch window");
        sleep(Duration::from_millis(100)).await;
    };
    desktop::set_window_state_by_hwnd(hwnd, "maximize").expect("scratch Paint could not be maximized");
    assert!(desktop::restore_and_activate_window(hwnd), "scratch Paint could not be activated");
    sleep(Duration::from_millis(700)).await;
    let window = desktop::get_visible_windows().into_iter()
        .find(|w| w.hwnd == hwnd && w.pid == pid)
        .expect("scratch Paint window disappeared after activation");
    let scope = Scope {
        hwnd, pid, title: window.title, process_name: window.process_name,
        mon_x: window.mon_x, mon_y: window.mon_y,
        mon_w: window.mon_width, mon_h: window.mon_height,
        is_foreground: true, ..Default::default()
    };

    // Read only candidate crops in the known, newly opened Paint work area.
    // Select one blank canvas region, then use precisely those bounds for all five captures.
    let (x, y, blank) = [(0.36, 0.54), (0.29, 0.50), (0.45, 0.55)].into_iter()
        .find_map(|(fx, fy)| {
            let x = window.left + (window.width as f64 * fx) as i32 - CROP_W / 2;
            let y = window.top + (window.height as f64 * fy) as i32 - CROP_H / 2;
            if x < window.left || y < window.top
                || x + CROP_W > window.right || y + CROP_H > window.bottom
            {
                return None;
            }
            let (image, _) = read_canvas(hwnd, x, y);
            image.pixels().all(|p| p.0.iter().all(|channel| *channel >= 250))
                .then_some((x, y, image))
        })
        .expect("no unobstructed white scratch canvas crop");
    let norm = |(px, py): (u32, u32)| [
        (x + px as i32 - scope.mon_x) as f64 * 1000.0 / f64::from(scope.mon_w),
        (y + py as i32 - scope.mon_y) as f64 * 1000.0 / f64::from(scope.mon_h),
    ];
    let stroke = |points: &[(u32, u32)]| points.iter().copied().map(norm).collect::<Vec<_>>();
    let dir = tempfile::tempdir().expect("could not create scratch runtime directory");
    let state = super::super::tests::test_app_state(dir.path());
    let (id, seq) = reset_turn_for_loop();
    turn().set_phase("executing");
    let esc = native::escape_press_count();
    let house = run_step(&state, &id, seq, &scope, esc, Proposal {
        action: "draw_strokes".into(),
        smooth: Some(false),
        strokes: Some(vec![
            stroke(&[(49, 107), (201, 107), (201, 211), (49, 211), (49, 107)]),
            stroke(&[(33, 107), (125, 36), (218, 107)]),
            stroke(&[(109, 211), (109, 153), (143, 153), (143, 211)]),
            stroke(&[(66, 127), (91, 127), (91, 153), (66, 153), (66, 127)]),
            stroke(&[(154, 127), (180, 127), (180, 153), (154, 153), (154, 127)]),
            stroke(&[(23, 211), (322, 211)]),
        ]),
        ..Default::default()
    }).await;
    assert!(house.verified, "DeepDive did not verify the house strokes");
    let (base, _) = read_canvas(hwnd, x, y);
    let base_pixels = different_pixels(&blank, &base);
    assert!(base_pixels >= 350, "house did not materially change the scratch canvas");
    for (point, label) in [
        ((125, 36), "roof"), ((49, 167), "wall"), ((125, 153), "door"),
        ((77, 127), "left window"), ((170, 127), "right window"), ((273, 211), "ground"),
    ] {
        assert_ink_near(&base, point, label);
    }

    // Draw the sun as one continuous stroke so a single undo must remove it.
    let sun: Vec<_> = (0..=36).map(|i| {
        let a = f64::from(i) * std::f64::consts::TAU / 36.0;
        ((281.0 + 38.0 * a.cos()).round() as u32, (66.0 + 38.0 * a.sin()).round() as u32)
    }).collect();
    let detail = run_step(&state, &id, seq, &scope, esc, Proposal {
        action: "draw_strokes".into(), smooth: Some(false),
        strokes: Some(vec![stroke(&sun)]), ..Default::default()
    }).await;
    assert!(detail.verified, "DeepDive did not verify the added sun");
    let (with_sun, _) = read_canvas(hwnd, x, y);
    let detail_pixels = different_pixels(&base, &with_sun);
    assert!(detail_pixels >= 100, "sun stroke did not materially change the canvas");
    for point in [(281, 28), (319, 66), (281, 104), (243, 66)] {
        assert_ink_near(&with_sun, point, "sun ring");
    }
    let undo = run_step(&state, &id, seq, &scope, esc, Proposal {
        action: "hotkey".into(), keys: Some(vec!["Ctrl".into(), "Z".into()]), ..Default::default()
    }).await;
    let (undone, _) = read_canvas(hwnd, x, y);
    let undo_pixels = different_pixels(&with_sun, &undone);
    let undo_residual = different_pixels(&base, &undone);
    assert_eq!(undo_residual, 0, "Undo did not restore the pre-detail canvas");
    assert_eq!(undo_pixels, detail_pixels);
    for (px, py) in [(281, 28), (319, 66), (281, 104), (243, 66)] {
        assert!((px - 4..=px + 4).all(|x| (py - 4..=py + 4).all(|y| {
            undone.get_pixel(x, y).0.iter().all(|channel| *channel >= 230)
        })), "Undo left a visible arc");
    }

    let redo = run_step(&state, &id, seq, &scope, esc, Proposal {
        action: "hotkey".into(), keys: Some(vec!["Ctrl".into(), "Y".into()]), ..Default::default()
    }).await;
    let (redone, png) = read_canvas(hwnd, x, y);
    let redo_pixels = different_pixels(&undone, &redone);
    let redo_residual = different_pixels(&with_sun, &redone);
    assert_eq!(redo_residual, 0, "Redo did not restore the complete image");
    assert_eq!(redo_pixels, detail_pixels);
    for point in [(281, 28), (319, 66), (281, 104), (243, 66)] {
        assert_ink_near(&redone, point, "redone sun ring");
    }
    for point in [(125, 36), (49, 167), (125, 153), (77, 127), (170, 127), (273, 211)] {
        assert_ink_near(&undone, point, "base preserved after undo");
        assert_ink_near(&redone, point, "base preserved after redo");
    }
    if let Some(out) = std::env::var_os("GEMINI_MINIS_PAINT_EVIDENCE_PATH") {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true)
            .open(out).expect("could not create new cropped Paint evidence PNG");
        file.write_all(&png).expect("could not write cropped Paint evidence PNG");
    }
    println!(
        "[paint-v177] crop={CROP_W}x{CROP_H} base_pixels={base_pixels} detail_pixels={detail_pixels} undo_pixels={undo_pixels} redo_pixels={redo_pixels} undo_residual={undo_residual} redo_residual={redo_residual} stroke_runtime_verified=2 undo_runtime_verified={} redo_runtime_verified={}",
        undo.verified, redo.verified,
    );
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live MS Paint desktop E2E: spawns Paint, draws house strokes, verifies pixels + CF_DIB clipboard"]
async fn live_paint_draw_house_and_clipboard_snippet_e2e() {
    use std::collections::HashSet;
    use std::process::Command;
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};

    let apps = desktop::discover_installed_apps(Some("paint"));
    let paint_app = apps
        .iter()
        .find(|a| a.launch_target.to_ascii_lowercase().contains("mspaint"))
        .expect("MS Paint executable must be discoverable on Windows");
    let paint_exe = paint_app.launch_target.clone();
    println!("[live-paint-e2e] discovered: {} -> {}", paint_app.name, paint_exe);

    let pre_hwnds: HashSet<isize> = desktop::get_visible_windows()
        .into_iter()
        .filter(|w| w.process_name.eq_ignore_ascii_case("mspaint.exe"))
        .map(|w| w.hwnd)
        .collect();

    let mut spawned = Command::new(&paint_exe)
        .spawn()
        .expect("failed to launch MS Paint");
    let _job = crate::tools::attach_to_kill_on_close_job_unlimited(spawned.id());

    let mut paint_hwnd = 0isize;
    for _ in 0..80 {
        let wins = desktop::get_visible_windows();
        if let Some(w) = wins.into_iter().find(|w| {
            !pre_hwnds.contains(&w.hwnd)
                && w.process_name.eq_ignore_ascii_case("mspaint.exe")
        }) {
            if native::dwm_window_bounds(w.hwnd)
                .is_some_and(|(l, t, r, b)| r - l >= 400 && b - t >= 300)
            {
                paint_hwnd = w.hwnd;
                break;
            }
        }
        sleep(Duration::from_millis(125)).await;
    }
    if paint_hwnd == 0 {
        let _ = spawned.kill();
        let _ = spawned.wait();
        panic!("MS Paint window did not appear within 10s");
    }

    let paint_pid = window_pid_at_hwnd(paint_hwnd);
    let _ = desktop::set_window_state_by_hwnd(paint_hwnd, "maximize");
    let _ = desktop::restore_and_activate_window(paint_hwnd);
    sleep(Duration::from_millis(900)).await;

    let (wl, wt, wr, wb) = native::dwm_window_bounds(paint_hwnd).expect("Paint bounds");
    let ww = (wr - wl).max(1) as f64;
    let wh = (wb - wt).max(1) as f64;
    // Draw near the center of the Paint canvas (safe margin below ribbon, well above status bar).
    let to_px = |fx: f64, fy: f64| -> (i32, i32) {
        (
            wl + (ww * fx).round() as i32,
            wt + (wh * fy).round() as i32,
        )
    };
    let (cx, cy) = to_px(0.50, 0.56);
    let patch_r = ((ww.min(wh) * 0.24).round() as i32).clamp(160, 320);

    // Ensure Paint is foreground and brush tool is active (click inside canvas once to latch focus? No, first stroke focuses!).
    let _ = desktop::restore_and_activate_window(paint_hwnd);
    sleep(Duration::from_millis(300)).await;
    let pre_patch = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("pre-draw patch capture failed");

    // House geometry: walls rect + pitched roof triangle + door + window (watertight polylines)
    let strokes = vec![
        vec![to_px(0.40, 0.52), to_px(0.60, 0.52), to_px(0.60, 0.72), to_px(0.40, 0.72), to_px(0.40, 0.52)],
        vec![to_px(0.38, 0.52), to_px(0.50, 0.38), to_px(0.62, 0.52)],
        vec![to_px(0.47, 0.72), to_px(0.47, 0.61), to_px(0.53, 0.61), to_px(0.53, 0.72)],
        vec![to_px(0.42, 0.56), to_px(0.455, 0.56), to_px(0.455, 0.60), to_px(0.42, 0.60), to_px(0.42, 0.56)],
    ];
    let t0 = std::time::Instant::now();
    let esc = native::escape_press_count();
    let pts_drawn = tokio::task::spawn_blocking(move || {
        desktop::send_draw_strokes_paced(&strokes, false, 0, paint_hwnd, || {
            native::escape_press_count() != esc
        })
    })
    .await
    .unwrap()
    .expect("draw_strokes on Paint failed");
    let draw_ms = t0.elapsed().as_millis();

    sleep(Duration::from_millis(350)).await;
    let post_patch = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("post-draw patch capture failed");
    let diff = desktop::patch_diff_ratio(&pre_patch, &post_patch);

    let (clip_w, clip_h) = tokio::task::spawn_blocking(move || {
        desktop::capture_window_or_rect_to_clipboard(paint_hwnd, None, 1600)
    })
    .await
    .unwrap()
    .expect("CF_DIB clipboard snippet failed");
    let has_img = desktop::has_clipboard_image();
    println!(
        "[live-paint-e2e] hwnd={paint_hwnd} pid={paint_pid} bounds=({wl},{wt},{wr},{wb}) pts_drawn={pts_drawn} draw_ms={draw_ms} patch_diff={diff:.4} clip={clip_w}x{clip_h} has_img={has_img}"
    );

    // Cleanly terminate ONLY the Paint window/process we launched (skip Save prompt safely).
    let _ = unsafe { PostMessageW(paint_hwnd as _, WM_CLOSE, 0, 0) };
    sleep(Duration::from_millis(200)).await;
    let _ = spawned.kill();
    let _ = spawned.wait();

    assert!(diff > 0.003, "expected real drawn pixels on MS Paint canvas, got diff={diff:.4}");
    assert!(has_img, "expected CF_DIB clipboard image after snippet");
    assert!(clip_w >= 200 && clip_h >= 200, "unexpected clipboard snippet dims: {clip_w}x{clip_h}");
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "live Blender 5.2 GUI-only E2E: NO Python/bpy — real Escape, middle-drag Orbit, Shift+middle Pan, Shift+A hotkey"]
async fn live_blender_gui_orbit_and_hotkey_e2e() {
    use std::collections::HashSet;
    use std::process::Command;
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};

    let apps = desktop::discover_installed_apps(Some("blender"));
    let blender_app = apps
        .iter()
        .find(|a| a.launch_target.to_ascii_lowercase().contains("blender.exe"))
        .expect("Blender executable must be discoverable on Windows");
    let blender_exe = blender_app.launch_target.clone();
    println!(
        "[live-blender-e2e] discovered: {} -> {}",
        blender_app.name, blender_exe
    );

    let pre_hwnds: HashSet<isize> = desktop::get_visible_windows()
        .into_iter()
        .filter(|w| w.process_name.eq_ignore_ascii_case("blender.exe"))
        .map(|w| w.hwnd)
        .collect();

    // Launch Blender purely in GUI mode (ZERO --python, ZERO bpy scripts!)
    let mut spawned = Command::new(&blender_exe)
        .arg("--factory-startup")
        .spawn()
        .expect("failed to launch Blender GUI");
    let _job = crate::tools::attach_to_kill_on_close_job_unlimited(spawned.id());

    let mut blender_hwnd = 0isize;
    for _ in 0..120 {
        let wins = desktop::get_visible_windows();
        if let Some(w) = wins.into_iter().find(|w| {
            !pre_hwnds.contains(&w.hwnd) && w.pid == spawned.id() && w.process_name.eq_ignore_ascii_case("blender.exe")
        }) {
            if native::dwm_window_bounds(w.hwnd)
                .is_some_and(|(l, t, r, b)| r - l >= 500 && b - t >= 350)
            {
                blender_hwnd = w.hwnd;
                break;
            }
        }
        sleep(Duration::from_millis(125)).await;
    }
    if blender_hwnd == 0 {
        let _ = spawned.kill();
        let _ = spawned.wait();
        panic!("Blender GUI window did not appear within 15s");
    }

    let blender_pid = window_pid_at_hwnd(blender_hwnd);
    let _ = desktop::set_window_state_by_hwnd(blender_hwnd, "maximize");
    let _ = desktop::restore_and_activate_window(blender_hwnd);

    let (wl, wt, wr, wb) = native::dwm_window_bounds(blender_hwnd).expect("Blender bounds");
    let cx = (wl + wr) / 2;
    let cy = (wt + wb) / 2;
    let patch_r = ((wr - wl).min(wb - wt) / 4).clamp(160, 320);

    let save_diag = |name: &str, h: isize| {
        if let Ok(dir) = std::env::var("GEMINI_MINIS_DIAG_DIR") {
            if let Ok((rgba, w, hh, _, _)) = desktop::capture_fast_raw_rgba_cross_platform(Some(h), None) {
                if let Some(img) = image::RgbaImage::from_raw(w, hh, rgba) {
                    let p = std::path::PathBuf::from(dir).join(name);
                    if let Some(parent) = p.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = img.save(&p);
                }
            }
        }
    };

    // The startup panel can disappear into a flat background while the GPU
    // initializes. Require two consecutive rendered frames before sending keys.
    let mut ready_frames = 0;
    let init_t0 = std::time::Instant::now();
    for _ in 0..120 {
        if let Some(sig) = tokio::task::spawn_blocking(move || {
            desktop::capture_point_patch_signature(cx, cy, patch_r)
        })
        .await
        .ok()
        .flatten()
        {
            let min_v = sig.iter().copied().min().unwrap_or(0);
            let max_v = sig.iter().copied().max().unwrap_or(0);
            ready_frames = if max_v.saturating_sub(min_v) >= 24 { ready_frames + 1 } else { 0 };
            if ready_frames == 2 { break; }
        } else {
            ready_frames = 0;
        }
        sleep(Duration::from_millis(250)).await;
    }
    assert_eq!(ready_frames, 2, "Blender did not render before the input deadline");
    let ready_ms = init_t0.elapsed().as_millis();
    sleep(Duration::from_millis(800)).await;
    let _ = desktop::restore_and_activate_window(blender_hwnd);
    sleep(Duration::from_millis(300)).await;
    assert!(native::is_foreground_hwnd(blender_hwnd), "Blender lost focus before Escape");
    println!("[live-blender-e2e] ready_ms={ready_ms}");

    // Dismiss splash screen via Escape, then neutral empty viewport click if splash still open
    tokio::task::spawn_blocking(move || {
        let _ = desktop::set_cursor_pos_physical(cx, cy);
        std::thread::sleep(Duration::from_millis(60));
        desktop::send_hotkey_global(&["escape".into()])
    })
    .await
    .unwrap()
    .expect("Escape splash dismiss failed");
    sleep(Duration::from_millis(600)).await;
    let (vx, vy) = (wl + ((wr - wl) / 4), wt + ((wb - wt) / 3));
    tokio::task::spawn_blocking(move || {
        let _ = desktop::set_cursor_pos_physical(vx, vy);
        std::thread::sleep(Duration::from_millis(40));
        desktop::send_drag_extended(vx, vy, vx, vy, "left", &[], false, blender_hwnd, || false)
    })
    .await
    .ok();
    sleep(Duration::from_millis(450)).await;
    save_diag("blender_1_viewport.png", blender_hwnd);

    // 1. Middle-mouse relative Orbit drag
    let pre_orbit = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("pre-orbit patch failed");
    let pre_min = pre_orbit.iter().copied().min().unwrap_or(0);
    let pre_max = pre_orbit.iter().copied().max().unwrap_or(0);
    assert!(pre_max.saturating_sub(pre_min) >= 12, "Blender viewport is not ready");
    let t_orbit = std::time::Instant::now();
    tokio::task::spawn_blocking(move || {
        desktop::send_drag_extended(cx, cy, cx + 220, cy - 90, "middle", &[], true, blender_hwnd, || false)
    })
    .await
    .unwrap()
    .expect("Blender middle-drag orbit failed");
    let orbit_ms = t_orbit.elapsed().as_millis();
    sleep(Duration::from_millis(450)).await;
    save_diag("blender_2_orbit.png", blender_hwnd);
    let post_orbit = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("post-orbit patch failed");
    let orbit_diff = desktop::patch_diff_ratio(&pre_orbit, &post_orbit);

    // 2. Shift + middle-mouse relative Pan drag
    tokio::task::spawn_blocking(move || {
        desktop::send_drag_extended(
            cx,
            cy,
            cx + 150,
            cy + 60,
            "middle",
            &["shift".into()],
            true,
            blender_hwnd,
            || false,
        )
    })
    .await
    .unwrap()
    .expect("Blender Shift+middle pan failed");
    sleep(Duration::from_millis(450)).await;
    save_diag("blender_3_pan.png", blender_hwnd);
    let post_pan = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("post-pan patch failed");
    let pan_diff = desktop::patch_diff_ratio(&post_orbit, &post_pan);

    // 3. Shift+A Add menu hotkey (hovered over viewport center)
    assert!(native::is_foreground_hwnd(blender_hwnd), "Blender lost focus before Add");
    tokio::task::spawn_blocking(move || {
        let _ = desktop::set_cursor_pos_physical(cx, cy);
        std::thread::sleep(Duration::from_millis(60));
        desktop::send_hotkey_global(&["shift".into(), "a".into()])
    })
    .await
    .unwrap()
    .expect("Blender Shift+A hotkey failed");
    sleep(Duration::from_millis(450)).await;
    save_diag("blender_4_shift_a.png", blender_hwnd);
    let post_add = tokio::task::spawn_blocking(move || {
        desktop::capture_point_patch_signature(cx, cy, patch_r)
    })
    .await
    .ok()
    .flatten()
    .expect("post-add patch failed");
    let hotkey_diff = desktop::patch_diff_ratio(&post_pan, &post_add);
    let _ = tokio::task::spawn_blocking(move || desktop::send_hotkey_global(&["escape".into()])).await;

    // 4. Snippet Blender viewport to clipboard CF_DIB
    let (cw, ch) = tokio::task::spawn_blocking(move || {
        desktop::capture_window_or_rect_to_clipboard(blender_hwnd, None, 1600)
    })
    .await
    .unwrap()
    .expect("Blender CF_DIB snippet failed");
    let has_img = desktop::has_clipboard_image();
    println!(
        "[live-blender-e2e] hwnd={blender_hwnd} pid={blender_pid} bounds=({wl},{wt},{wr},{wb}) pre_range=({pre_min},{pre_max}) orbit_ms={orbit_ms} orbit_diff={orbit_diff:.4} pan_diff={pan_diff:.4} shift_a_diff={hotkey_diff:.4} clip={cw}x{ch} has_img={has_img}"
    );

    // Cleanly close ONLY our spawned Blender instance
    let _ = unsafe { PostMessageW(blender_hwnd as _, WM_CLOSE, 0, 0) };
    sleep(Duration::from_millis(250)).await;
    let _ = spawned.kill();
    let _ = spawned.wait();

    assert!(
        orbit_diff > 0.003 || pan_diff > 0.003,
        "expected visible 3D viewport move from GUI middle-drag, got orbit={orbit_diff:.4}, pan={pan_diff:.4}"
    );
    assert!(has_img, "expected CF_DIB clipboard image from Blender snippet");
}
