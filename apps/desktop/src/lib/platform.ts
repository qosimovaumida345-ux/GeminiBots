export interface PlatformCapabilities {
  platform: 'android' | 'desktop' | 'web';
  isAndroidWebView: boolean;
  isTauriDesktop: boolean;
  hasLocalDesktopCua: boolean;
  hasWorkspaceTools: boolean;
  hasSnowfall: boolean;
  hasNativeSpeechRecognizer: boolean;
  hasQrScanner: boolean;
  hasMeshRemoteControl: boolean;
}

interface NativeBridgeWindow {
  GeminiMinisAndroid?: {
    openQrScanner?: () => void;
    startVoiceRecognition?: (locale?: string) => void;
    stopVoiceRecognition?: () => void;
    startSpeechRecognition?: (locale?: string) => void;
    stopSpeechRecognition?: () => void;
    [key: string]: unknown;
  };
  GeminiMinisNative?: {
    openQrScanner?: () => void;
    startVoiceRecognition?: (locale?: string) => void;
    stopVoiceRecognition?: () => void;
    startSpeechRecognition?: (locale?: string) => void;
    stopSpeechRecognition?: () => void;
    [key: string]: unknown;
  };
  __TAURI_INTERNALS__?: unknown;
  __TAURI__?: unknown;
}

function getBridgeWindow(): NativeBridgeWindow | null {
  if (typeof window === 'undefined') return null;
  return window as unknown as NativeBridgeWindow;
}

export function isAndroidWebView(): boolean {
  const win = getBridgeWindow();
  if (!win) return false;
  return Boolean(win.GeminiMinisAndroid || win.GeminiMinisNative);
}

export function isTauriDesktop(): boolean {
  const win = getBridgeWindow();
  if (!win) return false;
  return Boolean(win.__TAURI_INTERNALS__ || win.__TAURI__);
}

export function getPlatformCapabilities(): PlatformCapabilities {
  const android = isAndroidWebView();
  const desktop = !android && isTauriDesktop();
  const win = getBridgeWindow();
  const bridge = win?.GeminiMinisAndroid || win?.GeminiMinisNative;
  const hasNativeSpeechRecognizer = Boolean(
    android &&
      (typeof bridge?.startVoiceRecognition === 'function' ||
        typeof bridge?.startSpeechRecognition === 'function'),
  );
  const hasQrScanner = Boolean(android && typeof bridge?.openQrScanner === 'function');

  return {
    platform: android ? 'android' : desktop ? 'desktop' : 'web',
    isAndroidWebView: android,
    isTauriDesktop: desktop,
    hasLocalDesktopCua: !android,
    hasWorkspaceTools: !android,
    hasSnowfall: !android,
    hasNativeSpeechRecognizer,
    hasQrScanner,
    hasMeshRemoteControl: true,
  };
}
