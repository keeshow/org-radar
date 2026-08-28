import { getDb } from '../db/connection.js';

const nowISO = () => new Date().toISOString();

export function recordSyncSuccess(syncRunId: string, syncedAt: string): void {
  const db = getDb();
  const now = nowISO();
  const update = db.prepare('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)');

  update.run('last_sync_status', 'success', now);
  update.run('last_sync_status_at', syncedAt, now);
  update.run('last_sync_run_id', syncRunId, now);

  db.prepare("DELETE FROM app_meta WHERE key IN ('last_sync_failed_at', 'last_sync_error', 'last_sync_error_run_id')").run();
}

export function recordSyncFailure(syncRunId: string, err: unknown, failedAt = nowISO()): void {
  const db = getDb();
  const now = nowISO();
  const update = db.prepare('INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)');

  update.run('last_sync_status', 'failed', now);
  update.run('last_sync_status_at', failedAt, now);
  update.run('last_sync_failed_at', failedAt, now);
  update.run('last_sync_error', summarizeSyncError(err), now);
  update.run('last_sync_error_run_id', syncRunId, now);
}

export function summarizeSyncError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);

  if (message.includes('SENSITIVE_TOOL_PARAM_EXCEEDED')) {
    return 'dws 人员详情批量参数超过限制，已降低批量大小，请稍后重试';
  }

  if (message.includes('SENSITIVE_PARAM_CUMULATIVE_EXCEEDED')) {
    return 'dws 人员详情查询触发累计敏感参数限制，请等待冷却后重试';
  }

  if (/unauthorized|auth|token|登录|授权/i.test(message)) {
    return 'dws 授权可能已失效，请重新登录授权';
  }

  return message.split('\n')[0].slice(0, 500);
}
