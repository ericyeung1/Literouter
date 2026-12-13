import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { SecurityEvent } from './observability.ts';
import type {
  AuditEvent,
  GatewayState,
  ModelAliasGroup,
  ProviderConfig,
  RequestLogEntry,
  RouterSettings,
  TrafficBucket,
  VirtualKeyRecord,
} from './types.ts';

const MAX_STORED_LOGS = 2000;
const MAX_STORED_AUDIT = 500;
const MAX_STORED_SECURITY = 1000;

export interface LoadedSqliteSnapshot {
  providers?: ProviderConfig[];
  modelGroups?: ModelAliasGroup[];
  router?: RouterSettings;
  virtualKeys?: VirtualKeyRecord[];
  trafficHistory?: TrafficBucket[];
  totalCacheHits?: number;
  totalTokensCompressed?: number;
  logs: RequestLogEntry[];
  auditEvents: AuditEvent[];
  securityEvents: SecurityEvent[];
  userRateWindows: Record<string, number[]>;
}

/**
 * SQLite WAL-backed durable store for Literouter state, request logs,
 * audit/security trails, virtual key spend counters, and per-user rate windows.
 * Uses Node 22 built-in `node:sqlite` with parameterized prepared statements only.
 */
export class GatewaySqliteStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private readonly stmtGetKv: StatementSync;
  private readonly stmtSetKv: StatementSync;
  private readonly stmtInsertLog: StatementSync;
  private readonly stmtTrimLogs: StatementSync;
  private readonly stmtSelectLogs: StatementSync;
  private readonly stmtDeleteAllLogs: StatementSync;
  private readonly stmtInsertAudit: StatementSync;
  private readonly stmtTrimAudit: StatementSync;
  private readonly stmtSelectAudit: StatementSync;
  private readonly stmtInsertSecurity: StatementSync;
  private readonly stmtTrimSecurity: StatementSync;
  private readonly stmtSelectSecurity: StatementSync;
  private readonly stmtUpsertUserWindow: StatementSync;
  private readonly stmtDeleteAllUserWindows: StatementSync;
  private readonly stmtSelectUserWindows: StatementSync;

  constructor(dataDir: string) {
    const resolvedDir = path.resolve(dataDir);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    }
    this.dbPath = path.join(resolvedDir, 'gateway.db');
    this.db = new DatabaseSync(this.dbPath);

    try {
      fs.chmodSync(this.dbPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS kv_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        app_id TEXT,
        virtual_key_id TEXT,
        attributed_user TEXT,
        requested_alias TEXT,
        status TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs(timestamp DESC);

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_ts ON audit_events(timestamp DESC);

      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(timestamp DESC);

      CREATE TABLE IF NOT EXISTS user_rate_windows (
        attributed_user TEXT PRIMARY KEY,
        timestamps_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.stmtGetKv = this.db.prepare('SELECT value_json FROM kv_config WHERE key = ?');
    this.stmtSetKv = this.db.prepare(
      'INSERT INTO kv_config (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    );
    this.stmtInsertLog = this.db.prepare(
      'INSERT OR REPLACE INTO request_logs (id, timestamp, app_id, virtual_key_id, attributed_user, requested_alias, status, http_status, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.stmtTrimLogs = this.db.prepare(
      'DELETE FROM request_logs WHERE id NOT IN (SELECT id FROM request_logs ORDER BY timestamp DESC LIMIT ?)',
    );
    this.stmtSelectLogs = this.db.prepare(
      'SELECT payload_json FROM request_logs ORDER BY timestamp DESC LIMIT ?',
    );
    this.stmtDeleteAllLogs = this.db.prepare('DELETE FROM request_logs');
    this.stmtInsertAudit = this.db.prepare(
      'INSERT OR REPLACE INTO audit_events (id, timestamp, payload_json) VALUES (?, ?, ?)',
    );
    this.stmtTrimAudit = this.db.prepare(
      'DELETE FROM audit_events WHERE id NOT IN (SELECT id FROM audit_events ORDER BY timestamp DESC LIMIT ?)',
    );
    this.stmtSelectAudit = this.db.prepare(
      'SELECT payload_json FROM audit_events ORDER BY timestamp DESC LIMIT ?',
    );
    this.stmtInsertSecurity = this.db.prepare(
      'INSERT OR REPLACE INTO security_events (id, timestamp, payload_json) VALUES (?, ?, ?)',
    );
    this.stmtTrimSecurity = this.db.prepare(
      'DELETE FROM security_events WHERE id NOT IN (SELECT id FROM security_events ORDER BY timestamp DESC LIMIT ?)',
    );
    this.stmtSelectSecurity = this.db.prepare(
      'SELECT payload_json FROM security_events ORDER BY timestamp DESC LIMIT ?',
    );
    this.stmtUpsertUserWindow = this.db.prepare(
      'INSERT INTO user_rate_windows (attributed_user, timestamps_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(attributed_user) DO UPDATE SET timestamps_json = excluded.timestamps_json, updated_at = excluded.updated_at',
    );
    this.stmtDeleteAllUserWindows = this.db.prepare('DELETE FROM user_rate_windows');
    this.stmtSelectUserWindows = this.db.prepare(
      'SELECT attributed_user, timestamps_json FROM user_rate_windows',
    );
  }

  private readKv<T>(key: string): T | undefined {
    const row = this.stmtGetKv.get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return undefined;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return undefined;
    }
  }

  private writeKv(key: string, value: unknown, now = Date.now()): void {
    this.stmtSetKv.run(key, JSON.stringify(value), now);
  }

  hasPersistedConfig(): boolean {
    if (this.closed) return false;
    const row = this.stmtGetKv.get('providers') as { value_json?: string } | undefined;
    return Boolean(row?.value_json);
  }

  loadSnapshot(logLimit = 150): LoadedSqliteSnapshot {
    const providers = this.readKv<ProviderConfig[]>('providers');
    const modelGroups = this.readKv<ModelAliasGroup[]>('modelGroups');
    const router = this.readKv<RouterSettings>('router');
    const virtualKeys = this.readKv<VirtualKeyRecord[]>('virtualKeys');
    const trafficHistory = this.readKv<TrafficBucket[]>('trafficHistory');
    const counters = this.readKv<{ totalCacheHits?: number; totalTokensCompressed?: number }>(
      'counters',
    );

    const logRows = this.stmtSelectLogs.all(logLimit) as Array<{ payload_json: string }>;
    const logs: RequestLogEntry[] = [];
    for (const r of logRows) {
      try {
        logs.push(JSON.parse(r.payload_json) as RequestLogEntry);
      } catch {
        // skip corrupted row
      }
    }

    const auditRows = this.stmtSelectAudit.all(200) as Array<{ payload_json: string }>;
    const auditEvents: AuditEvent[] = [];
    for (const r of auditRows) {
      try {
        auditEvents.push(JSON.parse(r.payload_json) as AuditEvent);
      } catch {
        // skip
      }
    }

    const secRows = this.stmtSelectSecurity.all(500) as Array<{ payload_json: string }>;
    const securityEvents: SecurityEvent[] = [];
    for (const r of secRows) {
      try {
        securityEvents.push(JSON.parse(r.payload_json) as SecurityEvent);
      } catch {
        // skip
      }
    }

    const userRateWindows: Record<string, number[]> = {};
    const winRows = this.stmtSelectUserWindows.all() as Array<{
      attributed_user: string;
      timestamps_json: string;
    }>;
    for (const r of winRows) {
      try {
        const arr = JSON.parse(r.timestamps_json) as unknown;
        if (Array.isArray(arr)) {
          userRateWindows[r.attributed_user] = arr.filter((n): n is number => typeof n === 'number');
        }
      } catch {
        // skip
      }
    }

    return {
      providers,
      modelGroups,
      router,
      virtualKeys,
      trafficHistory,
      totalCacheHits: counters?.totalCacheHits,
      totalTokensCompressed: counters?.totalTokensCompressed,
      logs,
      auditEvents,
      securityEvents,
      userRateWindows,
    };
  }

  saveFullState(state: GatewayState): void {
    if (this.closed) return;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.writeKv('providers', state.providers, now);
      this.writeKv('modelGroups', state.modelGroups, now);
      this.writeKv('router', state.router, now);
      this.writeKv('virtualKeys', state.virtualKeys, now);
      this.writeKv('trafficHistory', state.trafficHistory, now);
      this.writeKv(
        'counters',
        {
          totalCacheHits: state.totalCacheHits,
          totalTokensCompressed: state.totalTokensCompressed,
        },
        now,
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Fast WAL write for hot-path inference updates (key spend/window, provider stats, traffic buckets, counters).
   * Zero filesystem writeFileSync calls!
   */
  saveRuntimeMetrics(state: GatewayState, userWindows?: Record<string, number[]>): void {
    if (this.closed) return;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.writeKv('providers', state.providers, now);
      this.writeKv('virtualKeys', state.virtualKeys, now);
      this.writeKv('trafficHistory', state.trafficHistory, now);
      this.writeKv(
        'counters',
        {
          totalCacheHits: state.totalCacheHits,
          totalTokensCompressed: state.totalTokensCompressed,
        },
        now,
      );
      if (userWindows) {
        this.stmtDeleteAllUserWindows.run();
        for (const [user, timestamps] of Object.entries(userWindows)) {
          if (timestamps.length > 0) {
            this.stmtUpsertUserWindow.run(user, JSON.stringify(timestamps), now);
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  insertRequestLog(entry: RequestLogEntry): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtInsertLog.run(
        entry.id,
        entry.timestamp,
        entry.appId ?? null,
        entry.virtualKeyId,
        entry.attributedUser ?? null,
        entry.requestedAlias,
        entry.status,
        entry.httpStatus,
        JSON.stringify(entry),
      );
      this.stmtTrimLogs.run(MAX_STORED_LOGS);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  replaceLogs(logs: RequestLogEntry[]): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtDeleteAllLogs.run();
      for (const entry of logs) {
        this.stmtInsertLog.run(
          entry.id,
          entry.timestamp,
          entry.appId ?? null,
          entry.virtualKeyId,
          entry.attributedUser ?? null,
          entry.requestedAlias,
          entry.status,
          entry.httpStatus,
          JSON.stringify(entry),
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    // Physically scrub purged/redacted prompt data from WAL and freed SQLite pages
    try {
      this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore if another reader holds a brief lock
    }
  }

  insertAuditEvent(ev: AuditEvent): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtInsertAudit.run(ev.id, ev.timestamp, JSON.stringify(ev));
      this.stmtTrimAudit.run(MAX_STORED_AUDIT);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  insertSecurityEvent(ev: SecurityEvent): void {
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmtInsertSecurity.run(ev.id, ev.timestamp, JSON.stringify(ev));
      this.stmtTrimSecurity.run(MAX_STORED_SECURITY);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  exportGatewayStateForBackup(): GatewayState | null {
    if (this.closed || !this.hasPersistedConfig()) return null;
    const snap = this.loadSnapshot(150);
    if (!Array.isArray(snap.providers) || !Array.isArray(snap.virtualKeys) || !snap.router) {
      return null;
    }
    return {
      providers: snap.providers,
      modelGroups: snap.modelGroups ?? [],
      router: snap.router,
      virtualKeys: snap.virtualKeys,
      logs: snap.logs,
      trafficHistory: snap.trafficHistory ?? [],
      totalCacheHits: snap.totalCacheHits ?? 0,
      totalTokensCompressed: snap.totalTokensCompressed ?? 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }
}
