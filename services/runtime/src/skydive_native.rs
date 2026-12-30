//! Native Windows 11 Skydive / Freefall / cua-driver Accelerator:
//! - Dedicated OS-thread DXGI Desktop Duplication (+ GDI DIB fallback) & Windows Imaging Component (WIC) JPEG encoding
//! - Persistent STA COM `IUIAutomation` worker using single-RPC `IUIAutomationCacheRequest` + background pattern invocation
//! - Low-level `WH_KEYBOARD_LL` Escape-key listener filtering synthetic agent events via `EVENT_TAG` (never trips false takeover on mouse movement/clicks)

use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;

/// Tag stamped onto `SendInput` `dwExtraInfo` so low-level hooks ignore synthetic agent actions.
pub const SKYDIVE_INPUT_EVENT_TAG: usize = 0x474D_534B; // "GMSK"

/// Manhattan pixel deadzone for `WM_MOUSEMOVE` takeover detection (clicks/keys trigger immediately).
pub const MOUSE_TAKEOVER_DEADZONE_PX: i32 = 2;

/// Common DXGI / COM HRESULTs requiring graceful fallback to GDI DIB capture.
pub const DXGI_ERROR_ACCESS_LOST: i32 = 0x887A_0026_u32 as i32;
pub const DXGI_ERROR_DEVICE_REMOVED: i32 = 0x887A_0005_u32 as i32;
pub const DXGI_ERROR_WAIT_TIMEOUT: i32 = 0x887A_0027_u32 as i32;
pub const E_ACCESSDENIED_HR: i32 = 0x8007_0005_u32 as i32;

pub fn is_dxgi_access_error(hresult: i32) -> bool {
    matches!(
        hresult,
        DXGI_ERROR_ACCESS_LOST | DXGI_ERROR_DEVICE_REMOVED | E_ACCESSDENIED_HR
    )
}

/// Normalizes line endings (`\r\n` / `\r` -> `\n`) and strips trailing null/newline chars for UIA readback comparison.
pub fn normalize_uia_text(raw: &str) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end_matches(|c| c == '\0' || c == '\n')
        .to_string()
}

/// Normalizes and caps readback text to at most `max_chars` Unicode characters.
pub fn sanitize_readback_text(raw: String, max_chars: usize) -> String {
    raw.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end_matches('\0')
        .chars()
        .take(max_chars)
        .collect()
}

/// Normalizes readback text and keeps a head + tail window when exceeding `max_chars`
/// so newly typed text at the end of long documents is preserved.
pub fn sanitize_readback_window(raw: String, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let normalized = raw
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim_end_matches('\0')
        .to_string();
    let chars: Vec<char> = normalized.chars().collect();
    if chars.len() <= max_chars {
        return normalized;
    }
    let head_len = max_chars / 4;
    let tail_len = max_chars - head_len;
    let mut out = String::with_capacity(normalized.len().min(max_chars.saturating_mul(4)));
    out.extend(&chars[..head_len]);
    out.extend(&chars[chars.len() - tail_len..]);
    out
}

/// Evaluates `GetAsyncKeyState` high bit (`0x8000`) for primary/secondary mouse buttons.
pub fn is_mouse_button_state_down(lbutton_state: i16, rbutton_state: i16) -> bool {
    (lbutton_state as u16 & 0x8000) != 0 || (rbutton_state as u16 & 0x8000) != 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PointerButton {
    Left,
    Right,
    Middle,
}

fn has_other_pressed_button(
    left: i16,
    right: i16,
    middle: i16,
    injected: Option<PointerButton>,
) -> bool {
    [
        (PointerButton::Left, left),
        (PointerButton::Right, right),
        (PointerButton::Middle, middle),
    ]
    .into_iter()
    .any(|(button, state)| injected != Some(button) && is_mouse_button_state_down(state, 0))
}

#[cfg(test)]
#[test]
fn pressed_button_check_ignores_only_the_current_injected_button() {
    use PointerButton::{Left, Middle, Right};
    let down = i16::MIN;
    assert!(!has_other_pressed_button(down, 0, 0, Some(Left)));
    assert!(!has_other_pressed_button(0, down, 0, Some(Right)));
    assert!(!has_other_pressed_button(0, 0, down, Some(Middle)));
    assert!(has_other_pressed_button(down, 0, 0, None));
    assert!(has_other_pressed_button(0, 0, down, None));
    assert!(has_other_pressed_button(down, down, 0, Some(Left)));
    assert!(has_other_pressed_button(down, 0, down, Some(Middle)));
    assert!(!has_other_pressed_button(1, 1, 1, None));
}

/// Evaluates an L1 (Manhattan) deadzone around an anchor coordinate.
/// Returns `(triggered, next_anchor)`. First observation sets the anchor without triggering.
pub fn check_mouse_deadzone(
    anchor: Option<(i32, i32)>,
    next: (i32, i32),
    deadzone_px: i32,
) -> (bool, (i32, i32)) {
    let Some((ax, ay)) = anchor else {
        return (false, next);
    };
    let manhattan = (next.0 - ax).saturating_abs().saturating_add((next.1 - ay).saturating_abs());
    let threshold = deadzone_px.max(1);
    if manhattan >= threshold {
        (true, next)
    } else {
        (false, (ax, ay))
    }
}

/// Verifies a hit-tested UIA element belongs to the intended target window/PID.
pub fn element_belongs_to_target_window(
    target_pid: u32,
    el_pid: u32,
    hwnd_matches: bool,
) -> bool {
    if target_pid != 0 && el_pid != 0 && el_pid != target_pid {
        return false;
    }
    hwnd_matches
}

/// Single-release RAII token guaranteeing each hook-watch increment decrements at most once.
#[derive(Debug)]
pub struct TakeoverHookGuard {
    released: AtomicBool,
}

impl TakeoverHookGuard {
    fn new() -> Self {
        Self {
            released: AtomicBool::new(false),
        }
    }

    pub fn release(&self) {
        if self
            .released
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            set_takeover_watch_enabled(false);
        }
    }

    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::Acquire)
    }
}

impl Drop for TakeoverHookGuard {
    fn drop(&mut self) {
        self.release();
    }
}

/// Testable saturating ref-counter used to verify single-decrement hook lifecycle semantics.
#[derive(Debug, Default)]
pub struct HookRefCounter {
    count: AtomicU64,
}

impl HookRefCounter {
    pub fn increment(&self) -> u64 {
        self.count.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn decrement_saturating(&self) -> (u64, bool) {
        let mut became_zero = false;
        let res = self.count.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |cur| {
            if cur == 0 {
                None
            } else {
                if cur == 1 {
                    became_zero = true;
                }
                Some(cur - 1)
            }
        });
        let after = match res {
            Ok(prev) => prev.saturating_sub(1),
            Err(cur) => cur,
        };
        (after, became_zero)
    }

    pub fn get(&self) -> u64 {
        self.count.load(Ordering::SeqCst)
    }
}

#[cfg(not(windows))]
pub fn hooks_ready() -> bool { false }

