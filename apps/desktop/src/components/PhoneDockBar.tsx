import React, { useState } from 'react';
import {
  BatteryCharging,
  BatteryMedium,
  CheckCircle2,
  Download,
  Flashlight,
  Link2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wifi,
  X,
} from 'lucide-react';
import type { PhoneDeviceInfo, PhoneStatusSnapshot, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

interface Props {
  client: RuntimeApiClient | null;
  status: PhoneStatusSnapshot | null;
  onStatusChange: (next: PhoneStatusSnapshot) => void;
  onScreenCaptured?: (dataUrl: string, summary: string) => void;
  onClose: () => void;
}

export const PhoneDockBar: React.FC<Props> = ({
  client,
  status,
  onStatusChange,
  onScreenCaptured,
  onClose,
}) => {
  const { t } = useI18n();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showPairDrawer, setShowPairDrawer] = useState(false);

  const [wifiIp, setWifiIp] = useState('');
  const [wifiPin, setWifiPin] = useState('');
  const [adbPairHost, setAdbPairHost] = useState('');
  const [adbPairCode, setAdbPairCode] = useState('');

  const refresh = async () => {
    if (!client) return;
    setBusyAction('refresh');
    try {
      const next = await client.getPhoneStatus();
      onStatusChange(next);
      setNotice(null);
    } catch (err: any) {
      setNotice(err?.message || 'Phone refresh failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallAdb = async () => {
    if (!client) return;
    setBusyAction('adb');
    setNotice(t('phone.installingAdb'));
    try {
      const res = await client.installAdb();
      if (res?.status) onStatusChange(res.status);
      setNotice(`ADB ready: ${res.adb_path}`);
    } catch (err: any) {
      setNotice(err?.message || 'ADB install failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleAutoInstall = async (enabled: boolean) => {
    if (!client) return;
    try {
      const res = await client.updatePhoneSettings(enabled);
      if (res?.status) onStatusChange(res.status);
    } catch (err: any) {
      setNotice(err?.message || 'Failed updating setting');
    }
  };

  const handleInstallApk = async (dev?: PhoneDeviceInfo) => {
    if (!client) return;
    setBusyAction(`apk:${dev?.id || 'usb'}`);
    setNotice(t('phone.installingApk'));
    try {
      const res = await client.installPhoneApk(dev?.serial || undefined, true);
      if (res?.status) onStatusChange(res.status);
      setNotice(`Companion APK installed on ${res?.serial || 'Android phone'}`);
    } catch (err: any) {
      setNotice(err?.message || 'APK install failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSetupAccessibility = async (dev: PhoneDeviceInfo) => {
    if (!client || !dev.serial) return;
    setBusyAction(`acc:${dev.id}`);
    try {
      const res = await client.setupPhoneAccessibility(dev.serial, true);
      if (res?.status) onStatusChange(res.status);
      setNotice(`Accessibility enabled on ${dev.name}`);
    } catch (err: any) {
      setNotice(err?.message || 'Accessibility setup failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleTorch = async (dev: PhoneDeviceInfo) => {
    if (!client) return;
    setBusyAction(`torch:${dev.id}`);
    try {
      const nextOn = !(dev.torch_on ?? false);
      const res = await client.runPhoneAction({
        op: 'device_control',
        device_id: dev.id,
        action: 'torch',
        enabled: nextOn,
      });
      await refresh();
      setNotice(`Flashlight ${res?.torch_on ? 'ON' : 'OFF'} (${dev.name})`);
    } catch (err: any) {
      setNotice(err?.message || 'Flashlight failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCaptureScreen = async (dev: PhoneDeviceInfo) => {
    if (!client) return;
    setBusyAction(`screen:${dev.id}`);
    try {
      const res = await client.runPhoneAction({ op: 'screen', device_id: dev.id });
      const count = Array.isArray(res?.ui_refs) ? res.ui_refs.length : 0;
      if (typeof res?.screenshot_data_url === 'string' && res.screenshot_data_url.startsWith('data:image/')) {
        onScreenCaptured?.(res.screenshot_data_url, `${dev.name} screen (${count} refs)`);
      }
      setNotice(`Captured ${dev.name} screen (${count} interactive UI refs)`);
    } catch (err: any) {
      setNotice(err?.message || 'Phone screen capture failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePairWifi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !wifiIp.trim() || !wifiPin.trim()) return;
    setBusyAction('wifi-pair');
    try {
      const res = await client.pairWifiPhone(wifiIp.trim(), wifiPin.trim());
      await refresh();
      setShowPairDrawer(false);
      setWifiPin('');
      setNotice(`Paired via Wi-Fi LAN: ${res?.device?.name || wifiIp}`);
    } catch (err: any) {
      setNotice(err?.message || 'Wi-Fi pairing failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePairWirelessAdb = async () => {
    if (!client || !adbPairHost.trim()) return;
    setBusyAction('adb-wireless');
    try {
      if (adbPairCode.trim()) {
        await client.pairWirelessAdb(adbPairHost.trim(), adbPairCode.trim());
        setNotice(`Wireless ADB paired at ${adbPairHost}. Now enter the Debugging IP:port & Connect.`);
      } else {
        await client.connectWirelessAdb(adbPairHost.trim());
        await refresh();
        setNotice(`Connected Wireless ADB at ${adbPairHost}`);
      }
    } catch (err: any) {
      setNotice(err?.message || 'Wireless ADB failed');
    } finally {
      setBusyAction(null);
    }
  };

  const devices = status?.devices || [];

  return (
    <div className="phone-dock-card" data-testid="phone-dock-bar" role="region" aria-label={t('phone.dockTitle')}>
      <div className="phone-dock-header">
        <div className="phone-dock-title-group">
          <Smartphone size={14} color="var(--accent-blue)" />
          <strong>{t('phone.dockTitle')}</strong>
          <span className={`badge ${status?.adb_installed ? 'ok' : ''}`} data-testid="phone-adb-badge">
            {status?.adb_installed ? t('phone.adbReady') : t('phone.adbMissing')}
          </span>
          {!status?.adb_installed && (
            <button
              type="button"
              className="pill-btn primary"
              style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
              disabled={busyAction !== null}
              data-testid="phone-install-adb-btn"
              onClick={() => void handleInstallAdb()}
            >
              <Download size={11} /> {t('phone.installAdb')}
            </button>
          )}
        </div>

        <div className="phone-dock-actions">
          <label className="phone-auto-install-toggle">
            <input
              type="checkbox"
              checked={Boolean(status?.auto_install_apk)}
              onChange={(e) => void handleToggleAutoInstall(e.target.checked)}
            />
            <span>{t('phone.autoInstallUsb')}</span>
          </label>
          <button
            type="button"
            className={`pill-btn ${showPairDrawer ? 'primary' : ''}`}
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            data-testid="phone-pair-toggle-btn"
            onClick={() => setShowPairDrawer((v) => !v)}
          >
            <Wifi size={11} /> {t('phone.pairWifiBtn')}
          </button>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busyAction !== null}
            data-testid="phone-refresh-btn"
            onClick={() => void refresh()}
            title="Refresh USB / Wi-Fi / Cloud phone connections"
          >
            <RefreshCw size={11} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            aria-label="Close Phone Dock"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {devices.length === 0 ? (
        <div className="phone-dock-empty" data-testid="phone-dock-empty">
          <span>{t('phone.emptyHint')}</span>
        </div>
      ) : (
        <div className="phone-device-list">
          {devices.map((dev) => (
            <div key={dev.id} className="phone-device-row" data-testid={`phone-device-${dev.id}`}>
              <div className="phone-device-meta">
                <strong>{dev.name}</strong>
                {dev.android_version && <span className="badge">Android {dev.android_version}</span>}
                <span className={`badge ${dev.preferred_transport !== 'offline' ? 'blue' : ''}`}>
                  {dev.preferred_transport === 'usb_adb'
                    ? 'USB ADB'
                    : dev.preferred_transport === 'wifi_lan'
                      ? 'Wi-Fi LAN'
                      : dev.preferred_transport === 'cloud_relay'
                        ? 'Cloud Relay'
                        : dev.adb_state || 'Offline'}
                </span>
                {typeof dev.battery_pct === 'number' && (
                  <span className="badge num-tabular">
                    {dev.charging ? <BatteryCharging size={11} /> : <BatteryMedium size={11} />}
                    {dev.battery_pct}%
                  </span>
                )}
                {dev.accessibility_enabled ? (
                  <span className="badge ok">
                    <CheckCircle2 size={11} /> Accessibility
                  </span>
                ) : (
                  dev.serial &&
                  dev.adb_state === 'device' && (
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ minHeight: 22, padding: '0 7px', fontSize: 11 }}
                      disabled={busyAction !== null}
                      onClick={() => void handleSetupAccessibility(dev)}
                    >
                      <ShieldCheck size={11} /> {t('phone.enableAccessibility')}
                    </button>
                  )
                )}
              </div>

              <div className="phone-device-controls">
                {!dev.companion_installed && dev.adb_state === 'device' && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                    disabled={busyAction !== null}
                    data-testid={`phone-install-apk-${dev.id}`}
                    onClick={() => void handleInstallApk(dev)}
                  >
                    <Download size={11} /> {t('phone.installApk')}
                  </button>
                )}
                <button
                  type="button"
                  className={`pill-btn ${dev.torch_on ? 'primary' : ''}`}
                  style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                  disabled={busyAction !== null || dev.preferred_transport === 'offline'}
                  onClick={() => void handleToggleTorch(dev)}
                >
                  <Flashlight size={11} /> {t('phone.torch')}
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                  disabled={busyAction !== null || dev.preferred_transport === 'offline'}
                  onClick={() => void handleCaptureScreen(dev)}
                >
                  <Link2 size={11} /> {t('phone.screen')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {showPairDrawer && (
        <div className="phone-pair-drawer" data-testid="phone-pair-drawer">
          <form className="phone-pair-row" onSubmit={(e) => void handlePairWifi(e)}>
            <input
              type="text"
              className="phone-pair-input"
              placeholder="Phone Wi-Fi IP (e.g. 192.168.1.42)"
              value={wifiIp}
              onChange={(e) => setWifiIp(e.target.value)}
            />
            <input
              type="text"
              className="phone-pair-input short"
              placeholder="6-digit PIN"
              value={wifiPin}
              onChange={(e) => setWifiPin(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn primary"
              style={{ minHeight: 26, padding: '0 10px', fontSize: 11 }}
              disabled={busyAction !== null}
            >
              {t('phone.pairWifiSubmit')}
            </button>
          </form>

          <div className="phone-pair-row">
            <input
              type="text"
              className="phone-pair-input"
              placeholder="Wireless ADB IP:Port (e.g. 192.168.1.42:37891)"
              value={adbPairHost}
              onChange={(e) => setAdbPairHost(e.target.value)}
            />
            <input
              type="text"
              className="phone-pair-input short"
              placeholder="ADB Pair Code"
              value={adbPairCode}
              onChange={(e) => setAdbPairCode(e.target.value)}
            />
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 26, padding: '0 10px', fontSize: 11 }}
              disabled={busyAction !== null}
              onClick={() => void handlePairWirelessAdb()}
            >
              {adbPairCode.trim() ? 'Pair ADB' : 'Connect ADB'}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className="phone-dock-notice" role="status">
          {notice}
        </div>
      )}
    </div>
  );
};
