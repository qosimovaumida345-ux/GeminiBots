//! Interactive Windows smoke test. Opt in only on an unlocked, idle desktop.
#![cfg(windows)]

use gemini_bots_runtime::computer_use::{ensure_dpi_aware, BotDesktopManager};
use serde_json::json;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{HWND, POINT};
use windows_sys::Win32::UI::WindowsAndMessaging::*;

struct TestSurface(HWND);

impl Drop for TestSurface {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.0) };
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "moves the physical pointer on an interactive desktop"]
async fn native_pointer_reaches_the_physical_pixel_and_clicks_once() {
    ensure_dpi_aware();
    let mut original = POINT { x: 0, y: 0 };
    assert_ne!(unsafe { GetCursorPos(&mut original) }, 0);
    let class: Vec<_> = "BUTTON\0".encode_utf16().collect();
    let label: Vec<_> = "Gemini Minis pointer test\0".encode_utf16().collect();
    let surface = TestSurface(unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            class.as_ptr(),
            label.as_ptr(),
            WS_VISIBLE | WS_POPUP,
            80,
            80,
            480,
            340,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        )
    });
    assert!(!surface.0.is_null());
    // Keep even the interpolation path inside this owned surface.
    unsafe { SetCursorPos(180, 165) };
    std::thread::sleep(std::time::Duration::from_millis(90));
    let manager = BotDesktopManager::new(std::env::temp_dir());
    // Match DeepDive one-shot input, without the legacy streaming hook.
    for (action, x, y) in [("move_cursor", 193, 177), ("click", 411, 293)] {
        assert_eq!(unsafe { WindowFromPoint(POINT { x, y }) }, surface.0);
        let state = manager
            .execute_action(&json!({
                "action": action, "screen_x": x, "screen_y": y, "desktop": true,
                "real_mouse": true, "skip_screenshot": true
            }))
            .await
            .unwrap_or_else(|err| {
                let mut pt = POINT { x: 0, y: 0 };
                unsafe { GetCursorPos(&mut pt) };
                panic!(
                    "{} LL={} actual=({},{})",
                    err,
                    gemini_bots_runtime::skydive_native::poll_ll_takeover_triggered(),
                    pt.x,
                    pt.y
                )
            });
        let mut actual = POINT { x: 0, y: 0 };
        assert_ne!(unsafe { GetCursorPos(&mut actual) }, 0);
        assert_eq!((actual.x, actual.y), (x, y));
        assert_eq!((state.screen_cursor_x, state.screen_cursor_y), (x, y));
        assert_eq!(unsafe { WindowFromPoint(actual) }, surface.0);
        assert!(!state.paused_by_user_takeover);
        println!("{action} physical=({x},{y}) scale={}", state.mon_scale);
    }
    let mut msg: MSG = unsafe { std::mem::zeroed() };
    let mut received = Vec::new();
    while unsafe { PeekMessageW(&mut msg, surface.0, WM_LBUTTONDOWN, WM_LBUTTONUP, PM_REMOVE) } != 0
    {
        received.push((msg.message, msg.pt.x, msg.pt.y));
    }
    assert_eq!(
        received,
        [(WM_LBUTTONDOWN, 411, 293), (WM_LBUTTONUP, 411, 293)]
    );
    assert!(manager.overlay_state().click_at_ms > 0);
    manager.set_abort_requested(true);
    assert!(manager.execute_action(&json!({"action":"click","desktop":true,"real_mouse":true,"screen_x":411,"screen_y":293,"skip_screenshot":true})).await.is_err());
    assert_eq!(
        unsafe { PeekMessageW(&mut msg, surface.0, WM_LBUTTONDOWN, WM_LBUTTONUP, PM_REMOVE) },
        0
    );
    println!("stop blocked second click");
    if !gemini_bots_runtime::skydive_native::poll_ll_takeover_triggered() {
        unsafe { SetCursorPos(original.x, original.y) };
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "checks focus-loss/occlusion cancellation on an interactive desktop"]
async fn focus_loss_cancels_native_click_with_zero_mouse_events() {
    ensure_dpi_aware();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let clicks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let stop_bg = stop.clone();
    let clicks_bg = clicks.clone();
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<(isize, isize)>(1);
    let ui_thread = std::thread::spawn(move || unsafe {
        let class: Vec<_> = "BUTTON\0".encode_utf16().collect();
        let label_target: Vec<_> = "DeepDive target\0".encode_utf16().collect();
        let label_cover: Vec<_> = "DeepDive cover\0".encode_utf16().collect();
        let target = TestSurface(CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            class.as_ptr(),
            label_target.as_ptr(),
            WS_VISIBLE | WS_POPUP,
            120,
            120,
            320,
            240,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        ));
        assert!(!target.0.is_null());
        let cover = TestSurface(CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            class.as_ptr(),
            label_cover.as_ptr(),
            WS_VISIBLE | WS_POPUP,
            120,
            120,
            320,
            240,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
        ));
        assert!(!cover.0.is_null());
        SetWindowPos(cover.0, HWND_TOPMOST, 120, 120, 320, 240, SWP_SHOWWINDOW);
        SetForegroundWindow(cover.0);
        ready_tx.send((target.0 as isize, cover.0 as isize)).unwrap();
        let mut msg: MSG = std::mem::zeroed();
        while !stop_bg.load(std::sync::atomic::Ordering::Acquire) {
            while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                if matches!(msg.message, WM_LBUTTONDOWN | WM_LBUTTONUP) {
                    clicks_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    });
    let (target_hwnd, cover_hwnd) = ready_rx.recv().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(80));
    let unrelated_popup = gemini_bots_runtime::skydive_native::is_owned_popup_of_hwnd(
        cover_hwnd, target_hwnd,
    );
    let manager = BotDesktopManager::new(std::env::temp_dir());
    let res = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        manager.execute_action(&json!({
            "action": "click",
            "hwnd": target_hwnd,
            "screen_x": 280,
            "screen_y": 240,
            "desktop": true,
            "real_mouse": true,
            "skip_screenshot": true
        })),
    )
    .await
    .expect("focus-loss check must return promptly without deadlocking");
    stop.store(true, std::sync::atomic::Ordering::Release);
    ui_thread.join().unwrap();
    assert!(!unrelated_popup, "same PID does not imply a Win32 owner relationship");
    let err = res
        .expect_err("occluded/unfocused target click must be cancelled")
        .to_string()
        .to_lowercase();
    assert!(
        err.contains("focus") || err.contains("occlusion") || err.contains("target changed"),
        "unexpected cancel error: {err}"
    );
    assert_eq!(clicks.load(std::sync::atomic::Ordering::SeqCst), 0);
    println!("focus_loss_cancelled_ok err={err}");
}