pub fn acquire_takeover_hook_guard() -> TakeoverHookGuard {
    set_takeover_watch_enabled(true);
    TakeoverHookGuard::new()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiaElementRef {
    pub ref_id: String,
    pub control_type: String,
    pub name: String,
    pub automation_id: String,
    pub value: String,
    pub is_password: bool,
    pub enabled: bool,
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub center_x: i32,
    pub center_y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UiaSnapshotResult {
    pub markdown: String,
    pub elements: Vec<UiaElementRef>,
    pub elapsed_ms: u64,
    pub single_rpc: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NativeCaptureMetrics {
    pub capture_ms: u64,
    pub encode_ms: u64,
    pub backend: String,
}

pub fn now_epoch_ms_u64() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::sync::mpsc;
    use windows::core::{Interface, BSTR};
    use windows::Win32::Foundation::{HGLOBAL, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
        D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
        D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::{
        IDXGIDevice, IDXGIOutput1, IDXGIOutputDuplication, DXGI_OUTDUPL_FRAME_INFO,
    };
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
        GUID_WICPixelFormat32bppRGBA, IWICBitmap, IWICBitmapScaler, IWICBitmapSource,
        IWICImagingFactory, WICBitmapDitherTypeNone, WICBitmapEncoderNoCache,
        WICBitmapInterpolationModeFant, WICBitmapPaletteTypeCustom,
    };
    use windows::Win32::System::Com::StructuredStorage::{
        CreateStreamOnHGlobal, GetHGlobalFromStream, PROPBAG2,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, IStream, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, ExpandCollapseState_Expanded, IUIAutomation, IUIAutomationCacheRequest,
        IUIAutomationElement, IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern,
        IUIAutomationTextPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
        TreeScope_Subtree, UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId,
        UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId, UIA_InvokePatternId,
        UIA_IsEnabledPropertyId, UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_TextPatternId,
        UIA_TogglePatternId, UIA_ValuePatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, PostThreadMessageW, SetWindowsHookExW,
        TranslateMessage, UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL,
        WM_KEYDOWN, WM_QUIT,
    };

    const MAX_UIA_READBACK_CHARS: usize = 4096;
    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: *mut std::ffi::c_void,
            dw_attribute: u32,
            pv_attribute: *mut std::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    enum UiaJob {
        Snapshot {
            hwnd: isize,
            max_nodes: usize,
            budget_ms: u64,
            cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
            tx: mpsc::Sender<Result<UiaSnapshotResult>>,
        },
        InvokeRef {
            hwnd: isize,
            rect: (i32, i32, i32, i32),
            action: String,
            text: Option<String>,
            tx: mpsc::Sender<Result<String>>,
        },
        ReadText {
            hwnd: isize,
            rect: (i32, i32, i32, i32),
            tx: mpsc::Sender<Result<String>>,
        },
    }

    static UIA_WORKER_TX: OnceLock<mpsc::Sender<UiaJob>> = OnceLock::new();

    fn uia_worker_sender() -> &'static mpsc::Sender<UiaJob> {
        UIA_WORKER_TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<UiaJob>();
            std::thread::Builder::new()
                .name("skydive-sta-uia".into())
                .spawn(move || unsafe {
                    let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                    let automation: Option<IUIAutomation> =
                        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok();
                    let cache_req: Option<IUIAutomationCacheRequest> = automation
                        .as_ref()
                        .and_then(|a| build_single_rpc_cache_request(a).ok());

                    while let Ok(job) = rx.recv() {
                        match job {
                            UiaJob::Snapshot {
                                hwnd,
                                max_nodes,
                                budget_ms,
                                cancel,
                                tx: reply,
                            } => {
                                if cancel.load(std::sync::atomic::Ordering::Acquire) {
                                    let _ = reply.send(Err(anyhow!("UIA snapshot cancelled before start")));
                                    continue;
                                }
                                let res = run_cached_snapshot(
                                    automation.as_ref(),
                                    cache_req.as_ref(),
                                    hwnd,
                                    max_nodes,
                                    budget_ms,
                                    &cancel,
                                );
                                let _ = reply.send(res);
                            }
                            UiaJob::InvokeRef {
                                hwnd,
                                rect,
                                action,
                                text,
                                tx: reply,
                            } => {
                                let res = run_uia_pattern_at_rect(
                                    automation.as_ref(),
                                    hwnd,
                                    rect,
                                    &action,
                                    text.as_deref(),
                                );
                                let _ = reply.send(res);
                            }
                            UiaJob::ReadText {
                                hwnd,
                                rect,
                                tx: reply,
                            } => {
                                let res = run_uia_read_text_at_rect(
                                    automation.as_ref(),
                                    hwnd,
                                    rect,
                                );
                                let _ = reply.send(res);
                            }
                        }
                    }
                })
                .expect("spawn skydive-sta-uia");
            tx
        })
    }

    unsafe fn build_single_rpc_cache_request(
        auto: &IUIAutomation,
    ) -> Result<IUIAutomationCacheRequest> {
        let req = auto.CreateCacheRequest()?;
        req.SetTreeScope(TreeScope_Subtree)?;
        for prop_id in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_AutomationIdPropertyId,
        ] {
            let _ = req.AddProperty(prop_id);
        }
        Ok(req)
    }

    fn control_type_label(id: i32) -> &'static str {
        match id {
            50000 => "Button",
            50001 => "Calendar",
            50002 => "CheckBox",
            50003 => "ComboBox",
            50004 => "Edit",
            50005 => "Hyperlink",
            50006 => "Image",
            50007 => "ListItem",
            50008 => "List",
            50009 => "Menu",
            50010 => "MenuBar",
            50011 => "MenuItem",
            50014 => "RadioButton",
            50018 => "Tab",
            50019 => "TabItem",
            50020 => "Text",
            50021 => "ToolBar",
            50024 => "TreeItem",
            50030 => "Document",
            50032 => "Window",
            50033 => "Pane",
            _ => "Control",
        }
    }

    unsafe fn read_element_value_or_text(
        el: &IUIAutomationElement,
        max_chars: usize,
    ) -> Option<String> {
        if let Ok(vp) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
            if let Ok(b) = vp.CurrentValue() {
                let s = sanitize_readback_window(b.to_string(), max_chars);
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        if let Ok(tp) = el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
            if let Ok(range) = tp.DocumentRange() {
                let limit = max_chars.max(65536).min(i32::MAX as usize) as i32;
                if let Ok(b) = range.GetText(limit) {
                    return Some(sanitize_readback_window(b.to_string(), max_chars));
                }
            }
        }
        None
    }

    unsafe fn uia_el_belongs_to_hwnd(el: &IUIAutomationElement, raw_hwnd: isize, target_pid: u32) -> bool {
        use windows_sys::Win32::Foundation::HWND as SysHwnd;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, IsChild, GA_ROOT};
        if raw_hwnd == 0 {
            return true;
        }
        let el_pid = el.CurrentProcessId().unwrap_or(0).max(0) as u32;
        let el_hwnd_raw = el
            .CurrentNativeWindowHandle()
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        let sys_target = raw_hwnd as SysHwnd;
        let hwnd_matches = if el_hwnd_raw == 0 {
            true
        } else {
            let sys_el = el_hwnd_raw as SysHwnd;
            el_hwnd_raw == raw_hwnd
                || IsChild(sys_target, sys_el) != 0
                || GetAncestor(sys_el, GA_ROOT) == sys_target
        };
        element_belongs_to_target_window(target_pid, el_pid, hwnd_matches)
    }

    unsafe fn run_cached_snapshot(
        auto_opt: Option<&IUIAutomation>,
        req_opt: Option<&IUIAutomationCacheRequest>,
        raw_hwnd: isize,
        max_nodes: usize,
        budget_ms: u64,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<UiaSnapshotResult> {
        let started = std::time::Instant::now();
        let deadline_ms = u128::from(budget_ms.clamp(80, 600));
        let budget_exhausted = || {
            cancel.load(std::sync::atomic::Ordering::Acquire)
                || started.elapsed().as_millis() >= deadline_ms
        };
        let auto = auto_opt.ok_or_else(|| anyhow!("UIA not initialized"))?;
        let hwnd = HWND(raw_hwnd as *mut std::ffi::c_void);

        let root_el = if let Some(req) = req_opt {
            auto.ElementFromHandleBuildCache(hwnd, req)?
        } else {
            auto.ElementFromHandle(hwnd)?
        };

        let mut elements = Vec::new();
        let mut lines = Vec::new();
        let mut stack: Vec<IUIAutomationElement> = vec![root_el];
        let mut visited = 0usize;

        while let Some(el) = stack.pop() {
            visited += 1;
            if visited > 240 || elements.len() >= max_nodes || budget_exhausted() {
                break;
            }
            let name = el
                .CachedName()
                .or_else(|_| el.CurrentName())
                .map(|b| b.to_string())
                .unwrap_or_default()
                .trim()
                .to_string();
            let ctype = el
                .CachedControlType()
                .or_else(|_| el.CurrentControlType())
                .map(|c| c.0 as i32)
                .unwrap_or(50033);
            let is_pw = el
                .CachedIsPassword()
                .or_else(|_| el.CurrentIsPassword())
                .map(|b| b.as_bool())
                .unwrap_or(false);
            let enabled = el
                .CachedIsEnabled()
                .or_else(|_| el.CurrentIsEnabled())
                .map(|b| b.as_bool())
                .unwrap_or(true);
            let auto_id = el
                .CachedAutomationId()
                .or_else(|_| el.CurrentAutomationId())
                .map(|b| b.to_string())
                .unwrap_or_default()
                .trim()
                .to_string();

            let rect_opt = el
                .CachedBoundingRectangle()
                .or_else(|_| el.CurrentBoundingRectangle())
                .ok()
                .map(|rc| (rc.left, rc.top, rc.right, rc.bottom));

            let val_str = if is_pw {
                "[REDACTED_PASSWORD]".to_string()
            } else if !budget_exhausted() && (ctype == 50004 || ctype == 50003 || ctype == 50030) {
                read_element_value_or_text(&el, MAX_UIA_READBACK_CHARS).unwrap_or_default()
            } else {
                String::new()
            };

            let interactive = matches!(
                ctype,
                50000 | 50002 | 50003 | 50004 | 50005 | 50007 | 50011 | 50014 | 50019 | 50024
            );
            if let Some((l, t, r, b)) = rect_opt {
                let w = r - l;
                let h = b - t;
                if w >= 6 && h >= 6 && (interactive || ctype==50030 || !name.is_empty() || !val_str.is_empty()) {
                    let idx = elements.len() + 1;
                    let ref_id = format!("@e{idx}");
                    let cx = l + w / 2;
                    let cy = t + h / 2;
                    let role = control_type_label(ctype);
                    let mut desc = format!("- [{ref_id}] {role}");
                    if !name.is_empty() {
                        desc.push_str(&format!(" \"{}\"", name.chars().take(64).collect::<String>()));
                    }
                    if !val_str.is_empty() {
                        desc.push_str(&format!(" value=\"{}\"", val_str.chars().take(48).collect::<String>()));
                    }
                    desc.push_str(&format!(" ({cx},{cy})"));
                    if !enabled {
                        desc.push_str(" [disabled]");
                    }
                    lines.push(desc);
                    elements.push(UiaElementRef {
                        ref_id,
                        control_type: role.to_string(),
                        name,
                        automation_id: auto_id,
                        value: val_str,
                        is_password: is_pw,
                        enabled,
                        left: l,
                        top: t,
                        right: r,
                        bottom: b,
                        center_x: cx,
                        center_y: cy,
                    });
                }
            }

            if !is_pw && !budget_exhausted() && stack.len() < 160 {
                if let Ok(children) = el.GetCachedChildren() {
                    if let Ok(len) = children.Length() {
                        for i in (0..len.min(32)).rev() {
                            if let Ok(child) = children.GetElement(i) {
                                stack.push(child);
                            }
                        }
                    }
                }
            }
        }

        Ok(UiaSnapshotResult {
            markdown: lines.join("\n"),
            elements,
            elapsed_ms: started.elapsed().as_millis() as u64,
            single_rpc: req_opt.is_some(),
        })
    }

    /// Invoke only an exact element previously identified by a native reference.
    /// Ok(false) is reserved for a pre-dispatch mismatch or capability miss so the
    /// caller can run the guarded physical click fallback. A provider error after
    /// dispatch is ambiguous and must never cause a second physical click.
    pub fn click_exact_ref(
        hwnd: isize, bounds: [i32;4], expected: &str, check: impl Fn() -> Result<()>,
    ) -> Result<bool> {
        use windows::Win32::System::Com::CoUninitialize;
        use windows::Win32::UI::Accessibility::{
            IUIAutomationSelectionItemPattern, UIA_SelectionItemPatternId,
        };
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) { unsafe { CoUninitialize(); } }
        }
        unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() { return Ok(false); }
            let _apartment = Apartment;
            let auto: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
            let [l,t,r,b] = bounds;
            let (x,y)=(l+(r-l)/2,t+(b-t)/2);
            if !is_foreground_hwnd(hwnd) || !verify_point_belongs_to_hwnd(hwnd, x, y) {
                check()?;
                return Ok(false);
            }
            let Ok(start_el) = auto.ElementFromPoint(windows::Win32::Foundation::POINT{x,y}) else {
                check()?;
                return Ok(false);
            };
            let walker = auto.ControlViewWalker().ok();
            let mut cur = start_el;
            let expected_trim = expected.trim();
            let expected_trunc: String = expected_trim.chars().take(64).collect();
            let mut matched: Option<IUIAutomationElement> = None;
            let mut fallback_matched: Option<IUIAutomationElement> = None;
            let mut fallback_interactive: Option<IUIAutomationElement> = None;

            for depth in 0..=4 {
                let rect = cur.CurrentBoundingRectangle().ok().map(|rc| [rc.left, rc.top, rc.right, rc.bottom]);
                let name = cur.CurrentName().ok().map(|b| b.to_string().trim().to_string()).unwrap_or_default();
                let ctype = cur.CurrentControlType().map(|c| c.0 as i32).unwrap_or(0);
                let is_pw = cur.CurrentIsPassword().map(|v| v.as_bool()).unwrap_or(true);
                let is_en = cur.CurrentIsEnabled().map(|v| v.as_bool()).unwrap_or(false);
                let is_off = cur.CurrentIsOffscreen().map(|v| v.as_bool()).unwrap_or(true);
                let is_container = matches!(ctype, 50000 | 50002 | 50003 | 50005 | 50007 | 50011 | 50014 | 50019 | 50024);
                let rect_ok = rect.is_some_and(|rc| bounds_within_tol(rc, bounds, 4));
                let name_trunc: String = name.chars().take(64).collect();
                let name_ok = name == expected_trim || (!expected_trunc.is_empty() && name_trunc == expected_trunc);
                let has_pattern = cur.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok()
                    || cur.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId).is_ok()
                    || cur.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId).is_ok()
                    || cur.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId).is_ok();
                if rect_ok && !is_pw && is_en && !is_off {
                    if name_ok && has_pattern {
                        matched = Some(cur.clone());
                        break;
                    }
                    if name_ok && fallback_matched.is_none() {
                        fallback_matched = Some(cur.clone());
                    }
                    if is_container && fallback_interactive.is_none() && (expected_trim.is_empty() || has_pattern) {
                        if has_pattern && expected_trim.is_empty() {
                            matched = Some(cur.clone());
                            break;
                        }
                        fallback_interactive = Some(cur.clone());
                    }
                }
                if depth == 4 {
                    break;
                }
                let Some(ref w) = walker else {
                    break;
                };
                let Ok(parent) = w.GetParentElement(&cur) else {
                    break;
                };
                cur = parent;
            }

            let Some(el) = matched.or(fallback_matched).or(fallback_interactive) else {
                check()?;
                return Ok(false);
            };
            let validate = || -> Result<bool> {
                let rect = el.CurrentBoundingRectangle().ok().map(|rc| [rc.left, rc.top, rc.right, rc.bottom]);
                let name = el.CurrentName().ok().map(|b| b.to_string().trim().to_string()).unwrap_or_default();
                let name_trunc: String = name.chars().take(64).collect();
                let name_ok = name == expected_trim || (!expected_trunc.is_empty() && name_trunc == expected_trunc);
                let ok = rect.is_some_and(|rc| bounds_within_tol(rc, bounds, 4))
                    && name_ok
                    && !el.CurrentIsPassword().map(|v| v.as_bool()).unwrap_or(true)
                    && el.CurrentIsEnabled().map(|v| v.as_bool()).unwrap_or(false)
                    && !el.CurrentIsOffscreen().map(|v| v.as_bool()).unwrap_or(true)
                    && is_foreground_hwnd(hwnd)
                    && verify_point_belongs_to_hwnd(hwnd, x, y);
                check()?;
                Ok(ok)
            };
            if let Ok(p) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                if !validate()? { return Ok(false); }
                p.Invoke()?;
            } else if let Ok(p) = el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                if !validate()? { return Ok(false); }
                if p.CurrentExpandCollapseState().ok() == Some(ExpandCollapseState_Expanded) {
                    p.Collapse()?;
                } else {
                    p.Expand()?;
                }
            } else if let Ok(p) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                if !validate()? { return Ok(false); }
                p.Toggle()?;
            } else if let Ok(p) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                if !validate()? { return Ok(false); }
                p.Select()?;
            } else {
                let _ = validate()?;
                return Ok(false);
            }
            Ok(true)
        }
    }

    unsafe fn run_uia_pattern_at_rect(
        auto_opt: Option<&IUIAutomation>,
        raw_hwnd: isize,
        rect: (i32, i32, i32, i32),
        action: &str,
        text: Option<&str>,
    ) -> Result<String> {
        use windows_sys::Win32::Foundation::HWND as SysHwnd;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow};

        let mut target_pid: u32 = 0;
        if raw_hwnd != 0 {
            let sys_hwnd = raw_hwnd as SysHwnd;
            if IsWindow(sys_hwnd) == 0 {
                return Err(anyhow!(
                    "Refused UIA background invoke: target window handle is no longer valid"
                ));
            }
            let _ = GetWindowThreadProcessId(sys_hwnd, &mut target_pid);
        }

        let auto = auto_opt.ok_or_else(|| anyhow!("UIA not initialized"))?;
        let cx = rect.0 + (rect.2 - rect.0) / 2;
        let cy = rect.1 + (rect.3 - rect.1) / 2;
        let pt = windows::Win32::Foundation::POINT { x: cx, y: cy };
        let start_el = auto.ElementFromPoint(pt)?;

        if raw_hwnd != 0 && !uia_el_belongs_to_hwnd(&start_el, raw_hwnd, target_pid) {
            let el_pid = start_el.CurrentProcessId().unwrap_or(0).max(0) as u32;
            return Err(anyhow!(
                "Refused UIA background invoke: point ({cx},{cy}) is occluded by another window/popup (target_pid={target_pid}, el_pid={el_pid})"
            ));
        }

        let walker = auto.ControlViewWalker().ok();
        let mut cur = start_el;
        let is_write = action == "type_text" || action == "set_text";
        for depth in 0..=4 {
            let is_pw = cur.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
            if is_pw {
                return Err(anyhow!("Refused UIA background action on protected password field"));
            }
            if is_write {
                if let Ok(vp) = cur.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                    let txt = text.unwrap_or("");
                    let b = BSTR::from(txt);
                    vp.SetValue(&b)?;
                    let verified = vp
                        .CurrentValue()
                        .is_ok_and(|v| normalize_uia_text(&v.to_string()) == normalize_uia_text(txt));
                    return Ok(if verified {
                        "uia_value_verified"
                    } else {
                        "uia_value_unconfirmed"
                    }
                    .into());
                }
            } else {
                if let Ok(inv) = cur.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
                    inv.Invoke()?;
                    return Ok("uia_invoke_pattern".into());
                }
                if let Ok(tog) = cur.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                    tog.Toggle()?;
                    return Ok("uia_toggle_pattern".into());
                }
            }
            if depth == 4 {
                break;
            }
            // Walk up to 4 parents when hit element is Text/Image or lacks an interactive pattern.
            let ctype = cur.CurrentControlType().map(|c| c.0 as i32).unwrap_or(0);
            let should_walk = !is_write || matches!(ctype, 50020 | 50006);
            if !should_walk {
                break;
            }
            let Some(ref w) = walker else {
                break;
            };
            let Ok(parent) = w.GetParentElement(&cur) else {
                break;
            };
            if raw_hwnd != 0 && !uia_el_belongs_to_hwnd(&parent, raw_hwnd, target_pid) {
                break;
            }
            cur = parent;
        }

        if is_write {
            Err(anyhow!("No UIA ValuePattern on target element"))
        } else {
            Err(anyhow!("No UIA Invoke/Toggle pattern on target"))
        }
    }

    unsafe fn run_uia_read_text_at_rect(
        auto_opt: Option<&IUIAutomation>,
        raw_hwnd: isize,
        rect: (i32, i32, i32, i32),
    ) -> Result<String> {
        use windows_sys::Win32::Foundation::HWND as SysHwnd;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow};

        let mut target_pid: u32 = 0;
        if raw_hwnd != 0 {
            let sys_hwnd = raw_hwnd as SysHwnd;
            if IsWindow(sys_hwnd) == 0 {
                return Err(anyhow!("UIA readback failed: target window handle is invalid"));
            }
            let _ = GetWindowThreadProcessId(sys_hwnd, &mut target_pid);
        }

        let auto = auto_opt.ok_or_else(|| anyhow!("UIA not initialized"))?;
        let cx = rect.0 + (rect.2 - rect.0) / 2;
        let cy = rect.1 + (rect.3 - rect.1) / 2;
        let pt = windows::Win32::Foundation::POINT { x: cx, y: cy };
        let walker = auto.ControlViewWalker().ok();

        let try_chain = |start: IUIAutomationElement| -> Result<Option<String>> {
            let mut cur = start;
            for depth in 0..=4 {
                if raw_hwnd != 0 && !uia_el_belongs_to_hwnd(&cur, raw_hwnd, target_pid) {
                    return Ok(None);
                }
                if cur.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false) {
                    return Err(anyhow!("Refused UIA readback on protected password field"));
                }
                if let Some(txt) = read_element_value_or_text(&cur, MAX_UIA_READBACK_CHARS) {
                    return Ok(Some(txt));
                }
                if depth == 4 {
                    break;
                }
                let Some(ref w) = walker else {
                    break;
                };
                let Ok(parent) = w.GetParentElement(&cur) else {
                    break;
                };
                cur = parent;
            }
            Ok(None)
        };

        if let Ok(el) = auto.ElementFromPoint(pt) {
            if let Some(txt) = try_chain(el)? {
                return Ok(txt);
            }
        }
        if let Ok(focused) = auto.GetFocusedElement() {
            if let Some(txt) = try_chain(focused)? {
                return Ok(txt);
            }
        }
        Err(anyhow!("No UIA ValuePattern or TextPattern at target rect"))
    }

    pub fn read_uia_text_at_rect(hwnd: isize, rect: (i32, i32, i32, i32)) -> Result<String> {
        let (tx, rx) = mpsc::channel();
        uia_worker_sender()
            .send(UiaJob::ReadText { hwnd, rect, tx })
            .map_err(|_| anyhow!("UIA worker channel closed"))?;
        rx.recv_timeout(std::time::Duration::from_millis(450))
            .map_err(|_| anyhow!("UIA text readback timed out (>450ms)"))?
    }

    pub fn dwm_window_bounds(hwnd: isize) -> Option<(i32, i32, i32, i32)> {
        use windows_sys::Win32::Foundation::RECT;
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindow;
        if hwnd == 0 {
            return None;
        }
        unsafe {
            let h = hwnd as *mut std::ffi::c_void;
            if IsWindow(h) == 0 {
                return None;
            }
            let mut rc: RECT = std::mem::zeroed();
            let hr = DwmGetWindowAttribute(
                h,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut rc as *mut _ as *mut _,
                std::mem::size_of::<RECT>() as u32,
            );
            if hr == 0 && rc.right > rc.left && rc.bottom > rc.top {
                Some((rc.left, rc.top, rc.right, rc.bottom))
            } else {
                None
            }
        }
    }

    pub fn is_owned_popup_of_hwnd(candidate: isize, owner: isize) -> bool {
        use windows_sys::Win32::Foundation::HWND as SysHwnd;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetWindow, IsChild, IsWindow, GA_ROOT, GW_OWNER,
        };
        if candidate == 0 || owner == 0 {
            return false;
        }
        unsafe {
            let cand = candidate as SysHwnd;
            let own = owner as SysHwnd;
            if IsWindow(cand) == 0 || IsWindow(own) == 0 {
                return false;
            }
            let own_root = {
                let r = GetAncestor(own, GA_ROOT);
                if r.is_null() { own } else { r }
            };
            let cand_root = {
                let r = GetAncestor(cand, GA_ROOT);
                if r.is_null() { cand } else { r }
            };
            if cand_root == own_root || IsChild(own_root, cand) != 0 {
                return true;
            }
            // Independent windows can be created by the same process. Only
            // an actual owner chain permits crossing top-level HWNDs.
            let mut cur = cand_root;
            for _ in 0..3 {
                let gw = GetWindow(cur, GW_OWNER);
                if gw.is_null() {
                    break;
                }
                let gw_root = {
                    let r = GetAncestor(gw, GA_ROOT);
                    if r.is_null() { gw } else { r }
                };
                if gw == own || gw == own_root || gw_root == own_root {
                    return true;
                }
                cur = gw_root;
            }
            false
        }
    }

    pub fn verify_point_belongs_to_hwnd(hwnd: isize, x: i32, y: i32) -> bool {
        use windows_sys::Win32::Foundation::{HWND as SysHwnd, POINT};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetAncestor, IsChild, IsWindow, WindowFromPoint, GA_ROOT,
        };
        if hwnd == 0 {
            return false;
        }
        unsafe {
            let target = hwnd as SysHwnd;
            if IsWindow(target) == 0 {
                return false;
            }
            let hit = WindowFromPoint(POINT { x, y });
            if hit.is_null() {
                return false;
            }
            if hit == target || IsChild(target, hit) != 0 || GetAncestor(hit, GA_ROOT) == target {
                return true;
            }
            let hit_root = GetAncestor(hit, GA_ROOT);
            let popup = if hit_root.is_null() { hit } else { hit_root };
            is_owned_popup_of_hwnd(popup as isize, hwnd)
        }
    }

    pub fn is_foreground_hwnd(hwnd: isize) -> bool {
        use windows_sys::Win32::Foundation::HWND as SysHwnd;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, IsChild, IsWindow, GA_ROOT,
        };
        if hwnd == 0 {
            return false;
        }
        unsafe {
            let target = hwnd as SysHwnd;
            if IsWindow(target) == 0 {
                return false;
            }
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return false;
            }
            if fg == target || IsChild(target, fg) != 0 || GetAncestor(fg, GA_ROOT) == target {
                return true;
            }
            is_owned_popup_of_hwnd(fg as isize, hwnd) || is_owned_popup_of_hwnd(hwnd, fg as isize)
        }
    }

    pub fn physical_cursor() -> Option<(i32,i32)> {
        let mut point = windows_sys::Win32::Foundation::POINT {x:0,y:0};
        let ok = unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point) };
        (ok != 0).then_some((point.x,point.y))
    }

    pub fn is_user_mouse_button_down() -> bool {
        is_user_mouse_button_down_except(None)
    }

    pub(crate) fn is_user_mouse_button_down_except(injected: Option<super::PointerButton>) -> bool {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
        };
        unsafe {
            super::has_other_pressed_button(
                GetAsyncKeyState(VK_LBUTTON as i32),
                GetAsyncKeyState(VK_RBUTTON as i32),
                GetAsyncKeyState(VK_MBUTTON as i32),
                injected,
            )
        }
    }

    pub fn snapshot_uia_tree_fast_budget(
        hwnd: isize,
        max_nodes: usize,
        timeout_ms: u64,
    ) -> Result<UiaSnapshotResult> {
        let clamped_ms = timeout_ms.clamp(100, 650);
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        uia_worker_sender()
            .send(UiaJob::Snapshot {
                hwnd,
                max_nodes: max_nodes.clamp(16, 120),
                budget_ms: clamped_ms.saturating_sub(40).max(80),
                cancel: std::sync::Arc::clone(&cancel),
                tx,
            })
            .map_err(|_| anyhow!("UIA worker channel closed"))?;
        match rx.recv_timeout(std::time::Duration::from_millis(clamped_ms)) {
            Ok(res) => res,
            Err(_) => {
                cancel.store(true, std::sync::atomic::Ordering::Release);
                Err(anyhow!("UIA snapshot timed out (>{clamped_ms}ms)"))
            }
        }
    }

    pub fn snapshot_uia_tree_fast(hwnd: isize, max_nodes: usize) -> Result<UiaSnapshotResult> {
        snapshot_uia_tree_fast_budget(hwnd, max_nodes, 600)
    }

    pub fn try_uia_background_invoke(
        hwnd: isize,
        rect: (i32, i32, i32, i32),
        action: &str,
        text: Option<String>,
    ) -> Result<String> {
        let (tx, rx) = mpsc::channel();
        uia_worker_sender()
            .send(UiaJob::InvokeRef {
                hwnd,
                rect,
                action: action.to_string(),
                text,
                tx,
            })
            .map_err(|_| anyhow!("UIA worker channel closed"))?;
        rx.recv_timeout(std::time::Duration::from_millis(450))
            .map_err(|_| anyhow!("UIA invoke timed out (>450ms)"))?
    }

    enum DxgiAcquireError {
        AccessLostOrDenied(#[allow(dead_code)] anyhow::Error),
        Other(#[allow(dead_code)] anyhow::Error),
    }

    pub fn get_virtual_desktop_bounds() -> (i32, i32, u32, u32) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN,
        };
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1) as u32;
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1) as u32;
            (vx, vy, vw, vh)
        }
    }

    pub fn get_foreground_window_meta() -> (isize, String) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW,
        };
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return (0, "Windows Desktop".into());
            }
            let len = GetWindowTextLengthW(fg);
            if len <= 0 {
                return (fg as isize, "Windows Desktop".into());
            }
            let mut buf = vec![0u16; (len as usize) + 1];
            let written = GetWindowTextW(fg, buf.as_mut_ptr(), buf.len() as i32);
            let title = if written > 0 {
                String::from_utf16_lossy(&buf[..written as usize]).trim().to_string()
            } else {
                String::new()
            };
            (
                fg as isize,
                if title.is_empty() {
                    "Windows Desktop".into()
                } else {
                    title
                },
            )
        }
    }

    fn resolve_monitor_rect(target_pt: Option<(i32, i32)>) -> (i32, i32, u32, u32) {
        use windows_sys::Win32::Foundation::POINT;
        use windows_sys::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        };
        let (px, py) = target_pt.unwrap_or((0, 0));
        unsafe {
            let mon = MonitorFromPoint(POINT { x: px, y: py }, MONITOR_DEFAULTTONEAREST);
            if !mon.is_null() {
                let mut mi: MONITORINFO = std::mem::zeroed();
                mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                if GetMonitorInfoW(mon, &mut mi) != 0 {
                    let mw = (mi.rcMonitor.right - mi.rcMonitor.left).max(1) as u32;
                    let mh = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1) as u32;
                    return (mi.rcMonitor.left, mi.rcMonitor.top, mw, mh);
                }
            }
        }
        get_virtual_desktop_bounds()
    }

    fn capture_gdi_dib_rgba(target_pt: Option<(i32, i32)>) -> Result<(Vec<u8>, u32, u32, i32, i32)> {
        use windows_sys::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
            GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT,
            DIB_RGB_COLORS, SRCCOPY,
        };
        let (ox, oy, w, h) = resolve_monitor_rect(target_pt);
        unsafe {
            let hdc_screen = GetDC(std::ptr::null_mut());
            if hdc_screen.is_null() {
                return Err(anyhow!("GDI GetDC failed"));
            }
            let mem_dc = CreateCompatibleDC(hdc_screen);
            if mem_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), hdc_screen);
                return Err(anyhow!("GDI CreateCompatibleDC failed"));
            }
            let bmp = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
            if bmp.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), hdc_screen);
                return Err(anyhow!("GDI CreateCompatibleBitmap failed"));
            }
            let old = SelectObject(mem_dc, bmp);
            let _ = BitBlt(
                mem_dc,
                0,
                0,
                w as i32,
                h as i32,
                hdc_screen,
                ox,
                oy,
                SRCCOPY | CAPTUREBLT,
            );
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = w as i32;
            bmi.bmiHeader.biHeight = -(h as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
            let rows = GetDIBits(
                mem_dc,
                bmp,
                0,
                h,
                rgba.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            );
            SelectObject(mem_dc, old);
            DeleteObject(bmp);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), hdc_screen);
            if rows == 0 {
                return Err(anyhow!("GDI GetDIBits failed"));
            }
            for px in rgba.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            Ok((rgba, w, h, ox, oy))
        }
    }

    struct DxgiState {
        _device: ID3D11Device,
        context: ID3D11DeviceContext,
        dupl: IDXGIOutputDuplication,
        staging: Option<(ID3D11Texture2D, u32, u32)>,
        last_rgba: Vec<u8>,
        width: u32,
        height: u32,
        origin_x: i32,
        origin_y: i32,
    }

    impl DxgiState {
        unsafe fn new_for_point(target_pt: Option<(i32, i32)>) -> Result<Self> {
            let mut dev_opt: Option<ID3D11Device> = None;
            let mut ctx_opt: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                windows::Win32::Foundation::HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut dev_opt),
                None,
                Some(&mut ctx_opt),
            )?;
            let device = dev_opt.ok_or_else(|| anyhow!("No D3D11 device"))?;
            let context = ctx_opt.ok_or_else(|| anyhow!("No D3D11 context"))?;
            let dxgi_dev: IDXGIDevice = device.cast()?;
            let adapter = dxgi_dev.GetAdapter()?;

            let mut chosen: Option<(IDXGIOutput1, i32, i32, u32, u32)> = None;
            let mut fallback: Option<(IDXGIOutput1, i32, i32, u32, u32)> = None;
            for idx in 0..8u32 {
                let Ok(out) = adapter.EnumOutputs(idx) else {
                    break;
                };
                let Ok(out1) = out.cast::<IDXGIOutput1>() else {
                    continue;
                };
                let (ox, oy, ow, oh) = match out.GetDesc() {
                    Ok(d) => {
                        let rc = d.DesktopCoordinates;
                        (
                            rc.left,
                            rc.top,
                            (rc.right - rc.left).max(1) as u32,
                            (rc.bottom - rc.top).max(1) as u32,
                        )
                    }
                    Err(_) => (0, 0, 1920, 1080),
                };
                if fallback.is_none() {
                    fallback = Some((out1.clone(), ox, oy, ow, oh));
                }
                if let Some((px, py)) = target_pt {
                    if px >= ox && px < ox + (ow as i32) && py >= oy && py < oy + (oh as i32) {
                        chosen = Some((out1, ox, oy, ow, oh));
                        break;
                    }
                } else if ox == 0 && oy == 0 {
                    chosen = Some((out1, ox, oy, ow, oh));
                    break;
                }
            }

            let (output1, origin_x, origin_y, fb_w, fb_h) = chosen
                .or(fallback)
                .ok_or_else(|| anyhow!("No DXGI display outputs found"))?;
            let dupl = output1.DuplicateOutput(&device)?;
            let desc = dupl.GetDesc();
            let w = desc.ModeDesc.Width.max(fb_w).max(1);
            let h = desc.ModeDesc.Height.max(fb_h).max(1);
            Ok(Self {
                _device: device,
                context,
                dupl,
                staging: None,
                last_rgba: Vec::with_capacity((w * h * 4) as usize),
                width: w,
                height: h,
                origin_x,
                origin_y,
            })
        }

        fn contains_point(&self, px: i32, py: i32) -> bool {
            px >= self.origin_x
                && px < self.origin_x + (self.width as i32)
                && py >= self.origin_y
                && py < self.origin_y + (self.height as i32)
        }

        unsafe fn acquire_rgba(
            &mut self,
            timeout_ms: u32,
        ) -> std::result::Result<(&[u8], u32, u32, i32, i32), DxgiAcquireError> {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut res_opt = None;
            match self.dupl.AcquireNextFrame(timeout_ms, &mut info, &mut res_opt) {
                Ok(_) => {
                    let res = res_opt.ok_or_else(|| {
                        DxgiAcquireError::Other(anyhow!("Missing desktop resource"))
                    })?;
                    let tex: ID3D11Texture2D = res
                        .cast()
                        .map_err(|e| DxgiAcquireError::Other(anyhow!("DXGI cast failed: {e}")))?;
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    tex.GetDesc(&mut desc);
                    let w = desc.Width;
                    let h = desc.Height;

                    let need_new = match self.staging {
                        Some((_, sw, sh)) => sw != w || sh != h,
                        None => true,
                    };
                    if need_new {
                        let st_desc = D3D11_TEXTURE2D_DESC {
                            Width: w,
                            Height: h,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC {
                                Count: 1,
                                Quality: 0,
                            },
                            Usage: D3D11_USAGE_STAGING,
                            BindFlags: 0,
                            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                            MiscFlags: 0,
                        };
                        let mut st_tex: Option<ID3D11Texture2D> = None;
                        self._device
                            .CreateTexture2D(&st_desc, None, Some(&mut st_tex))
                            .map_err(|e| {
                                let hr = e.code().0;
                                if is_dxgi_access_error(hr) {
                                    DxgiAcquireError::AccessLostOrDenied(anyhow!(
                                        "DXGI staging alloc access lost ({hr:#x}): {e}"
                                    ))
                                } else {
                                    DxgiAcquireError::Other(anyhow!("DXGI staging alloc failed: {e}"))
                                }
                            })?;
                        self.staging = Some((
                            st_tex.ok_or_else(|| {
                                DxgiAcquireError::Other(anyhow!("Staging alloc returned None"))
                            })?,
                            w,
                            h,
                        ));
                    }

                    let (ref st_tex, _, _) = self.staging.as_ref().unwrap();
                    let src_res: ID3D11Resource = tex
                        .cast()
                        .map_err(|e| DxgiAcquireError::Other(anyhow!("src cast: {e}")))?;
                    let dst_res: ID3D11Resource = st_tex
                        .cast()
                        .map_err(|e| DxgiAcquireError::Other(anyhow!("dst cast: {e}")))?;
                    self.context.CopyResource(&dst_res, &src_res);
                    let _ = self.dupl.ReleaseFrame();

                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    self.context
                        .Map(&dst_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                        .map_err(|e| {
                            let hr = e.code().0;
                            if is_dxgi_access_error(hr) {
                                DxgiAcquireError::AccessLostOrDenied(anyhow!(
                                    "DXGI Map access lost ({hr:#x}): {e}"
                                ))
                            } else {
                                DxgiAcquireError::Other(anyhow!("DXGI Map failed: {e}"))
                            }
                        })?;
                    let byte_len = (w as usize) * (h as usize) * 4;
                    self.last_rgba.resize(byte_len, 0);
                    let src_base = mapped.pData as *const u8;
                    let row_pitch = mapped.RowPitch as usize;
                    let row_bytes = (w as usize) * 4;
                    for y in 0..(h as usize) {
                        let src_row = std::slice::from_raw_parts(src_base.add(y * row_pitch) as *const u32, w as usize);
                        let dst_row = std::slice::from_raw_parts_mut(
                            self.last_rgba.as_mut_ptr().add(y * row_bytes) as *mut u32,
                            w as usize,
                        );
                        // BGRA (little-endian: 0xAARRGGBB) -> RGBA (0xFFBBGGRR), preserving identical bytes.
                        for (s, d) in src_row.iter().zip(dst_row.iter_mut()) {
                            let bgra = *s;
                            let r = (bgra >> 16) & 0xFF;
                            let g = bgra & 0x0000_FF00;
                            let b = (bgra & 0xFF) << 16;
                            *d = 0xFF00_0000 | b | g | r;
                        }
                    }
                    self.context.Unmap(&dst_res, 0);
                    self.width = w;
                    self.height = h;
                    Ok((&self.last_rgba, w, h, self.origin_x, self.origin_y))
                }
                Err(e) if e.code().0 == DXGI_ERROR_WAIT_TIMEOUT && !self.last_rgba.is_empty() => {
                    Ok((
                        &self.last_rgba,
                        self.width,
                        self.height,
                        self.origin_x,
                        self.origin_y,
                    ))
                }
                Err(e) if is_dxgi_access_error(e.code().0) => {
                    Err(DxgiAcquireError::AccessLostOrDenied(anyhow!(
                        "DXGI access lost/denied ({:#x}): {e}",
                        e.code().0
                    )))
                }
                Err(e) => Err(DxgiAcquireError::Other(anyhow!(
                    "DXGI AcquireNextFrame failed: {e}"
                ))),
            }
        }
    }

    pub unsafe fn encode_rgba_wic_jpeg(
        factory: &IWICImagingFactory,
        rgba: &[u8],
        width: u32,
        height: u32,
        max_width: u32,
        quality: f32,
    ) -> Result<(String, u32, u32, usize)> {
        let stride = width * 4;
        let bmp: IWICBitmap = factory.CreateBitmapFromMemory(
            width,
            height,
            &GUID_WICPixelFormat32bppRGBA,
            stride,
            rgba,
        )?;
        let (out_w, out_h, source): (u32, u32, IWICBitmapSource) =
            if max_width > 0 && width > max_width {
                let scale = (max_width as f64) / (width as f64);
                let nh = ((height as f64) * scale).round().max(1.0) as u32;
                let scaler: IWICBitmapScaler = factory.CreateBitmapScaler()?;
                scaler.Initialize(&bmp, max_width, nh, WICBitmapInterpolationModeFant)?;
                (max_width, nh, scaler.cast()?)
            } else {
                (width, height, bmp.cast()?)
            };

        let conv = factory.CreateFormatConverter()?;
        conv.Initialize(
            &source,
            &GUID_WICPixelFormat24bppBGR,
            WICBitmapDitherTypeNone,
            None,
            0.0,
            WICBitmapPaletteTypeCustom,
        )?;

        let stream: IStream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        let encoder = factory.CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;

        let mut frame_opt = None;
        let mut props_opt = None;
        encoder.CreateNewFrame(&mut frame_opt, &mut props_opt)?;
        let frame = frame_opt.ok_or_else(|| anyhow!("WIC CreateNewFrame failed"))?;
        if let Some(ref props) = props_opt {
            let mut prop_names = Vec::from(["ImageQuality\0".encode_utf16().collect::<Vec<u16>>()]);
            let pb = [PROPBAG2 {
                pstrName: windows::core::PWSTR(prop_names[0].as_mut_ptr()),
                ..Default::default()
            }];
            let v = VARIANT::from(quality.clamp(0.35, 0.95));
            let _ = props.Write(1, pb.as_ptr(), &v);
        }
        frame.Initialize(props_opt.as_ref())?;
        frame.SetSize(out_w, out_h)?;
        let mut px_fmt = GUID_WICPixelFormat24bppBGR;
        frame.SetPixelFormat(&mut px_fmt)?;
        let conv_src: IWICBitmapSource = conv.cast()?;
        frame.WriteSource(&conv_src, std::ptr::null())?;
        frame.Commit()?;
        encoder.Commit()?;

        let hglobal = GetHGlobalFromStream(&stream)?;
        if hglobal.is_invalid() {
            return Err(anyhow!("WIC stream hglobal invalid"));
        }
        let sz = GlobalSize(hglobal);
        let ptr = GlobalLock(hglobal) as *const u8;
        if ptr.is_null() || sz == 0 {
            if !ptr.is_null() {
                let _ = GlobalUnlock(hglobal);
            }
            return Err(anyhow!("WIC global lock failed"));
        }
        let jpeg_slice = std::slice::from_raw_parts(ptr, sz);
        let out_len = jpeg_slice.len();
        let data_url = format!("data:image/jpeg;base64,{}", B64.encode(jpeg_slice));
        let _ = GlobalUnlock(hglobal);
        Ok((data_url, out_w, out_h, out_len))
    }

    pub struct PersistentNativeCapture {
        dxgi: Option<DxgiState>,
        wic: Option<IWICImagingFactory>,
        dxgi_retry_after_ms: u64,
    }

    impl PersistentNativeCapture {
        pub fn new() -> Self {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let wic = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok();
                let dxgi = DxgiState::new_for_point(None).ok();
                Self {
                    dxgi,
                    wic,
                    dxgi_retry_after_ms: 0,
                }
            }
        }

        /// Acquires raw RGBA from DXGI output matching `target_pt` (falling back seamlessly to GDI DIB
        /// on `DXGI_ERROR_ACCESS_LOST` / `E_ACCESSDENIED` / headless hosts) BEFORE any JPEG encoding.
        pub fn try_fast_screen_grab_rgba(
            &mut self,
            target_pt: Option<(i32, i32)>,
        ) -> Option<(Vec<u8>, u32, u32, i32, i32, u64, &'static str)> {
            let cap_start = std::time::Instant::now();
            let now_ms = now_epoch_ms_u64();

            if let (Some(dx), Some((px, py))) = (self.dxgi.as_ref(), target_pt) {
                if !dx.contains_point(px, py) {
                    self.dxgi = None;
                }
            }

            if self.dxgi.is_none() && now_ms >= self.dxgi_retry_after_ms {
                match unsafe { DxgiState::new_for_point(target_pt) } {
                    Ok(dx) => self.dxgi = Some(dx),
                    Err(_) => {
                        self.dxgi_retry_after_ms = now_ms.saturating_add(5_000);
                    }
                }
            }

            if let Some(ref mut dx) = self.dxgi {
                match unsafe { dx.acquire_rgba(8) } {
                    Ok((slice, w, h, ox, oy)) => {
                        return Some((
                            slice.to_vec(),
                            w,
                            h,
                            ox,
                            oy,
                            cap_start.elapsed().as_millis() as u64,
                            "dxgi",
                        ));
                    }
                    Err(DxgiAcquireError::AccessLostOrDenied(_)) => {
                        self.dxgi = None;
                        self.dxgi_retry_after_ms = now_ms.saturating_add(5_000);
                    }
                    Err(DxgiAcquireError::Other(_)) => {
                        self.dxgi = None;
                        self.dxgi_retry_after_ms = now_ms.saturating_add(1_500);
                    }
                }
            }

            let (rgba, w, h, ox, oy) = capture_gdi_dib_rgba(target_pt).ok()?;
            Some((
                rgba,
                w,
                h,
                ox,
                oy,
                cap_start.elapsed().as_millis() as u64,
                "gdi_dib",
            ))
        }

        pub fn try_fast_screen_grab_jpeg_with_bounds(
            &mut self,
            target_pt: Option<(i32, i32)>,
            max_width: u32,
            quality: u8,
        ) -> Option<(String, i32, i32, u32, u32)> {
            let (rgba, w, h, ox, oy, _capture_ms, _raw_backend) =
                self.try_fast_screen_grab_rgba(target_pt)?;
            let (url, _ow, _oh, _byte_len, _encode_ms, _) =
                self.encode_rgba_fast(&rgba, w, h, max_width, quality)?;
            Some((url, ox, oy, w, h))
        }

        pub fn try_fast_screen_grab_jpeg(
            &mut self,
            max_width: u32,
            quality: u8,
        ) -> Option<(Vec<u8>, u32, u32, String, u32, u32, usize, NativeCaptureMetrics)> {
            let (rgba, w, h, _ox, _oy, capture_ms, raw_backend) =
                self.try_fast_screen_grab_rgba(None)?;
            let (url, ow, oh, byte_len, encode_ms, _) =
                self.encode_rgba_fast(&rgba, w, h, max_width, quality)?;
            let backend = if raw_backend == "dxgi" {
                "dxgi_wic"
            } else {
                "gdi_wic"
            };
            Some((
                rgba,
                w,
                h,
                url,
                ow,
                oh,
                byte_len,
                NativeCaptureMetrics {
                    capture_ms,
                    encode_ms,
                    backend: backend.into(),
                },
            ))
        }

        pub fn encode_rgba_fast(
            &self,
            rgba: &[u8],
            width: u32,
            height: u32,
            max_width: u32,
            quality: u8,
        ) -> Option<(String, u32, u32, usize, u64, &'static str)> {
            let enc_start = std::time::Instant::now();
            if let Some(ref wic) = self.wic {
                if let Ok((url, ow, oh, len)) = unsafe {
                    encode_rgba_wic_jpeg(wic, rgba, width, height, max_width, (quality as f32) / 100.0)
                } {
                    return Some((url, ow, oh, len, enc_start.elapsed().as_millis() as u64, "wic"));
                }
            }
            None
        }
    }

    static LAST_ESC_AT_MS: AtomicU64 = AtomicU64::new(0);
    static ESC_PRESS_COUNT: AtomicU64 = AtomicU64::new(0);
    static HOOK_ACTIVE_AGENTS: AtomicU64 = AtomicU64::new(0);
    static HOOK_THREAD_ID: AtomicU64 = AtomicU64::new(0);
    static HOOK_THREAD: std::sync::Mutex<Option<std::thread::JoinHandle<()>>> = std::sync::Mutex::new(None);
    pub fn hooks_ready() -> bool { HOOK_THREAD_ID.load(Ordering::Acquire) != 0 }

    unsafe extern "system" fn kb_ll_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if (wparam.0 as u32) == WM_KEYDOWN
                && info.vkCode == 0x1B
                && info.dwExtraInfo != SKYDIVE_INPUT_EVENT_TAG
            {
                LAST_ESC_AT_MS.store(now_epoch_ms_u64(), Ordering::Relaxed);
                ESC_PRESS_COUNT.fetch_add(1, Ordering::SeqCst);
            }
        }
        CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam)
    }

    pub fn set_takeover_watch_enabled(enabled: bool) {
        let mut worker = HOOK_THREAD.lock().unwrap_or_else(|e| e.into_inner());
        if enabled {
            if HOOK_ACTIVE_AGENTS.fetch_add(1, Ordering::SeqCst) != 0 { return; }
            let (ready, wait) = std::sync::mpsc::sync_channel(1);
            *worker = std::thread::Builder::new().name("skydive-ll-hooks".into()).spawn(move || unsafe {
                let tid = windows_sys::Win32::System::Threading::GetCurrentThreadId();
                // Install keyboard hook ONLY for lightweight Escape detection; never install WH_MOUSE_LL takeover traps.
                let kh = SetWindowsHookExW(WH_KEYBOARD_LL, Some(kb_ll_proc), None, 0).ok();
                let mut msg = MSG::default();
                let _ = windows::Win32::UI::WindowsAndMessaging::PeekMessageW(
                    &mut msg, None, 0, 0, windows::Win32::UI::WindowsAndMessaging::PM_NOREMOVE);
                if kh.is_some() {
                    HOOK_THREAD_ID.store(tid as u64, Ordering::Release);
                    if ready.send(()).is_ok() {
                        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                    }
                } else {
                    let _ = ready.send(());
                }
                if let Some(h) = kh { let _ = UnhookWindowsHookEx(h); }
                HOOK_THREAD_ID.store(0, Ordering::Release);
            }).ok();
            let _ = wait.recv_timeout(std::time::Duration::from_millis(500));
        } else if HOOK_ACTIVE_AGENTS.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1)) == Ok(1) {
            let tid = HOOK_THREAD_ID.load(Ordering::Acquire) as u32;
            if tid != 0 {
                unsafe { let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0)); }
            }
            if let Some(h) = worker.take() { let _ = h.join(); }
        }
    }

    pub fn poll_ll_takeover_triggered() -> bool {
        false
    }

    pub fn clear_ll_takeover() {}

    pub fn last_escape_press_ms() -> u64 {
        LAST_ESC_AT_MS.load(Ordering::Relaxed)
    }

    pub fn escape_press_count() -> u64 {
        ESC_PRESS_COUNT.load(Ordering::Relaxed)
    }
}

