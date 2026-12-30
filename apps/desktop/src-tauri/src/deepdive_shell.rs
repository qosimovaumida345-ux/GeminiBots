//! Per-window shell identity. Never change the process AppID or the Studio icon.
use tauri::{AppHandle, Manager, WebviewWindow};
use windows::Win32::{
    Storage::EnhancedStorage::PKEY_AppUserModel_ID,
    System::{
        Com::StructuredStorage::{PropVariantChangeType, PROPVARIANT, PVCHF_DEFAULT},
        Variant::VT_LPWSTR,
    },
    UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0},
    System::Threading::{CreateEventW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE},
    UI::WindowsAndMessaging::{
        CreateIconFromResourceEx, DestroyIcon, SendMessageW, HICON, ICON_BIG, WM_SETICON,
    },
};

pub const APP_ID: &str = "uz.geminibots.studio.DeepDive";
const OPEN_EVENT: &str = "Local\\uz.geminibots.studio.DeepDive.Open";
const PNG: &[u8] = include_bytes!("../icons/deepdive.png");

// Tao owns the small icon. Retain the separate Alt+Tab icon until app teardown.
struct TaskbarIcon(isize);
impl Drop for TaskbarIcon {
    fn drop(&mut self) {
        unsafe { DestroyIcon(self.0 as HICON); }
    }
}

pub fn configure(win: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let hwnd = win.hwnd()?;
    // SAFETY: the hidden window is alive and we are on its STA. The PNG is
    // static and CreateIconFromResourceEx receives the exact resource length.
    unsafe {
        let handle = match win.try_state::<TaskbarIcon>() {
            Some(icon) => icon.0,
            None => {
                let hicon = CreateIconFromResourceEx(PNG.as_ptr(), PNG.len() as u32, 1, 0x30000, 0, 0, 0);
                if hicon.is_null() { return Err(std::io::Error::last_os_error().into()); }
                let owned = TaskbarIcon(hicon as isize);
                let value = owned.0;
                if !win.manage(owned) { return Err("DeepDive icon ownership conflict".into()); }
                value
            }
        };
        SendMessageW(hwnd.0, WM_SETICON, ICON_BIG as usize, handle);
        let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd)?;
        // From<&str> creates VT_BSTR. The window property store requires the
        // canonical VT_LPWSTR to expose the ID to Explorer and other processes.
        let mut id = PROPVARIANT::default();
        PropVariantChangeType(&mut id, &PROPVARIANT::from(APP_ID), PVCHF_DEFAULT, VT_LPWSTR)?;
        store.SetValue(&PKEY_AppUserModel_ID, &id)?;
        store.Commit()?;
    }
    Ok(())
}

// A shortcut can only reveal the consent surface. It cannot submit a request.
pub fn forward_shortcut() -> bool {
    let name: Vec<_> = OPEN_EVENT.encode_utf16().chain([0]).collect();
    unsafe {
        let event = OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr());
        if event.is_null() { return false; }
        let signaled = SetEvent(event) != 0;
        CloseHandle(event);
        signaled
    }
}

pub fn listen_for_shortcut(app: AppHandle) {
    let name: Vec<_> = OPEN_EVENT.encode_utf16().chain([0]).collect();
    let event = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
    if event.is_null() { eprintln!("DeepDive shortcut event unavailable"); return; }
    let handle = event as usize;
    std::thread::spawn(move || {
        let event = handle as HANDLE;
        let state = app.state::<std::sync::Arc<super::RuntimeConnection>>();
        while !state.quitting.load(std::sync::atomic::Ordering::SeqCst) {
            match unsafe { WaitForSingleObject(event, 1000) } {
                WAIT_OBJECT_0 => {
                    if !super::DEEPDIVE_USER_VISIBLE.load(std::sync::atomic::Ordering::SeqCst) {
                        let _ = super::ensure_and_show_skydive_window(&app);
                    } else if let Some(win) = app.get_webview_window(super::SKYDIVE_WINDOW_LABEL) {
                        let _ = win.unminimize();
                    }
                }
                windows_sys::Win32::Foundation::WAIT_TIMEOUT => continue,
                _ => break,
            }
        }
        unsafe { CloseHandle(event); }
    });
}
