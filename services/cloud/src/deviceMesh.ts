import crypto from 'node:crypto';
import type { DbAdapter } from './db.js';

export type MeshDeviceType = 'desktop' | 'android';

export interface UserDeviceRecord {
  id: string;
  user_id: string;
  device_type: MeshDeviceType;
  name: string;
  model: string | null;
  app_version: string | null;
  local_ip: string | null;
  lan_port: number | null;
  telemetry: Record<string, any>;
  status: string;
  online: boolean;
  last_seen_at: string;
  created_at: string;
}

export interface DeviceCommandRecord {
  id: string;
  user_id: string;
  from_device_id: string | null;
  to_device_id: string;
  command_type: string;
  payload: Record<string, any>;
  status: 'pending' | 'running' | 'completed' | 'failed';
  result: Record<string, any> | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface DeviceStreamSubscriber {
  writeChunk: (chunk: string) => void;
  endResponse: () => void;
  heartbeatTimer: NodeJS.Timeout;
}

function parseJsonObject(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function toIsoString(val: any): string {
  if (val instanceof Date) return val.toISOString();
  const s = String(val || '').trim();
  return s || new Date().toISOString();
}

function mapDeviceRow(row: any, onlineThresholdMs = 120_000): UserDeviceRecord {
  const lastSeen = toIsoString(row.last_seen_at);
  const ageMs = Math.max(0, Date.now() - Date.parse(lastSeen));
  const status = String(row.status || 'online');
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    device_type: String(row.device_type) === 'android' ? 'android' : 'desktop',
    name: String(row.name || 'Device'),
    model: row.model != null ? String(row.model) : null,
    app_version: row.app_version != null ? String(row.app_version) : null,
    local_ip: row.local_ip != null ? String(row.local_ip) : null,
    lan_port: row.lan_port != null && Number.isFinite(Number(row.lan_port)) ? Number(row.lan_port) : null,
    telemetry: parseJsonObject(row.telemetry_json),
    status,
    online: status !== 'offline' && Number.isFinite(ageMs) && ageMs <= onlineThresholdMs,
    last_seen_at: lastSeen,
    created_at: toIsoString(row.created_at),
  };
}

function mapCommandRow(row: any): DeviceCommandRecord {
  const st = String(row.status || 'pending');
  const status: DeviceCommandRecord['status'] =
    st === 'running' || st === 'completed' || st === 'failed' ? st : 'pending';
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    from_device_id: row.from_device_id != null ? String(row.from_device_id) : null,
    to_device_id: String(row.to_device_id),
    command_type: String(row.command_type),
    payload: parseJsonObject(row.payload_json),
    status,
    result: row.result_json != null ? parseJsonObject(row.result_json) : null,
    error_message: row.error_message != null ? String(row.error_message) : null,
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    expires_at: toIsoString(row.expires_at),
  };
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * Coordinates cross-device registration, telemetry heartbeats, SSE command push,
 * and strict per-user tenant isolation between Windows Desktop and Android Companion APKs.
 */
export class DeviceMeshService {
  private readonly subscribers = new Map<string, Set<DeviceStreamSubscriber>>();
  private readonly commandWaiters = new Map<string, Set<(cmd: DeviceCommandRecord) => void>>();
  private lastPruneAtMs = 0;

  constructor(private readonly db: DbAdapter) {}

  private streamKey(userId: string, deviceId: string): string {
    return `${userId}:${deviceId}`;
  }

  private async maybePruneExpiredCommands(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastPruneAtMs < 300_000) return;
    this.lastPruneAtMs = nowMs;
    const nowIso = new Date(nowMs).toISOString();
    await this.db
      .query('DELETE FROM device_commands WHERE expires_at < $1', [nowIso])
      .catch(() => {});
  }