#[cfg(windows)]
pub(crate) use win_impl::is_user_mouse_button_down_except;

#[cfg(windows)]
pub use win_impl::{
    physical_cursor, click_exact_ref, clear_ll_takeover, dwm_window_bounds, escape_press_count, get_foreground_window_meta,
    get_virtual_desktop_bounds, hooks_ready, is_foreground_hwnd, is_owned_popup_of_hwnd,
    is_user_mouse_button_down, last_escape_press_ms, poll_ll_takeover_triggered,
    read_uia_text_at_rect, set_takeover_watch_enabled, snapshot_uia_tree_fast,
    snapshot_uia_tree_fast_budget, try_uia_background_invoke,
    verify_point_belongs_to_hwnd, PersistentNativeCapture,
};

#[cfg(not(windows))]
pub struct PersistentNativeCapture;

#[cfg(not(windows))]
impl PersistentNativeCapture {
    pub fn new() -> Self {
        Self
    }
    pub fn try_fast_screen_grab_rgba(
        &mut self,
        _target_pt: Option<(i32, i32)>,
    ) -> Option<(Vec<u8>, u32, u32, i32, i32, u64, &'static str)> {
        None
    }
    pub fn try_fast_screen_grab_jpeg_with_bounds(
        &mut self,
        _target_pt: Option<(i32, i32)>,
        _max_width: u32,
        _quality: u8,
    ) -> Option<(String, i32, i32, u32, u32)> {
        None
    }
    pub fn try_fast_screen_grab_jpeg(
        &mut self,
        _max_width: u32,
        _quality: u8,
    ) -> Option<(Vec<u8>, u32, u32, String, u32, u32, usize, NativeCaptureMetrics)> {
        None
    }
    pub fn encode_rgba_fast(
        &self,
        _rgba: &[u8],
        _width: u32,
        _height: u32,
        _max_width: u32,
        _quality: u8,
    ) -> Option<(String, u32, u32, usize, u64, &'static str)> {
        None
    }
}

