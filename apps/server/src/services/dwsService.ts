import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DWS_TIMEOUT = 120_000;
const MAX_BUFFER = 1024 * 1024 * 50;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 3000;
const USER_DETAIL_BATCH_SIZE = clampNumber(parseInt(process.env.ORG_RADAR_DWS_USER_BATCH_SIZE || '20', 10), 1, 20);
const USER_DETAIL_BATCH_DELAY_MS = clampNumber(parseInt(process.env.ORG_RADAR_DWS_USER_BATCH_DELAY_MS || '10000', 10), 0, 60000);
const DWS_CUMULATIVE_LIMIT_COOLDOWN_MS = clampNumber(parseInt(process.env.ORG_RADAR_DWS_CUMULATIVE_COOLDOWN_MS || '90000', 10), 30000, 300000);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDws(args: string[], retries = MAX_RETRIES): Promise<unknown> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const { stdout, stderr } = await execFileAsync('dws', args, {
        timeout: DWS_TIMEOUT,
        maxBuffer: MAX_BUFFER,
      });

      if (stderr && stderr.includes('RECOVERY_EVENT_ID')) {
        const match = stderr.match(/RECOVERY_EVENT_ID=(\S+)/);
        if (match) {
          console.error(`[dws recovery] ${match[1]}`);
        }
      }

      try {
        const parsed = JSON.parse(stdout);
        if (parsed.error && parsed.error.code === 6) {
          if (attempt < retries) {
            console.log(`[dws retry ${attempt}/${retries}] ${args[0]} ${args[1]} - 网络超时，等待重试...`);
            await sleep(RETRY_DELAY_MS * attempt);
            continue;
          }
          throw new Error(`dws 网络超时 (code 6): ${parsed.error.message}`);
        }
        if (parsed.error) {
          throw createDwsBusinessError(args, parsed);
        }
        return parsed;
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.startsWith('dws 网络超时')) {
          throw parseErr;
        }
        if (isDwsBusinessError(parseErr)) {
          throw parseErr;
        }
        throw new Error(`dws 返回内容不是合法 JSON。stdout 前200字符: ${stdout.slice(0, 200)}`);
      }
    } catch (err) {
      lastError = normalizeDwsError(args, err);
      if (isNonRetriableDwsError(lastError)) {
        throw lastError;
      }
      if (attempt < retries) {
        console.log(`[dws retry ${attempt}/${retries}] ${args[0]} ${args[1]} - ${lastError.message.slice(0, 80)}`);
        await sleep(RETRY_DELAY_MS * attempt);
        continue;
      }
    }
  }

  throw lastError || new Error('dws 调用失败');
}

export async function fetchAllDepartments(progress?: DwsProgressReporter): Promise<DeptInfo[]> {
  progress?.('正在读取根部门');
  const rootChildren = await runDws([
    'contact', 'dept', 'list-children',
    '--dept', '1',
    '--format', 'json',
  ]) as { success: boolean; result?: DeptChild[] };

  if (!rootChildren.success || !Array.isArray(rootChildren.result)) {
    throw new Error('获取根部门子部门失败');
  }

  const allDepts: DeptInfo[] = [];

  let discoveredCount = 0;
  const reportDept = (deptId: string, deptName: string) => {
    discoveredCount++;
    progress?.(`正在读取部门：${deptName || deptId}（已发现 ${discoveredCount} 个）`);
  };

  for (const child of rootChildren.result) {
    const cleanId = cleanDeptId(child.deptId);
    const name = child.deptName || '';
    const dept = await buildDeptTree(cleanId, name, null, null, reportDept);
    allDepts.push(dept);
  }
  return allDepts;
}

async function buildDeptTree(
  deptId: string,
  deptName: string,
  parentDeptId: string | null,
  parentPath: string | null,
  progress?: (deptId: string, deptName: string) => void
): Promise<DeptInfo> {
  progress?.(deptId, deptName);
  const currentPath = parentPath ? `${parentPath} / ${deptName}` : deptName;

  const dept: DeptInfo = {
    deptId,
    deptName,
    parentDeptId,
    deptPath: currentPath,
    memberCount: 0,
    children: [],
  };

  const children = await runDws([
    'contact', 'dept', 'list-children',
    '--dept', deptId,
    '--format', 'json',
  ]) as { success: boolean; result?: DeptChild[] };

  if (!children.success || !Array.isArray(children.result)) {
    throw new Error(`获取子部门失败：${currentPath} (${deptId})`);
  }

  for (const child of children.result) {
    const childId = cleanDeptId(child.deptId);
    const childName = child.deptName || '';
    if (!childId || !childName) {
      throw new Error(`部门树数据不完整：${currentPath} 下存在无效子部门`);
    }
    const childDept = await buildDeptTree(childId, childName, deptId, currentPath, progress);
    dept.children.push(childDept);
  }

  return dept;
}