  async registerDevice(
    userId: string,
    input: {
      id?: string;
      device_type: MeshDeviceType;
      name: string;
      model?: string | null;
      app_version?: string | null;
      local_ip?: string | null;
      lan_port?: number | null;
      telemetry?: Record<string, any>;
    },
  ): Promise<UserDeviceRecord> {
    await this.maybePruneExpiredCommands();
    const deviceId =
      (input.id || '').trim() ||
      `dev_${input.device_type === 'android' ? 'and' : 'pc'}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const telemetryJson = JSON.stringify(input.telemetry || {});

    const existing = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM user_devices WHERE id = $1 LIMIT 1',
      [deviceId],
    );
    if (existing.rows.length > 0) {
      if (String(existing.rows[0].user_id) !== userId) {
        throw httpError(403, 'Forbidden: device belongs to another account');
      }
      await this.db.query(
        `UPDATE user_devices
         SET device_type = $1, name = $2, model = $3, app_version = $4,
             local_ip = $5, lan_port = $6, telemetry_json = $7::jsonb,
             status = 'online', last_seen_at = $8
         WHERE id = $9 AND user_id = $10`,
        [
          input.device_type,
          input.name,
          input.model ?? null,
          input.app_version ?? null,
          input.local_ip ?? null,
          input.lan_port ?? null,
          telemetryJson,
          nowIso,
          deviceId,
          userId,
        ],
      );
    } else {
      await this.db.query(
        `INSERT INTO user_devices(
           id, user_id, device_type, name, model, app_version, local_ip, lan_port,
           telemetry_json, status, last_seen_at, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'online',$10,$11)`,
        [
          deviceId,
          userId,
          input.device_type,
          input.name,
          input.model ?? null,
          input.app_version ?? null,
          input.local_ip ?? null,
          input.lan_port ?? null,
          telemetryJson,
          nowIso,
          nowIso,
        ],
      );
    }

    const row = await this.db.query('SELECT * FROM user_devices WHERE id = $1 AND user_id = $2 LIMIT 1', [
      deviceId,
      userId,
    ]);
    return mapDeviceRow(row.rows[0]);
  }

  async heartbeatDevice(
    userId: string,
    deviceId: string,
    input: {
      app_version?: string | null;
      local_ip?: string | null;
      lan_port?: number | null;
      status?: string | null;
      telemetry?: Record<string, any>;
    },
  ): Promise<UserDeviceRecord> {
    const dev = await this.assertOwnedDevice(userId, deviceId);
    const mergedTelemetry = { ...dev.telemetry, ...(input.telemetry || {}) };
    const nextStatus = (input.status || 'online').trim() || 'online';
    const nowIso = new Date().toISOString();

    await this.db.query(
      `UPDATE user_devices
       SET app_version = COALESCE($1, app_version),
           local_ip = COALESCE($2, local_ip),
           lan_port = COALESCE($3, lan_port),
           telemetry_json = $4::jsonb,
           status = $5,
           last_seen_at = $6
       WHERE id = $7 AND user_id = $8`,
      [
        input.app_version ?? null,
        input.local_ip ?? null,
        input.lan_port ?? null,
        JSON.stringify(mergedTelemetry),
        nextStatus,
        nowIso,
        deviceId,
        userId,
      ],
    );

    const updated = await this.db.query(
      'SELECT * FROM user_devices WHERE id = $1 AND user_id = $2 LIMIT 1',
      [deviceId, userId],
    );
    return mapDeviceRow(updated.rows[0]);
  }

  async assertOwnedDevice(userId: string, deviceId: string): Promise<UserDeviceRecord> {
    const res = await this.db.query('SELECT * FROM user_devices WHERE id = $1 LIMIT 1', [deviceId]);
    if (res.rows.length === 0) {
      throw httpError(404, 'Device not found');
    }
    const row = res.rows[0];
    if (String(row.user_id) !== userId) {
      throw httpError(403, 'Forbidden: device belongs to another account');
    }
    return mapDeviceRow(row);
  }

  async listUserDevices(userId: string): Promise<UserDeviceRecord[]> {
    const res = await this.db.query(
      'SELECT * FROM user_devices WHERE user_id = $1 ORDER BY last_seen_at DESC',
      [userId],
    );
    return res.rows.map((r) => mapDeviceRow(r));
  }

  async listPendingCommands(userId: string, deviceId: string): Promise<DeviceCommandRecord[]> {
    await this.assertOwnedDevice(userId, deviceId);
    const res = await this.db.query(
      `SELECT * FROM device_commands
       WHERE user_id = $1 AND to_device_id = $2 AND status IN ('pending', 'running')
       ORDER BY created_at ASC
       LIMIT 50`,
      [userId, deviceId],
    );
    return res.rows.map(mapCommandRow);
  }

  async enqueueCommand(
    userId: string,
    toDeviceId: string,
    input: {
      from_device_id?: string | null;
      command_type: string;
      payload?: Record<string, any>;
      wait_ms?: number;
    },
  ): Promise<{ command: DeviceCommandRecord; waited_completed: boolean }> {
    await this.maybePruneExpiredCommands();
    await this.assertOwnedDevice(userId, toDeviceId);
    if (input.from_device_id) {
      const fromRes = await this.db.query<{ user_id: string }>(
        'SELECT user_id FROM user_devices WHERE id = $1 LIMIT 1',
        [input.from_device_id],
      );
      if (fromRes.rows.length > 0 && String(fromRes.rows[0].user_id) !== userId) {
        throw httpError(403, 'Forbidden: source device belongs to another account');
      }
    }

    const cmdId = `dcmd_${crypto.randomUUID().replace(/-/g, '')}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + 24 * 3600_000).toISOString();

    await this.db.query(
      `INSERT INTO device_commands(
         id, user_id, from_device_id, to_device_id, command_type,
         payload_json, status, created_at, updated_at, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending',$7,$8,$9)`,
      [
        cmdId,
        userId,
        input.from_device_id ?? null,
        toDeviceId,
        input.command_type,
        JSON.stringify(input.payload || {}),
        nowIso,
        nowIso,
        expiresIso,
      ],
    );

    const inserted = await this.db.query('SELECT * FROM device_commands WHERE id = $1 LIMIT 1', [
      cmdId,
    ]);
    const cmd = mapCommandRow(inserted.rows[0]);
    this.broadcastCommand(userId, toDeviceId, cmd);