#[cfg(not(windows))]
pub fn get_foreground_window_meta() -> (isize, String) {
    (0, "Desktop".into())
}

#[cfg(not(windows))]
pub fn get_virtual_desktop_bounds() -> (i32, i32, u32, u32) {
    (0, 0, 1920, 1080)
}

#[cfg(not(windows))]
pub fn last_escape_press_ms() -> u64 {
    0
}

#[cfg(not(windows))]
pub fn escape_press_count() -> u64 {
    0
}

#[cfg(not(windows))]
pub fn snapshot_uia_tree_fast_budget(
    _hwnd: isize,
    _max_nodes: usize,
    _timeout_ms: u64,
) -> Result<UiaSnapshotResult> {
    Err(anyhow!("Windows UIA only"))
}

#[cfg(not(windows))]
pub fn snapshot_uia_tree_fast(_hwnd: isize, _max_nodes: usize) -> Result<UiaSnapshotResult> {
    Ok(UiaSnapshotResult::default())
}

#[cfg(not(windows))]
pub fn try_uia_background_invoke(
    _hwnd: isize,
    _rect: (i32, i32, i32, i32),
    _action: &str,
    _text: Option<String>,
) -> Result<String> {
    Err(anyhow!("Windows UIA only"))
}

#[cfg(not(windows))]
pub fn read_uia_text_at_rect(_hwnd: isize, _rect: (i32, i32, i32, i32)) -> Result<String> {
    Err(anyhow!("Windows UIA only"))
}