export async function fetchDeptMembers(deptId: string): Promise<string[]> {
  const result = await runDws([
    'contact', 'dept', 'list-members',
    '--depts', deptId,
    '--format', 'json',
  ], 2) as { success: boolean; deptUserList?: { userInfo?: { userId?: string } }[] };

  if (!result.success || !Array.isArray(result.deptUserList)) {
    throw new Error(`获取部门成员失败：dept=${deptId}`);
  }

  const userIds = result.deptUserList
    .map((member) => member.userInfo?.userId)
    .filter(Boolean) as string[];

  if (userIds.length !== result.deptUserList.length) {
    throw new Error(`部门成员数据不完整：dept=${deptId}`);
  }

  return userIds;
}

export async function batchGetUserDetails(userIds: string[], progress?: DwsProgressReporter): Promise<Record<string, unknown>[]> {
  if (userIds.length === 0) return [];

  const allResults: Record<string, unknown>[] = [];

  for (let i = 0; i < userIds.length; i += USER_DETAIL_BATCH_SIZE) {
    const batch = userIds.slice(i, i + USER_DETAIL_BATCH_SIZE);
    progress?.(`正在获取人员详情：${Math.min(i + batch.length, userIds.length)}/${userIds.length}`);
    const result = await fetchUserDetailBatch(batch) as { success: boolean; result?: Record<string, unknown>[] };

    if (!result.success || !Array.isArray(result.result)) {
      throw new Error(`批量获取人员详情失败：${i + 1}-${i + batch.length}`);
    }

    const returnedIds = new Set(result.result.map(getUserId).filter(Boolean));
    const missingIds = batch.filter((userId) => !returnedIds.has(userId));
    if (missingIds.length > 0) {
      throw new Error(`人员详情返回不完整：缺少 ${missingIds.length} 人`);
    }

    allResults.push(...result.result);

    if (i + USER_DETAIL_BATCH_SIZE < userIds.length && USER_DETAIL_BATCH_DELAY_MS > 0) {
      await sleep(USER_DETAIL_BATCH_DELAY_MS);
    }
  }

  return allResults;
}

async function fetchUserDetailBatch(batch: string[], cumulativeRetry = true): Promise<unknown> {
  try {
    return await runDws([
      'contact', 'user', 'get',
      '--ids', batch.join(','),
      '--format', 'json',
    ]);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));

    if (hasDwsErrorCode(error, 'SENSITIVE_TOOL_PARAM_EXCEEDED') && batch.length > 1) {
      const middle = Math.ceil(batch.length / 2);
      const left = await fetchUserDetailBatch(batch.slice(0, middle), cumulativeRetry);
      if (USER_DETAIL_BATCH_DELAY_MS > 0) {
        await sleep(USER_DETAIL_BATCH_DELAY_MS);
      }
      const right = await fetchUserDetailBatch(batch.slice(middle), cumulativeRetry);
      return mergeUserDetailResults(left, right);
    }

    if (cumulativeRetry && hasDwsErrorCode(error, 'SENSITIVE_PARAM_CUMULATIVE_EXCEEDED')) {
      await sleep(DWS_CUMULATIVE_LIMIT_COOLDOWN_MS);
      return fetchUserDetailBatch(batch, false);
    }

    throw error;
  }
}

function mergeUserDetailResults(left: unknown, right: unknown): unknown {
  const leftResult = left as { success?: boolean; result?: Record<string, unknown>[] };
  const rightResult = right as { success?: boolean; result?: Record<string, unknown>[] };
  return {
    success: Boolean(leftResult.success && rightResult.success),
    result: [...(leftResult.result || []), ...(rightResult.result || [])],
  };
}

export async function collectAllDeptMembers(depts: DeptInfo[], progress?: DwsProgressReporter): Promise<string[]> {
  const allUserIds = new Set<string>();
  const deptQueue = [...depts];
  const totalDepts = flattenDepts(depts).length;
  let processedDepts = 0;

  while (deptQueue.length > 0) {
    const dept = deptQueue.shift()!;
    if (dept.children) {
      deptQueue.push(...dept.children);
    }

    const members = await fetchDeptMembers(dept.deptId);
    dept.memberCount = members.length;
    for (const uid of members) {
      allUserIds.add(uid);
    }
    processedDepts++;
    progress?.(`正在读取成员：${dept.deptName}（${processedDepts}/${totalDepts}，累计 ${allUserIds.size} 人）`);
  }

  return Array.from(allUserIds);
}