    const waitMs = Math.min(25_000, Math.max(0, Number(input.wait_ms || 0)));
    if (waitMs <= 0) {
      return { command: cmd, waited_completed: false };
    }

    const resolved = await new Promise<DeviceCommandRecord | null>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const finish = (val: DeviceCommandRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.commandWaiters.get(cmdId);
        if (set) {
          set.delete(cb);
          if (set.size === 0) this.commandWaiters.delete(cmdId);
        }
        resolve(val);
      };
      const cb = (updatedCmd: DeviceCommandRecord) => {
        if (updatedCmd.status === 'completed' || updatedCmd.status === 'failed') {
          finish(updatedCmd);
        }
      };
      let set = this.commandWaiters.get(cmdId);
      if (!set) {
        set = new Set();
        this.commandWaiters.set(cmdId, set);
      }
      set.add(cb);
      timer = setTimeout(() => finish(null), waitMs);
    });

    if (resolved) {
      return { command: resolved, waited_completed: true };
    }
    const latest = await this.getCommand(userId, cmdId);
    return {
      command: latest,
      waited_completed: latest.status === 'completed' || latest.status === 'failed',
    };
  }

  async getCommand(userId: string, cmdId: string): Promise<DeviceCommandRecord> {
    const res = await this.db.query('SELECT * FROM device_commands WHERE id = $1 LIMIT 1', [cmdId]);
    if (res.rows.length === 0) {
      throw httpError(404, 'Device command not found');
    }
    const row = res.rows[0];
    if (String(row.user_id) !== userId) {
      throw httpError(403, 'Forbidden: command belongs to another account');
    }
    return mapCommandRow(row);
  }

  async submitCommandResult(
    userId: string,
    cmdId: string,
    input: {
      status: 'running' | 'completed' | 'failed';
      result?: Record<string, any> | null;
      error_message?: string | null;
    },
  ): Promise<DeviceCommandRecord> {
    const existing = await this.getCommand(userId, cmdId);
    const nowIso = new Date().toISOString();
    const nextResult =
      input.result !== undefined && input.result !== null
        ? JSON.stringify(input.result)
        : existing.result !== null
          ? JSON.stringify(existing.result)
          : null;
    await this.db.query(
      `UPDATE device_commands
       SET status = $1,
           result_json = $2::jsonb,
           error_message = COALESCE($3, error_message),
           updated_at = $4
       WHERE id = $5 AND user_id = $6`,
      [input.status, nextResult, input.error_message ?? null, nowIso, cmdId, userId],
    );

    const updated = await this.getCommand(userId, cmdId);
    const waiters = this.commandWaiters.get(cmdId);
    if (waiters && (updated.status === 'completed' || updated.status === 'failed')) {
      for (const cb of Array.from(waiters)) {
        cb(updated);
      }
    }
    return updated;
  }

  private broadcastCommand(userId: string, deviceId: string, cmd: DeviceCommandRecord): void {
    const key = this.streamKey(userId, deviceId);
    const subs = this.subscribers.get(key);
    if (!subs || subs.size === 0) return;
    const chunk = `id: ${cmd.id}\nevent: device_command\ndata: ${JSON.stringify(cmd)}\n\n`;
    for (const sub of Array.from(subs)) {
      try {
        sub.writeChunk(chunk);
      } catch {
        // Ignore broken sockets; close listener handles cleanup.
      }
    }
  }

  async subscribeDeviceStream(params: {
    userId: string;
    deviceId: string;
    writeChunk: (chunk: string) => void;
    endResponse: () => void;
    onCloseRegister: (cb: () => void) => void;
  }): Promise<void> {
    const key = this.streamKey(params.userId, params.deviceId);
    const pending = await this.listPendingCommands(params.userId, params.deviceId);

    const heartbeatTimer = setInterval(() => {
      try {
        params.writeChunk(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 20_000);

    const sub: DeviceStreamSubscriber = {
      writeChunk: params.writeChunk,
      endResponse: params.endResponse,
      heartbeatTimer,
    };

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      const set = this.subscribers.get(key);
      if (set) {
        set.delete(sub);
        if (set.size === 0) this.subscribers.delete(key);
      }
    };

    params.onCloseRegister(cleanup);

    let set = this.subscribers.get(key);
    if (!set) {
      set = new Set();
      this.subscribers.set(key, set);
    }
    set.add(sub);

    params.writeChunk(`event: ready\ndata: ${JSON.stringify({ ok: true, device_id: params.deviceId })}\n\n`);
    for (const cmd of pending) {
      params.writeChunk(`id: ${cmd.id}\nevent: device_command\ndata: ${JSON.stringify(cmd)}\n\n`);
    }
  }

  async shutdownAll(): Promise<void> {
    for (const set of this.subscribers.values()) {
      for (const sub of Array.from(set)) {
        clearInterval(sub.heartbeatTimer);
        try {
          sub.endResponse();
        } catch {}
      }
    }
    this.subscribers.clear();
    this.commandWaiters.clear();
  }
}
