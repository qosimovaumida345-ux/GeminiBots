//! Native Windows 11 Skydive / Freefall / cua-driver Accelerator:
//! - Dedicated OS-thread DXGI Desktop Duplication (+ GDI DIB fallback) & Windows Imaging Component (WIC) JPEG encoding
//! - Persistent STA COM `IUIAutomation` worker using single-RPC `IUIAutomationCacheRequest` + background pattern invocation
//! - Low-level `WH_MOUSE_LL` / `WH_KEYBOARD_LL` user-takeover hook filtering synthetic agent events via `EVENT_TAG`

use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;

/// Tag stamped onto `SendInput` `dwExtraInfo` so low-level hooks ignore synthetic agent actions.
pub const SKYDIVE_INPUT_EVENT_TAG: usize = 0x474D_534B; // "GMSK"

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
        CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
        IUIAutomationInvokePattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
        TreeScope_Subtree, UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId,
        UIA_ControlTypePropertyId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
        UIA_IsPasswordPropertyId, UIA_NamePropertyId, UIA_TogglePatternId, UIA_ValuePatternId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, PostThreadMessageW, SetWindowsHookExW,
        TranslateMessage, UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT,
        WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MOUSEMOVE, WM_QUIT,
        WM_RBUTTONDOWN,
    };

    enum UiaJob {
        Snapshot {
            hwnd: isize,
            max_nodes: usize,
            tx: mpsc::Sender<Result<UiaSnapshotResult>>,
        },
        InvokeRef {
            hwnd: isize,
            rect: (i32, i32, i32, i32),
            action: String,
            text: Option<String>,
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
                                tx: reply,
                            } => {
                                let res = run_cached_snapshot(
                                    automation.as_ref(),
                                    cache_req.as_ref(),
                                    hwnd,
                                    max_nodes,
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
            50032 => "Window",
            50033 => "Pane",
            _ => "Control",
        }
    }

    unsafe fn run_cached_snapshot(
        auto_opt: Option<&IUIAutomation>,
        req_opt: Option<&IUIAutomationCacheRequest>,
        raw_hwnd: isize,
        max_nodes: usize,
    ) -> Result<UiaSnapshotResult> {
        let started = std::time::Instant::now();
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
            if visited > 350 || elements.len() >= max_nodes {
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
            } else if ctype == 50004 || ctype == 50003 {
                el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                    .ok()
                    .and_then(|vp| vp.CurrentValue().ok())
                    .map(|b| b.to_string().chars().take(120).collect())
                    .unwrap_or_default()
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
                if w >= 6 && h >= 6 && (interactive || !name.is_empty() || !val_str.is_empty()) {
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

            if !is_pw {
                if let Ok(children) = el.GetCachedChildren() {
                    if let Ok(len) = children.Length() {
                        for i in (0..len.min(48)).rev() {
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

    unsafe fn run_uia_pattern_at_rect(
        auto_opt: Option<&IUIAutomation>,
        _hwnd: isize,
        rect: (i32, i32, i32, i32),
        action: &str,
        text: Option<&str>,
    ) -> Result<String> {
        let auto = auto_opt.ok_or_else(|| anyhow!("UIA not initialized"))?;
        let cx = rect.0 + (rect.2 - rect.0) / 2;
        let cy = rect.1 + (rect.3 - rect.1) / 2;
        let pt = windows::Win32::Foundation::POINT { x: cx, y: cy };
        let el = auto.ElementFromPoint(pt)?;
        let is_pw = el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        if is_pw {
            return Err(anyhow!("Refused UIA background action on protected password field"));
        }

        if action == "type_text" || action == "set_text" {
            let txt = text.unwrap_or("");
            if let Ok(vp) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) {
                let b = BSTR::from(txt);
                vp.SetValue(&b)?;
                return Ok("uia_value_pattern".into());
            }
            return Err(anyhow!("No UIA ValuePattern on target element"));
        }

        if let Ok(inv) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
            inv.Invoke()?;
            return Ok("uia_invoke_pattern".into());
        }
        if let Ok(tog) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            tog.Toggle()?;
            return Ok("uia_toggle_pattern".into());
        }
        Err(anyhow!("No background UIA Invoke/Toggle pattern on target"))
    }

    pub fn snapshot_uia_tree_fast(hwnd: isize, max_nodes: usize) -> Result<UiaSnapshotResult> {
        let (tx, rx) = mpsc::channel();
        uia_worker_sender()
            .send(UiaJob::Snapshot {
                hwnd,
                max_nodes: max_nodes.clamp(16, 120),
                tx,
            })
            .map_err(|_| anyhow!("UIA worker channel closed"))?;
        rx.recv_timeout(std::time::Duration::from_millis(600))
            .map_err(|_| anyhow!("UIA snapshot timed out (>600ms)"))?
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

    struct DxgiState {
        _device: ID3D11Device,
        context: ID3D11DeviceContext,
        dupl: IDXGIOutputDuplication,
        staging: Option<(ID3D11Texture2D, u32, u32)>,
        last_rgba: Vec<u8>,
        width: u32,
        height: u32,
    }

    impl DxgiState {
        unsafe fn new() -> Result<Self> {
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
            let output = adapter.EnumOutputs(0)?;
            let output1: IDXGIOutput1 = output.cast()?;
            let dupl = output1.DuplicateOutput(&device)?;
            let desc = dupl.GetDesc();
            let w = desc.ModeDesc.Width.max(1);
            let h = desc.ModeDesc.Height.max(1);
            Ok(Self {
                _device: device,
                context,
                dupl,
                staging: None,
                last_rgba: Vec::with_capacity((w * h * 4) as usize),
                width: w,
                height: h,
            })
        }

        unsafe fn acquire_rgba(&mut self, timeout_ms: u32) -> Result<(&[u8], u32, u32)> {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut res_opt = None;
            match self.dupl.AcquireNextFrame(timeout_ms, &mut info, &mut res_opt) {
                Ok(_) => {
                    let res = res_opt.ok_or_else(|| anyhow!("Missing desktop resource"))?;
                    let tex: ID3D11Texture2D = res.cast()?;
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
                        self._device.CreateTexture2D(&st_desc, None, Some(&mut st_tex))?;
                        self.staging = Some((st_tex.ok_or_else(|| anyhow!("Staging alloc failed"))?, w, h));
                    }

                    let (ref st_tex, _, _) = self.staging.as_ref().unwrap();
                    let src_res: ID3D11Resource = tex.cast()?;
                    let dst_res: ID3D11Resource = st_tex.cast()?;
                    self.context.CopyResource(&dst_res, &src_res);
                    let _ = self.dupl.ReleaseFrame();

                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    self.context.Map(&dst_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
                    let byte_len = (w as usize) * (h as usize) * 4;
                    self.last_rgba.resize(byte_len, 0);
                    let src_base = mapped.pData as *const u8;
                    let row_pitch = mapped.RowPitch as usize;
                    let row_bytes = (w as usize) * 4;
                    for y in 0..(h as usize) {
                        let src_row = std::slice::from_raw_parts(src_base.add(y * row_pitch), row_bytes);
                        let dst_row = &mut self.last_rgba[y * row_bytes..(y + 1) * row_bytes];
                        for (spx, dpx) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                            dpx[0] = spx[2];
                            dpx[1] = spx[1];
                            dpx[2] = spx[0];
                            dpx[3] = 255;
                        }
                    }
                    self.context.Unmap(&dst_res, 0);
                    self.width = w;
                    self.height = h;
                    Ok((&self.last_rgba, w, h))
                }
                Err(e) if e.code().0 == 0x887A0027_u32 as i32 && !self.last_rgba.is_empty() => {
                    Ok((&self.last_rgba, self.width, self.height))
                }
                Err(e) => Err(anyhow!("DXGI AcquireNextFrame failed: {e}")),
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
    }

    impl PersistentNativeCapture {
        pub fn new() -> Self {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let wic = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER).ok();
                let dxgi = DxgiState::new().ok();
                Self { dxgi, wic }
            }
        }

        pub fn try_fast_screen_grab_jpeg(
            &mut self,
            max_width: u32,
            quality: u8,
        ) -> Option<(Vec<u8>, u32, u32, String, u32, u32, usize, NativeCaptureMetrics)> {
            let cap_start = std::time::Instant::now();
            if self.dxgi.is_none() {
                self.dxgi = unsafe { DxgiState::new().ok() };
            }
            let (rgba_clone, w, h) = {
                let dx = self.dxgi.as_mut()?;
                match unsafe { dx.acquire_rgba(8) } {
                    Ok((slice, w, h)) => (slice.to_vec(), w, h),
                    Err(_) => {
                        self.dxgi = None;
                        return None;
                    }
                }
            };
            let capture_ms = cap_start.elapsed().as_millis() as u64;
            let enc_start = std::time::Instant::now();
            if let Some(ref wic) = self.wic {
                if let Ok((url, ow, oh, byte_len)) = unsafe {
                    encode_rgba_wic_jpeg(wic, &rgba_clone, w, h, max_width, (quality as f32) / 100.0)
                } {
                    return Some((
                        rgba_clone,
                        w,
                        h,
                        url,
                        ow,
                        oh,
                        byte_len,
                        NativeCaptureMetrics {
                            capture_ms,
                            encode_ms: enc_start.elapsed().as_millis() as u64,
                            backend: "dxgi_wic".into(),
                        },
                    ));
                }
            }
            None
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

    static TAKEOVER_FLAG: AtomicBool = AtomicBool::new(false);
    static TAKEOVER_AT_MS: AtomicU64 = AtomicU64::new(0);
    static HOOK_ACTIVE_AGENTS: AtomicU64 = AtomicU64::new(0);
    static HOOK_THREAD_ID: AtomicU64 = AtomicU64::new(0);

    unsafe extern "system" fn mouse_ll_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let msg = wparam.0 as u32;
            if info.dwExtraInfo != SKYDIVE_INPUT_EVENT_TAG
                && (msg == WM_MOUSEMOVE || msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN)
                && HOOK_ACTIVE_AGENTS.load(Ordering::Relaxed) > 0
            {
                TAKEOVER_FLAG.store(true, Ordering::SeqCst);
                TAKEOVER_AT_MS.store(now_epoch_ms_u64(), Ordering::Relaxed);
            }
        }
        CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam)
    }

    unsafe extern "system" fn kb_ll_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if info.dwExtraInfo != SKYDIVE_INPUT_EVENT_TAG
                && (wparam.0 as u32) == WM_KEYDOWN
                && HOOK_ACTIVE_AGENTS.load(Ordering::Relaxed) > 0
            {
                TAKEOVER_FLAG.store(true, Ordering::SeqCst);
                TAKEOVER_AT_MS.store(now_epoch_ms_u64(), Ordering::Relaxed);
            }
        }
        CallNextHookEx(Some(HHOOK::default()), code, wparam, lparam)
    }

    pub fn set_takeover_watch_enabled(enabled: bool) {
        if enabled {
            TAKEOVER_FLAG.store(false, Ordering::SeqCst);
            let prev = HOOK_ACTIVE_AGENTS.fetch_add(1, Ordering::SeqCst);
            if prev == 0 && HOOK_THREAD_ID.load(Ordering::Relaxed) == 0 {
                std::thread::Builder::new()
                    .name("skydive-ll-hooks".into())
                    .spawn(|| unsafe {
                        let tid = windows_sys::Win32::System::Threading::GetCurrentThreadId();
                        HOOK_THREAD_ID.store(tid as u64, Ordering::SeqCst);
                        let mh = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_ll_proc), None, 0).ok();
                        let kh = SetWindowsHookExW(WH_KEYBOARD_LL, Some(kb_ll_proc), None, 0).ok();
                        let mut msg = MSG::default();
                        while GetMessageW(&mut msg, Some(HWND::default()), 0, 0).as_bool() {
                            if msg.message == WM_QUIT {
                                break;
                            }
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                        if let Some(h) = mh {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        if let Some(h) = kh {
                            let _ = UnhookWindowsHookEx(h);
                        }
                        HOOK_THREAD_ID.store(0, Ordering::SeqCst);
                    })
                    .ok();
            }
        } else {
            let prev = HOOK_ACTIVE_AGENTS.load(Ordering::SeqCst);
            if prev > 0 {
                let rem = HOOK_ACTIVE_AGENTS.fetch_sub(1, Ordering::SeqCst) - 1;
                if rem == 0 {
                    let tid = HOOK_THREAD_ID.load(Ordering::SeqCst) as u32;
                    if tid != 0 {
                        unsafe {
                            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                        }
                    }
                }
            }
        }
    }

    pub fn poll_ll_takeover_triggered() -> bool {
        TAKEOVER_FLAG.load(Ordering::Acquire)
    }

    pub fn clear_ll_takeover() {
        TAKEOVER_FLAG.store(false, Ordering::SeqCst);
    }
}

#[cfg(windows)]
pub use win_impl::{
    clear_ll_takeover, poll_ll_takeover_triggered, set_takeover_watch_enabled,
    snapshot_uia_tree_fast, try_uia_background_invoke, PersistentNativeCapture,
};

#[cfg(not(windows))]
pub struct PersistentNativeCapture;

#[cfg(not(windows))]
impl PersistentNativeCapture {
    pub fn new() -> Self {
        Self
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

pub fn lookup_uia_ref<'a>(elements: &'a [UiaElementRef], ref_id: &str) -> Option<&'a UiaElementRef> {
    let norm = ref_id.trim();
    elements.iter().find(|e| e.ref_id.eq_ignore_ascii_case(norm))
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
        ];
        let found = lookup_uia_ref(&els, "@e1").unwrap();
        assert_eq!(found.center_x, 140);
        assert_eq!(found.center_y, 70);
        assert!(lookup_uia_ref(&els, "@e99").is_none());
    }
}
