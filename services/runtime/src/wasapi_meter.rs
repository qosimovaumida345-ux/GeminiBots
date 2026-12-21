//! Windows WASAPI render endpoint peak audio meter for DeepDive echo/barge-in awareness.

/// Reads the current default render (speaker) endpoint peak amplitude normalized to `0.0..=1.0`.
/// Returns `0.0` safely on any error, headless system without audio devices, or non-Windows OS.
pub fn read_system_audio_peak() -> f32 {
    #[cfg(windows)]
    {
        return win32::read_peak_inner().unwrap_or(0.0);
    }
    #[cfg(not(windows))]
    {
        0.0
    }
}

#[cfg(windows)]
mod win32 {
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    struct ComGuard {
        should_uninit: bool,
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    pub(super) fn read_peak_inner() -> Option<f32> {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _com_guard = if hr == S_OK || hr == S_FALSE {
                ComGuard {
                    should_uninit: true,
                }
            } else if hr == RPC_E_CHANGED_MODE {
                // Caller already initialized a foreign COM apartment; never uninitialize it.
                ComGuard {
                    should_uninit: false,
                }
            } else {
                return None;
            };

            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .ok()?;
            let meter: IAudioMeterInformation = device.Activate(CLSCTX_ALL, None).ok()?;
            let peak = meter.GetPeakValue().ok()?;
            if peak.is_finite() {
                Some(peak.clamp(0.0, 1.0))
            } else {
                Some(0.0)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_system_audio_peak_returns_finite_unit_range() {
        let peak = read_system_audio_peak();
        assert!(peak.is_finite(), "peak must be finite, got {peak}");
        assert!(
            (0.0..=1.0).contains(&peak),
            "peak must be within 0.0..=1.0, got {peak}"
        );
    }
}