#[cfg(not(windows))]
pub fn dwm_window_bounds(_hwnd: isize) -> Option<(i32, i32, i32, i32)> {
    None
}

#[cfg(not(windows))]
pub fn is_owned_popup_of_hwnd(_candidate: isize, _owner: isize) -> bool {
    false
}

#[cfg(not(windows))]
pub fn verify_point_belongs_to_hwnd(_hwnd: isize, _x: i32, _y: i32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn is_foreground_hwnd(_hwnd: isize) -> bool {
    false
}

pub(crate) fn bounds_within_tol(actual: [i32; 4], expected: [i32; 4], tol: i32) -> bool {
    (0..4).all(|i| actual[i].saturating_sub(expected[i]).abs() <= tol)
}

#[cfg(not(windows))]
pub fn is_user_mouse_button_down() -> bool {
    false
}

#[cfg(not(windows))]
pub fn set_takeover_watch_enabled(_enabled: bool) {}

#[cfg(not(windows))]
pub fn poll_ll_takeover_triggered() -> bool {
    false
}

#[cfg(not(windows))]
pub fn clear_ll_takeover() {}

pub fn summarize_uia_for_prompt(snap: &UiaSnapshotResult) -> String {
    if snap.markdown.trim().is_empty() {
        String::new()
    } else {
        snap.markdown.clone()
    }
}

/// Normalizes UIA element refs so `"@e2"`, `"e2"`, `" @E2 "`, etc. resolve identically.
pub fn normalize_uia_ref_id(ref_id: &str) -> String {
    let trimmed = ref_id.trim();
    trimmed
        .strip_prefix('@')
        .unwrap_or(trimmed)
        .trim()
        .to_ascii_lowercase()
}

pub fn lookup_uia_ref<'a>(elements: &'a [UiaElementRef], ref_id: &str) -> Option<&'a UiaElementRef> {
    let norm = normalize_uia_ref_id(ref_id);
    if norm.is_empty() {
        return None;
    }
    elements
        .iter()
        .find(|e| normalize_uia_ref_id(&e.ref_id) == norm)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenCapturePermissions {
    pub dxgi_available: bool,
    pub gdi_available: bool,
    pub preferred_backend: String,
    pub ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElevationUipiStatus {
    pub is_elevated: bool,
    pub integrity_level: String,
    pub integrity_rid: u32,
    pub uipi_restricted: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MicrophonePermissionInfo {
    pub settings_uri: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComputerPermissionsReport {
    pub platform: String,
    pub screen_capture: ScreenCapturePermissions,
    pub elevation: ElevationUipiStatus,
    pub microphone: MicrophonePermissionInfo,
}

pub fn classify_integrity_rid(rid: u32) -> &'static str {
    if rid >= 0x4000 {
        "system"
    } else if rid >= 0x3000 {
        "high"
    } else if rid >= 0x2000 {
        "medium"
    } else if rid >= 0x1000 {
        "low"
    } else {
        "untrusted"
    }
}

#[cfg(windows)]
pub fn probe_elevation_uipi_status() -> ElevationUipiStatus {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenElevation,
        TokenIntegrityLevel, TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let mut is_elevated = false;
    let mut integrity_rid: u32 = 0x2000;
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) != 0 {
            let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
            let mut ret_len = 0u32;
            if GetTokenInformation(
                token,
                TokenElevation,
                &mut elev as *mut _ as *mut _,
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            ) != 0
            {
                is_elevated = elev.TokenIsElevated != 0;
            }

            let mut il_len = 0u32;
            let _ = GetTokenInformation(token, TokenIntegrityLevel, std::ptr::null_mut(), 0, &mut il_len);
            if il_len > 0 {
                let mut buf = vec![0u8; il_len as usize];
                if GetTokenInformation(
                    token,
                    TokenIntegrityLevel,
                    buf.as_mut_ptr() as *mut _,
                    il_len,
                    &mut il_len,
                ) != 0
                {
                    let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
                    if !label.Label.Sid.is_null() {
                        let count_ptr = GetSidSubAuthorityCount(label.Label.Sid);
                        if !count_ptr.is_null() && *count_ptr > 0 {
                            let last_idx = (*count_ptr - 1) as u32;
                            let rid_ptr = GetSidSubAuthority(label.Label.Sid, last_idx);
                            if !rid_ptr.is_null() {
                                integrity_rid = *rid_ptr;
                            }
                        }
                    }
                }
            }
            let _ = CloseHandle(token);
        }
    }
    let integrity_level = classify_integrity_rid(integrity_rid).to_string();
    let uipi_restricted = !is_elevated && integrity_rid < 0x3000;
    let note = if uipi_restricted {
        "Running non-elevated (standard integrity). Windows UIPI blocks synthetic input into Administrator/elevated windows; focus a standard window or use UIA where supported.".into()
    } else {
        "Running with elevated integrity.".into()
    };
    ElevationUipiStatus {
        is_elevated,
        integrity_level,
        integrity_rid,
        uipi_restricted,
        note,
    }
}