function flattenDepts(depts: DeptInfo[]): DeptInfo[] {
  const result: DeptInfo[] = [];
  const stack = [...depts];
  while (stack.length > 0) {
    const d = stack.shift()!;
    result.push(d);
    if (d.children) {
      stack.unshift(...d.children);
    }
  }
  return result;
}

export function buildDeptPathMap(depts: DeptInfo[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const d of flattenDepts(depts)) {
    map.set(d.deptId, d.deptPath);
  }
  return map;
}

export interface DeptInfo {
  deptId: string;
  deptName: string;
  parentDeptId: string | null;
  deptPath: string;
  memberCount: number;
  children: DeptInfo[];
}

interface DeptChild {
  deptId?: string | number;
  deptName?: string;
}

type DwsProgressReporter = (message: string) => void;

function cleanDeptId(id: string | number | undefined): string {
  if (id === undefined || id === null) return '';
  return String(parseInt(String(id), 10));
}

function normalizeDwsError(args: string[], err: unknown): Error {
  if (isDwsBusinessError(err)) return err;

  const payload = parseDwsErrorPayload(err);
  if (payload) return createDwsBusinessError(args, payload);

  return err instanceof Error ? err : new Error(String(err));
}

function parseDwsErrorPayload(err: unknown): unknown | null {
  const candidate = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const values = [candidate.stdout, candidate.stderr, candidate.message].filter((value) => typeof value === 'string') as string[];

  for (const value of values) {
    const parsed = parseJsonObject(value);
    if (parsed) return parsed;

    const jsonMatch = value.match(/\{[\s\S]*"error"[\s\S]*\}/);
    if (jsonMatch) {
      const matched = parseJsonObject(jsonMatch[0]);
      if (matched) return matched;
    }
  }

  return null;
}

function parseJsonObject(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function createDwsBusinessError(args: string[], payload: unknown): Error {
  const errorPayload = (payload as { error?: Record<string, unknown> }).error || {};
  const code = String(errorPayload.server_error_code || errorPayload.code || 'DWS_ERROR');
  const message = String(errorPayload.message || 'dws 调用失败');
  const traceId = errorPayload.trace_id ? `，trace_id=${errorPayload.trace_id}` : '';
  const error = new Error(`dws ${args.slice(0, 3).join(' ')} 失败：${code} - ${message}${traceId}`);
  (error as Error & { dwsCode?: string }).dwsCode = code;
  return error;
}

function isDwsBusinessError(err: unknown): err is Error & { dwsCode: string } {
  return err instanceof Error && typeof (err as Error & { dwsCode?: unknown }).dwsCode === 'string';
}

function isNonRetriableDwsError(err: Error): boolean {
  return hasDwsErrorCode(err, 'SENSITIVE_TOOL_PARAM_EXCEEDED') || hasDwsErrorCode(err, 'SENSITIVE_PARAM_CUMULATIVE_EXCEEDED');
}

function hasDwsErrorCode(err: Error, code: string): boolean {
  return (err as Error & { dwsCode?: string }).dwsCode === code || err.message.includes(code);
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function getUserId(user: Record<string, unknown>): string {
  const employee = (user.orgEmployeeModel || user.employeeModel || user) as Record<string, unknown>;
  const value = employee.orgUserId || user.orgUserId || user.userId || user.user_id;
  return value === undefined || value === null ? '' : String(value);
}

export interface AisearchEnrichment {
  openDingTalkId?: string;
  email?: string;
  mobile?: string;
  officeLocation?: string;
}

export async function enrichPersonByName(name: string): Promise<AisearchEnrichment | null> {
  try {
    const result = await runDws([
      'aisearch', 'person',
      '--keyword', name,
      '--dimension', 'name',
      '--format', 'json',
    ]) as { success: boolean; result?: AisearchResult[] };

    if (!result.success || !result.result || result.result.length === 0) {
      return null;
    }

    const hit = result.result[0];
    if (hit.title !== name) return null;

    const enrichment: AisearchEnrichment = {};

    if (hit.openDingTalkId) {
      enrichment.openDingTalkId = hit.openDingTalkId;
    }

    if (hit.meta?.ext) {
      try {
        const ext = JSON.parse(hit.meta.ext);
        if (ext['邮箱']) enrichment.email = ext['邮箱'];
        if (ext['手机号']) enrichment.mobile = ext['手机号'];
        if (ext['办公地点']) enrichment.officeLocation = ext['办公地点'];
      } catch { /* ignore parse errors */ }
    }

    return enrichment;
  } catch {
    return null;
  }
}

interface AisearchResult {
  title?: string;
  openDingTalkId?: string;
  userId?: string;
  meta?: {
    ext?: string;
  };
}