#[tokio::test]
#[ignore = "uses a disposable browser profile and a loopback-only page"]
async fn isolated_browser_navigates_types_clicks_and_reads_back() {
    use gemini_bots_runtime::{browser_cdp as cdp, db::Database};
    use std::io::{Read, Write};
    use std::time::Instant;
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open_with_migrations(&temp.path().join("ui-test.db")).unwrap();
    assert!(cdp::resolve_browser_profiles_dir(&db).starts_with(temp.path()));
    let profile = cdp::create_browser_profile(&db, "DeepDive", "deepdive".into()).unwrap();
    let edge = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe";
    assert!(std::path::Path::new(edge).is_file());
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE browser_profiles SET executable_path=?1,browser_family='edge' WHERE id=?2",
            rusqlite::params![edge, profile.id],
        )
        .unwrap();
    let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", server.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in server.incoming().flatten() {
            let mut stream = stream;
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(1)));
            let mut buf = [0; 2048];
            if stream.read(&mut buf).is_ok() {
                let body = r#"<!doctype html><meta charset="utf-8"><title>DeepDive local test</title>
                    <input aria-label="Test field" id="draft">
                    <button onclick="document.querySelector('output').innerText=draft.value">Check</button>
                    <output></output><div id="results"></div><p id="total"></p>
                    <script>
                    const items = [['Ko‘k', 12], ['Oq', 7], ['Qora', 5]];
                    const draft = document.getElementById('draft');
                    const list = document.getElementById('results');
                    const total = document.getElementById('total');
                    const counts = JSON.parse(sessionStorage.getItem('counts') || '[0,0,0]');
                    function refresh() {
                      list.replaceChildren();
                      items.forEach(([label, cost], i) => {
                        if (!label.includes(draft.value)) return;
                        for (const delta of [1, -1]) {
                          const button = document.createElement('button');
                          button.textContent = (delta > 0 ? 'Add ' : 'Remove ') + label;
                          button.disabled = delta < 0 && counts[i] === 0;
                          button.onclick = () => {
                            counts[i] += delta;
                            sessionStorage.setItem('counts', JSON.stringify(counts));
                            refresh();
                          };
                          list.append(button);
                        }
                      });
                      total.textContent = String(items.reduce((sum, item, i) => sum + item[1] * counts[i], 0));
                    }
                    draft.oninput = refresh;
                    refresh();
                    </script>"#;
                let _ = write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",body.len(),body);
            }
        }
    });
    let mgr = cdp::BrowserCdpManager::new();
    mgr.allow_profile_for_session(&profile.id);
    cdp::open_browser_session(
        &db,
        &mgr,
        Some(&profile.id),
        Some("about:blank"),
        false,
        true,
    )
    .await
    .unwrap();
    let nav = Instant::now();
    cdp::cdp_navigate(&mgr, &url, true).await.unwrap();
    let snap = cdp::cdp_snapshot_refs(&mgr, false).await.unwrap();
    assert_eq!(snap["url"], url);
    println!("navigation_verified_ms={}", nav.elapsed().as_millis());
    let label = |tag: &str| {
        snap["refs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|el| el["tag"] == tag)
            .unwrap()["ref_id"]
            .as_str()
            .unwrap()
    };
    for i in 0..5 {
        let msg = format!("DeepDive {i}");
        let started = Instant::now();
        cdp::cdp_type_ref(&mgr, label("input"), &msg, true)
            .await
            .unwrap();
        assert_eq!(
            cdp::cdp_eval_js(&mgr, "document.querySelector('input').value")
                .await
                .unwrap(),
            msg
        );
        let typed = started.elapsed().as_millis();
        let click = Instant::now();
        cdp::cdp_click_ref(&mgr, label("button")).await.unwrap();
        assert_eq!(
            cdp::cdp_eval_js(&mgr, "document.querySelector('output').innerText")
                .await
                .unwrap(),
            msg
        );
        println!(
            "type_verified_ms={typed} click_verified_ms={}",
            click.elapsed().as_millis()
        );
    }
    // The page replaces every result on input and on each click. Resolve
    // fresh semantic references and read the resulting value after each edit.
    for (query, button, expected) in [
        ("Ko‘k", "Add Ko‘k", "12"),
        ("Qor", "Add Qora", "17"),
        ("Oq", "Add Oq", "24"),
        ("Ko‘k", "Remove Ko‘k", "12"),
    ] {
        let refs = cdp::cdp_snapshot_refs(&mgr, false).await.unwrap();
        let field = refs["refs"].as_array().unwrap().iter()
            .find(|r| r["tag"] == "input").unwrap()["ref_id"].as_str().unwrap();
        cdp::cdp_type_ref(&mgr, field, query, true).await.unwrap();
        let results = cdp::cdp_snapshot_refs(&mgr, false).await.unwrap();
        let control = results["refs"].as_array().unwrap().iter()
            .find(|r| r["tag"] == "button" && r["name"] == button)
            .expect("filtered result missing")["ref_id"].as_str().unwrap();
        cdp::cdp_click_ref(&mgr, control).await.unwrap();
        assert_eq!(cdp::cdp_eval_js(&mgr, "document.querySelector('#total').innerText")
            .await.unwrap(), expected);
    }
    cdp::cdp_navigate(&mgr, &url, true).await.unwrap();
    assert_eq!(cdp::cdp_eval_js(&mgr, "sessionStorage.getItem('counts')").await.unwrap(), "[0,1,1]");
    assert_eq!(cdp::cdp_eval_js(&mgr, "document.querySelector('#total').innerText")
        .await.unwrap(), "12");
    mgr.close_session().await.unwrap();
}