#[cfg(not(windows))]
pub fn probe_elevation_uipi_status() -> ElevationUipiStatus {
    ElevationUipiStatus {
        is_elevated: false,
        integrity_level: "unknown".into(),
        integrity_rid: 0,
        uipi_restricted: false,
        note: "Windows UIPI check is only applicable on Windows hosts.".into(),
    }
}

#[cfg(windows)]
pub fn is_hwnd_uipi_blocked_for_input(hwnd: isize) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GetLastError, HANDLE};
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
        TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    if hwnd == 0 {
        return false;
    }
    let self_status = probe_elevation_uipi_status();
    if !self_status.uipi_restricted {
        return false;
    }
    unsafe {
        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd as _, &mut pid);
        if pid == 0 {
            return false;
        }
        let proc_h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if proc_h.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut token: HANDLE = std::ptr::null_mut();
        let mut target_rid: Option<u32> = None;
        if OpenProcessToken(proc_h, TOKEN_QUERY, &mut token) != 0 {
            let mut il_len = 0u32;
            let _ = GetTokenInformation(
                token,
                TokenIntegrityLevel,
                std::ptr::null_mut(),
                0,
                &mut il_len,
            );
            if il_len > 0 {
                let mut buf = vec![0u8; il_len as usize];
                if GetTokenInformation(
                    token,
                    TokenIntegrityLevel,
                    buf.as_mut_ptr() as *mut _,
                    il_len,
                    &mut il_len,
                ) != 0
                {
                    let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
                    if !label.Label.Sid.is_null() {
                        let count_ptr = GetSidSubAuthorityCount(label.Label.Sid);
                        if !count_ptr.is_null() && *count_ptr > 0 {
                            let last_idx = (*count_ptr - 1) as u32;
                            let rid_ptr = GetSidSubAuthority(label.Label.Sid, last_idx);
                            if !rid_ptr.is_null() {
                                target_rid = Some(*rid_ptr);
                            }
                        }
                    }
                }
            }
            let _ = CloseHandle(token);
        }
        let _ = CloseHandle(proc_h);
        if let Some(rid) = target_rid {
            return rid >= 0x3000 && self_status.integrity_rid < rid;
        }
        false
    }
}

#[cfg(not(windows))]
pub fn is_hwnd_uipi_blocked_for_input(_hwnd: isize) -> bool {
    false
}

#[cfg(windows)]
pub fn probe_screen_capture_permissions() -> ScreenCapturePermissions {
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
    };
    use windows_sys::Win32::Graphics::Gdi::{GetDC, ReleaseDC};

    let gdi_available = unsafe {
        let hdc = GetDC(std::ptr::null_mut());
        if !hdc.is_null() {
            ReleaseDC(std::ptr::null_mut(), hdc);
            true
        } else {
            false
        }
    };
    let dxgi_available = unsafe {
        let mut dev = None;
        let mut ctx = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            windows::Win32::Foundation::HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut dev),
            None,
            Some(&mut ctx),
        )
        .is_ok()
            && dev.is_some()
    };
    let preferred_backend = if dxgi_available {
        "dxgi_wic"
    } else if gdi_available {
        "gdi_wic"
    } else {
        "unavailable"
    };
    ScreenCapturePermissions {
        dxgi_available,
        gdi_available,
        preferred_backend: preferred_backend.into(),
        ready: dxgi_available || gdi_available,
    }
}

#[cfg(not(windows))]
pub fn probe_screen_capture_permissions() -> ScreenCapturePermissions {
    ScreenCapturePermissions {
        dxgi_available: false,
        gdi_available: false,
        preferred_backend: "unavailable".into(),
        ready: false,
    }
}

pub fn probe_computer_permissions() -> ComputerPermissionsReport {
    ComputerPermissionsReport {
        platform: std::env::consts::OS.to_string(),
        screen_capture: probe_screen_capture_permissions(),
        elevation: probe_elevation_uipi_status(),
        microphone: MicrophonePermissionInfo {
            settings_uri: "ms-settings:privacy-microphone".into(),
            note: "Open Windows Microphone privacy settings to verify desktop app microphone access.".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skydive_native_ref_lookup_and_tag_work() {
        assert_eq!(SKYDIVE_INPUT_EVENT_TAG, 0x474D_534B);
        let els = vec![
            UiaElementRef {
                ref_id: "@e1".into(),
                control_type: "Button".into(),
                name: "Search".into(),
                automation_id: "btn_search".into(),
                value: String::new(),
                is_password: false,
                enabled: true,
                left: 100,
                top: 50,
                right: 180,
                bottom: 90,
                center_x: 140,
                center_y: 70,
            },
            UiaElementRef {
                ref_id: "@e2".into(),
                control_type: "Edit".into(),
                name: "Address bar".into(),
                automation_id: "addr".into(),
                value: String::new(),
                is_password: false,
                enabled: true,
                left: 200,
                top: 50,
                right: 500,
                bottom: 90,
                center_x: 350,
                center_y: 70,
            },
            UiaElementRef {
                ref_id: "e3".into(),
                control_type: "Button".into(),
                name: "Go".into(),
                automation_id: "btn_go".into(),
                value: String::new(),
                is_password: false,
                enabled: true,
                left: 510,
                top: 50,
                right: 560,
                bottom: 90,
                center_x: 535,
                center_y: 70,
            },
        ];
        // Leading '@' optional & case-insensitive in both query and stored ref_id
        let found = lookup_uia_ref(&els, "@e1").unwrap();
        assert_eq!(found.center_x, 140);
        assert_eq!(found.center_y, 70);
        assert_eq!(lookup_uia_ref(&els, "e1").unwrap().center_x, 140);
        assert_eq!(lookup_uia_ref(&els, "@e2").unwrap().center_x, 350);
        assert_eq!(lookup_uia_ref(&els, "e2").unwrap().center_x, 350);
        assert_eq!(lookup_uia_ref(&els, " @E2 ").unwrap().center_x, 350);
        assert_eq!(lookup_uia_ref(&els, "  E2  ").unwrap().center_x, 350);
        assert_eq!(lookup_uia_ref(&els, "@e3").unwrap().center_x, 535);
        assert_eq!(lookup_uia_ref(&els, "e3").unwrap().center_x, 535);
        assert!(lookup_uia_ref(&els, "").is_none());
        assert!(lookup_uia_ref(&els, "@").is_none());
        assert!(lookup_uia_ref(&els, "@e99").is_none());
        assert!(lookup_uia_ref(&els, "e99").is_none());

        assert_eq!(classify_integrity_rid(0x1000), "low");
        assert_eq!(classify_integrity_rid(0x2000), "medium");
        assert_eq!(classify_integrity_rid(0x3000), "high");
        assert_eq!(classify_integrity_rid(0x4000), "system");
        let report = probe_computer_permissions();
        assert_eq!(report.microphone.settings_uri, "ms-settings:privacy-microphone");
        assert!(!report.elevation.integrity_level.is_empty());
    }

    #[test]
    fn mouse_deadzone_dxgi_error_uia_owner_and_hook_refcounter_work() {
        // First movement establishes anchor without firing
        assert_eq!(check_mouse_deadzone(None, (100, 100), MOUSE_TAKEOVER_DEADZONE_PX), (false, (100, 100)));
        // Jitter below 8px Manhattan distance keeps anchor and does not trigger
        assert_eq!(check_mouse_deadzone(Some((100, 100)), (101, 100), MOUSE_TAKEOVER_DEADZONE_PX), (false, (100, 100)));
        // Cumulative movement reaching 8px Manhattan distance triggers and advances anchor
        assert_eq!(check_mouse_deadzone(Some((100, 100)), (105, 103), MOUSE_TAKEOVER_DEADZONE_PX), (true, (105, 103)));
        assert_eq!(check_mouse_deadzone(Some((100, 100)), (92, 100), MOUSE_TAKEOVER_DEADZONE_PX), (true, (92, 100)));

        // DXGI access error classifier
        assert!(is_dxgi_access_error(DXGI_ERROR_ACCESS_LOST));
        assert!(is_dxgi_access_error(DXGI_ERROR_DEVICE_REMOVED));
        assert!(is_dxgi_access_error(E_ACCESSDENIED_HR));
        assert!(!is_dxgi_access_error(DXGI_ERROR_WAIT_TIMEOUT));
        assert!(!is_dxgi_access_error(0));

        // UIA occlusion/owner check
        assert!(element_belongs_to_target_window(1234, 1234, true));
        assert!(!element_belongs_to_target_window(1234, 5678, true));
        assert!(!element_belongs_to_target_window(1234, 1234, false));
        assert!(element_belongs_to_target_window(0, 0, true));

        // Saturating hook refcounter prevents underflow on duplicate release
        let counter = HookRefCounter::default();
        assert_eq!(counter.increment(), 1);
        assert_eq!(counter.decrement_saturating(), (0, true));
        assert_eq!(counter.decrement_saturating(), (0, false));
        assert_eq!(counter.get(), 0);
    }

    #[test]
    fn uia_text_normalization_drag_guard_and_no_false_takeover_work() {
        assert_eq!(normalize_uia_text("Salom\r\nDunyo\r\n"), "Salom\nDunyo");
        assert_eq!(normalize_uia_text("DeepDive check 0\r"), "DeepDive check 0");
        assert_eq!(normalize_uia_text("abc\0\0\n"), "abc");
        assert_eq!(sanitize_readback_text("a\r\nb\rcdef".into(), 4), "a\nb\n");
        assert_eq!(sanitize_readback_window("short\r\ntext\0".into(), 32), "short\ntext");
        let doc_over_512 = format!("HEAD-{}TAIL-MARKER-999", "x".repeat(700));
        let win_512 = sanitize_readback_window(doc_over_512, 512);
        assert_eq!(win_512.chars().count(), 512);
        assert!(win_512.starts_with("HEAD-"));
        assert!(win_512.ends_with("TAIL-MARKER-999"));
        let doc_over_4096 = format!("START-{}END-MARKER-4096", "y".repeat(5000));
        let win_4096 = sanitize_readback_window(doc_over_4096, 4096);
        assert_eq!(win_4096.chars().count(), 4096);
        assert!(win_4096.starts_with("START-"));
        assert!(win_4096.ends_with("END-MARKER-4096"));

        // Active user drag guard checks high bit (0x8000 / negative i16)
        assert!(!is_mouse_button_state_down(0, 0));
        assert!(!is_mouse_button_state_down(1, 0)); // latched toggle bit alone is not "down"
        assert!(is_mouse_button_state_down(-32768, 0));
        assert!(is_mouse_button_state_down(0, -1));

        // LL mouse takeover hook is disabled; ordinary movement/hook never trips false takeover
        set_takeover_watch_enabled(true);
        assert!(!poll_ll_takeover_triggered());
        set_takeover_watch_enabled(false);
        assert!(!poll_ll_takeover_triggered());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "measures real desktop DXGI capture and UIA latency"]
    fn bench_capture_and_uia_baseline() {
        let stats = |mut vals: Vec<u128>| {
            vals.sort_unstable();
            let min = vals[0];
            let max = vals[vals.len() - 1];
            let p50 = vals[vals.len() / 2];
            let p95_idx = ((vals.len() as f64) * 0.95).ceil() as usize;
            let p95 = vals[p95_idx.saturating_sub(1).min(vals.len() - 1)];
            (min, p50, p95, max)
        };

        let mut cap = PersistentNativeCapture::new();
        let t_cold = std::time::Instant::now();
        let (cold_url, ox, oy, cw, ch) = cap
            .try_fast_screen_grab_jpeg_with_bounds(None, 1280, 70)
            .expect("cold screen grab");
        let cold_cap_ms = t_cold.elapsed().as_millis();
        println!(
            "[capture-uia-bench] capture_cold: ms={cold_cap_ms} bounds=({ox},{oy},{cw}x{ch}) url_bytes={}",
            cold_url.len()
        );

        let mut cap_warm = Vec::with_capacity(15);
        let mut last_bytes = 0usize;
        for _ in 0..15 {
            let t = std::time::Instant::now();
            let (u, _ox, _oy, _w, _h) = cap
                .try_fast_screen_grab_jpeg_with_bounds(None, 1280, 70)
                .expect("warm screen grab");
            cap_warm.push(t.elapsed().as_millis());
            last_bytes = u.len();
        }
        let (cmin, cp50, cp95, cmax) = stats(cap_warm.clone());
        println!(
            "[capture-uia-bench] capture_warm: n=15 min={cmin}ms p50={cp50}ms p95={cp95}ms max={cmax}ms last_url_bytes={last_bytes} raw={cap_warm:?}"
        );

        let fg = get_foreground_window_meta().0;
        let t_u_cold = std::time::Instant::now();
        let u_cold = snapshot_uia_tree_fast(fg, 70);
        let u_cold_ms = t_u_cold.elapsed().as_millis();
        println!(
            "[capture-uia-bench] uia_cold: hwnd={fg} ms={u_cold_ms} nodes={}",
            u_cold.as_ref().map(|s| s.elements.len()).unwrap_or(0)
        );

        let mut uia_warm = Vec::with_capacity(15);
        let mut nodes = 0usize;
        for _ in 0..15 {
            let t = std::time::Instant::now();
            let snap = snapshot_uia_tree_fast(fg, 70);
            uia_warm.push(t.elapsed().as_millis());
            nodes = snap.as_ref().map(|s| s.elements.len()).unwrap_or(0);
        }
        let (umin, up50, up95, umax) = stats(uia_warm.clone());
        println!(
            "[capture-uia-bench] uia_warm: n=15 min={umin}ms p50={up50}ms p95={up95}ms max={umax}ms nodes={nodes} raw={uia_warm:?}"
        );
    }
}
