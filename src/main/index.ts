// Copyright (c) 2026 MoAccelerator

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, webContents } from 'electron';
import {
  getNativeWrapperSession,
  getNativeWrapperSessionStatus,
  resetNativeWrapperSession,
  type NativeWrapperSession,
} from './nativeWrapperSession';

const PLUGIN_ID = 'qwqnt-level-guard';
const CONFIG_FILE = 'config.json';
const STATE_FILE = 'state.json';
const LOG_FILE = 'guard.log';
const HISTORY_FILE = 'history.json';

type Workflow = 'reply_reject_block' | 'notify_then_block';
type UnknownLevelPolicy = 'ignore' | 'reject';
type ImplementationBackend = 'native' | 'ipc';

interface GuardConfig {
  enabled: boolean;
  implementation: ImplementationBackend;
  handleFilteredRequests: boolean;
  autoBlock: boolean;
  autoReply: boolean;
  minimumLevel: number;
  rejectMessage: string;
  workflow: Workflow;
  unknownLevelPolicy: UnknownLevelPolicy;
  operationDelayMs: number;
  processedRetentionHours: number;
  debug: boolean;
}

interface FriendRequest {
  guardRequestKind?: 'normal' | 'doubt';
  isInitiator?: boolean;
  isDecide?: boolean;
  isUnread?: boolean;
  reqType?: number;
  friendUid?: string;
  friendUin?: string | number;
  reqTime?: string | number;
  friendNick?: string;
  extWords?: string;
  groupCode?: string | number;
  sig?: Uint8Array | string;
  [key: string]: unknown;
}

interface FriendRequestNotify {
  unreadNums?: number;
  buddyReqs?: FriendRequest[];
}

interface DoubtFriendRequest {
  uid?: string;
  nick?: string;
  reqTime?: string | number;
  msg?: string;
  source?: string;
  reason?: string;
  groupCode?: string;
  [key: string]: unknown;
}

interface DoubtFriendRequestNotify {
  reqId?: string | number;
  cookie?: string;
  doubtList?: DoubtFriendRequest[];
}

interface IpcCommand {
  cmdName?: string;
  cmdType?: string;
  payload?: unknown;
}

interface IpcEnvelope {
  type: string;
  eventName: string;
}

interface IpcResult {
  cmdData?: unknown;
  error?: string;
}

interface QQLevel {
  penguinNum?: number;
  crownNum?: number;
  sunNum?: number;
  moonNum?: number;
  starNum?: number;
}

interface NativeService {
  [method: string]: ((...args: unknown[]) => unknown) | unknown;
}

type ReplyStatus = 'success' | 'failed' | 'disabled' | 'empty';

interface ProcessingResult {
  replyMessage: string;
  replyStatus: ReplyStatus;
  rejectStatus: 'success';
  blockStatus: 'success' | 'disabled';
}

interface HistoryRecord extends ProcessingResult {
  id: string;
  qq: string;
  uid: string;
  nickname: string;
  avatarUrl: string;
  level: number | null;
  source: 'normal' | 'filtered';
  requestTime: string;
  handledTime: string;
}

interface PendingBuddySync {
  wcId: number;
  reason: string;
}

interface PendingDoubtSync {
  wcId: number;
  count: number;
  reason: string;
  recentOnly: boolean;
}

const DEFAULT_CONFIG: GuardConfig = {
  enabled: false,
  implementation: 'native',
  handleFilteredRequests: true,
  autoBlock: true,
  autoReply: true,
  minimumLevel: 32,
  rejectMessage: '你的 QQ 等级未达到好友申请要求。',
  workflow: 'reply_reject_block',
  unknownLevelPolicy: 'ignore',
  operationDelayMs: 800,
  processedRetentionHours: 72,
  debug: false,
};

const pluginDirectory = path.join(qwqnt.framework.paths.configs, PLUGIN_ID);
const configPath = path.join(pluginDirectory, CONFIG_FILE);
const statePath = path.join(pluginDirectory, STATE_FILE);
const logPath = path.join(pluginDirectory, LOG_FILE);
const historyPath = path.join(pluginDirectory, HISTORY_FILE);

let config = { ...DEFAULT_CONFIG };
let lastConfigText = '';
let lastSelfWriteMtimeMs = 0;
let processed = new Map<string, number>();
let processingHistory: HistoryRecord[] = [];
let workQueue = Promise.resolve();
let nativeListenerAttached = false;
let nativeAttachTimer: ReturnType<typeof setTimeout> | undefined;
let ipcListenerAttached = false;
let cachedSelfUid = '';
let lastBuddyPullTimestamp = 0;
let buddyPullInFlight = false;
let pendingBuddySync: PendingBuddySync | undefined;
let buddySyncTimer: ReturnType<typeof setTimeout> | undefined;
let lastDoubtPullTimestamp = 0;
let doubtPullInFlight = false;
let pendingDoubtSync: PendingDoubtSync | undefined;
let doubtSyncTimer: ReturnType<typeof setTimeout> | undefined;
let approxLogBytes = -1;
let logWritesSinceStat = 0;

const queuedRequestKeys = new Set<string>();
const repliedRequestKeys = new Map<string, number>();
const unknownLevelBackoff = new Map<string, number>();
const pendingDoubtRequests = new Map<string, { count: number; expiresAt: number; recentOnly: boolean }>();
const listSummaryTimestamps = new Map<string, number>();

const BUDDY_PULL_COOLDOWN_MS = 1_500;
const FAILED_PULL_RETRY_MS = 500;
const LIST_SUMMARY_COOLDOWN_MS = 10_000;
const DOUBT_STARTUP_FETCH_COUNT = 20;
const DOUBT_STARTUP_LOOKBACK_MS = 30 * 60 * 1000;
const DOUBT_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const REPLIED_KEY_TTL_MS = 30 * 60 * 1000;
const UNKNOWN_LEVEL_BACKOFF_MS = 10_000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const KEEP_LOG_BYTES = 512 * 1024;
const LOG_STAT_INTERVAL = 50;
const SAFE_JSON_MAX_LENGTH = 3_000;
const REDACTED_KEYS = new Set(['sig', 'cookie', 'selfphone', 'a2', 'd2', 'd2key', 'ticket']);

function safeJson(value: unknown, maxLength = SAFE_JSON_MAX_LENGTH): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (key, item: unknown) => {
      if (key && REDACTED_KEYS.has(key.toLowerCase())) {
        if (item instanceof Uint8Array) return `[Uint8Array(${item.byteLength}) REDACTED]`;
        return item ? '[REDACTED]' : '';
      }
      if (typeof item === 'bigint') return item.toString();
      if (item instanceof Error) {
        return {
          name: item.name,
          message: item.message,
          stack: item.stack,
          cause: item.cause,
        };
      }
      if (item instanceof Uint8Array) return `[Uint8Array(${item.byteLength})]`;
      if (item instanceof Map) {
        const entries: Record<string, unknown> = {};
        let index = 0;
        for (const [mapKey, mapValue] of item.entries()) {
          if (index >= 50) {
            entries.__truncated__ = `...(${item.size - 50} more entries)`;
            break;
          }
          entries[String(mapKey)] = mapValue;
          index += 1;
        }
        return entries;
      }
      if (item instanceof Set) {
        const items = Array.from(item);
        return items.length > 50 ? [...items.slice(0, 50), `...(${items.length - 50} more)`] : items;
      }
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[Circular]';
        seen.add(item);
      }
      return item;
    });
    if (typeof serialized !== 'string') return String(value);
    if (serialized.length > maxLength) {
      return `${serialized.slice(0, maxLength)}…(truncated ${serialized.length} chars)`;
    }
    return serialized;
  } catch {
    const fallback = String(value);
    return fallback.length > maxLength ? `${fallback.slice(0, maxLength)}…` : fallback;
  }
}

function rotateLogIfNeeded(incomingBytes: number): void {
  try {
    if (approxLogBytes < 0) {
      approxLogBytes = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
      logWritesSinceStat = 0;
    }
    approxLogBytes += incomingBytes;
    logWritesSinceStat += 1;
    if (approxLogBytes <= MAX_LOG_BYTES && logWritesSinceStat < LOG_STAT_INTERVAL) return;

    logWritesSinceStat = 0;
    if (!fs.existsSync(logPath)) {
      approxLogBytes = incomingBytes;
      return;
    }
    const { size } = fs.statSync(logPath);
    approxLogBytes = size + incomingBytes;
    if (size <= MAX_LOG_BYTES) return;
    const buffer = fs.readFileSync(logPath);
    const tail = buffer.subarray(Math.max(0, buffer.length - KEEP_LOG_BYTES)).toString('utf8');
    const firstNewline = tail.indexOf('\n');
    const trimmed = firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
    fs.writeFileSync(logPath, trimmed, 'utf8');
    approxLogBytes = Buffer.byteLength(trimmed, 'utf8') + incomingBytes;
  } catch {
    // 忽略日志裁剪失败，避免影响主流程。
  }
}

function log(level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR', message: string, detail?: unknown): void {
  if (level === 'DEBUG' && !config.debug) return;
  const suffix = detail === undefined ? '' : ` ${safeJson(detail)}`;
  const line = `${new Date().toISOString()} [${level}] ${message}${suffix}\n`;
  const output = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
  output(`[${PLUGIN_ID}] ${message}`, detail ?? '');
  try {
    rotateLogIfNeeded(Buffer.byteLength(line, 'utf8'));
    fs.appendFileSync(logPath, line, 'utf8');
  } catch (error) {
    console.error(`[${PLUGIN_ID}] 无法写入日志`, error);
  }
}

function writeJsonAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

function ensureFiles(): void {
  fs.mkdirSync(pluginDirectory, { recursive: true });
  if (!fs.existsSync(configPath)) {
    const serialized = `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`;
    writeJsonAtomic(configPath, serialized);
    lastConfigText = serialized;
    lastSelfWriteMtimeMs = fs.statSync(configPath).mtimeMs;
  }
  if (!fs.existsSync(statePath)) {
    writeJsonAtomic(statePath, '{}\n');
  }
  if (!fs.existsSync(historyPath)) {
    writeJsonAtomic(historyPath, '[]\n');
  }
}

function loadConfig(): boolean {
  try {
    const rawText = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(rawText) as Omit<Partial<GuardConfig>, 'workflow'> & { workflow?: string };
    config = normalizeConfig(parsed);
    lastConfigText = rawText;
    return true;
  } catch (error) {
    log('ERROR', `配置读取失败，继续使用上一次有效配置：${configPath}`, error);
    return false;
  }
}

function normalizeConfig(raw: Omit<Partial<GuardConfig>, 'workflow'> & { workflow?: string }): GuardConfig {
  const normalizedWorkflow = raw.workflow === 'strict_reject' ? 'reply_reject_block' : raw.workflow;
  const next = {
    ...DEFAULT_CONFIG,
    ...raw,
    workflow: normalizedWorkflow,
  } as GuardConfig;

  const minimumLevel = parseStrictFiniteNumber(next.minimumLevel);
  next.minimumLevel = minimumLevel !== undefined
    ? Math.max(0, Math.min(320, Math.floor(minimumLevel)))
    : DEFAULT_CONFIG.minimumLevel;
  const operationDelayMs = parseStrictFiniteNumber(next.operationDelayMs);
  next.operationDelayMs = operationDelayMs !== undefined
    ? Math.max(0, Math.min(10_000, Math.floor(operationDelayMs)))
    : DEFAULT_CONFIG.operationDelayMs;
  const retention = parseStrictFiniteNumber(next.processedRetentionHours);
  next.processedRetentionHours = retention !== undefined
    ? Math.max(1, retention)
    : DEFAULT_CONFIG.processedRetentionHours;
  next.enabled = raw.enabled === true;
  if (!['native', 'ipc'].includes(next.implementation)) next.implementation = DEFAULT_CONFIG.implementation;
  next.handleFilteredRequests = next.handleFilteredRequests !== false;
  next.autoBlock = next.autoBlock !== false;
  next.autoReply = next.autoReply !== false;
  next.debug = next.debug === true;
  next.rejectMessage = String(next.rejectMessage ?? DEFAULT_CONFIG.rejectMessage);
  if (!['reply_reject_block', 'notify_then_block'].includes(next.workflow)) next.workflow = DEFAULT_CONFIG.workflow;
  if (!['ignore', 'reject'].includes(next.unknownLevelPolicy)) next.unknownLevelPolicy = DEFAULT_CONFIG.unknownLevelPolicy;
  return next;
}

function writeConfig(next: GuardConfig): void {
  const normalized = normalizeConfig(next);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  writeJsonAtomic(configPath, serialized);
  config = normalized;
  lastConfigText = serialized;
  try {
    lastSelfWriteMtimeMs = fs.statSync(configPath).mtimeMs;
  } catch {
    lastSelfWriteMtimeMs = Date.now();
  }
}

function broadcastConfig(): void {
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.isDestroyed()) contents.send(`${PLUGIN_ID}:config-changed`, { ...config });
  }
}

function getRuntimeStatus(): Record<string, unknown> {
  const nativeStatus = getNativeWrapperSessionStatus();
  return {
    implementation: config.implementation,
    enabled: config.enabled,
    debug: config.debug,
    nativeConnected: nativeStatus.connected,
    nativeListenerAttached,
    ipcListenerAttached,
    activeWindowCount: activeQqWindowIds().length,
    source: nativeStatus.source,
    lastError: nativeStatus.lastError,
  };
}

function syncIfNewlyActivated(wasEnabled: boolean, wasFiltered: boolean, reason: string): void {
  if (!config.enabled) return;
  if (!wasEnabled) {
    syncConfiguredBackend(reason);
    return;
  }
  if (!wasFiltered && config.handleFilteredRequests) {
    const wcId = config.implementation === 'native' ? nativeContextId() : activeQqWindowIds()[0];
    if (config.implementation === 'native' || wcId) {
      void syncUnreadDoubtRequests(wcId ?? 0, `${reason}（开启被过滤申请）`);
    }
  }
}

function registerConfigIpc(): void {
  const getChannel = `${PLUGIN_ID}:get-config`;
  const saveChannel = `${PLUGIN_ID}:save-config`;
  const reloadChannel = `${PLUGIN_ID}:reload-config`;
  const historyChannel = `${PLUGIN_ID}:get-history`;
  const statusChannel = `${PLUGIN_ID}:get-status`;
  ipcMain.removeHandler(getChannel);
  ipcMain.removeHandler(saveChannel);
  ipcMain.removeHandler(reloadChannel);
  ipcMain.removeHandler(historyChannel);
  ipcMain.removeHandler(statusChannel);

  ipcMain.handle(getChannel, () => ({ ...config }));
  ipcMain.handle(saveChannel, (_event, update: Partial<GuardConfig>) => {
    const wasEnabled = config.enabled;
    const wasFiltered = config.handleFilteredRequests;
    writeConfig({ ...config, ...update });
    broadcastConfig();
    log('INFO', 'GUI 配置已保存并立即生效');
    activateConfiguredBackend();
    syncIfNewlyActivated(wasEnabled, wasFiltered, 'GUI 开启过滤');
    return { ...config };
  });
  ipcMain.handle(reloadChannel, () => {
    const wasEnabled = config.enabled;
    const wasFiltered = config.handleFilteredRequests;
    loadConfig();
    broadcastConfig();
    log('INFO', '已从磁盘重新载入配置');
    activateConfiguredBackend();
    syncIfNewlyActivated(wasEnabled, wasFiltered, '配置重载后开启过滤');
    return { ...config };
  });
  ipcMain.handle(historyChannel, () => processingHistory.map(record => ({ ...record })));
  ipcMain.handle(statusChannel, () => getRuntimeStatus());
}

function loadHistory(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as unknown;
    processingHistory = Array.isArray(raw)
      ? raw.filter((item): item is HistoryRecord => Boolean(item && typeof item === 'object')).slice(0, 500)
      : [];
  } catch (error) {
    processingHistory = [];
    log('WARN', '处理记录读取失败，将使用空记录', error);
  }
}

function appendHistory(record: HistoryRecord): void {
  processingHistory.unshift(record);
  processingHistory = processingHistory.slice(0, 500);
  try {
    writeJsonAtomic(historyPath, `${JSON.stringify(processingHistory, null, 2)}\n`);
  } catch (error) {
    log('ERROR', '处理记录写入失败', error);
  }
}

function normalizeRequestTime(value: unknown): string {
  const numeric = parseStrictFiniteNumber(value);
  if (numeric === undefined || numeric <= 0) return String(value ?? '');
  return new Date(numeric < 10_000_000_000 ? numeric * 1_000 : numeric).toISOString();
}

function loadState(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    processed = new Map(
      Object.entries(raw).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])),
    );
    pruneState();
  } catch (error) {
    log('WARN', '状态文件读取失败，将使用空状态', error);
    processed.clear();
  }
}

function pruneState(): void {
  const now = Date.now();
  const expiresBefore = now - config.processedRetentionHours * 60 * 60 * 1000;
  for (const [key, time] of processed) {
    if (time < expiresBefore) processed.delete(key);
  }
  for (const [key, time] of repliedRequestKeys) {
    if (now - time > REPLIED_KEY_TTL_MS) repliedRequestKeys.delete(key);
  }
  for (const [key, expiresAt] of unknownLevelBackoff) {
    if (expiresAt <= now) unknownLevelBackoff.delete(key);
  }
}

function saveState(): void {
  pruneState();
  try {
    writeJsonAtomic(statePath, `${JSON.stringify(Object.fromEntries(processed), null, 2)}\n`);
  } catch (error) {
    log('ERROR', '状态文件写入失败', error);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function buildCommand(commandName: string, payload: unknown[]): IpcCommand {
  return { cmdName: commandName, cmdType: 'invoke', payload };
}

function currentInterceptor(): IpcInterceptorType | undefined {
  return (globalThis as typeof globalThis & { IpcInterceptor?: IpcInterceptorType }).IpcInterceptor;
}

function dispatchIpc(wcId: number, envelope: IpcEnvelope, command: IpcCommand): Promise<IpcResult> {
  const wc = webContents.fromId(wcId);
  const interceptor = currentInterceptor();
  if (!wc || wc.isDestroyed()) return Promise.resolve({ error: 'QQ 窗口已销毁' });
  if (!interceptor) return Promise.resolve({ error: 'IPC 拦截器尚未加载' });

  const callbackId = crypto.randomUUID();
  const mainChannel = `RM_IPCFROM_MAIN${wcId}`;
  const rendererChannel = `RM_IPCFROM_RENDERER${wcId}`;

  return new Promise(resolve => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (result: IpcResult): void => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(result);
    };

    unsubscribe = interceptor.interceptIpcSend((channel: string, ...args: unknown[]) => {
      const responseEnvelope = args[0] as { callbackId?: string } | undefined;
      if (channel !== mainChannel || responseEnvelope?.callbackId !== callbackId) {
        return { action: 'pass' as const };
      }
      finish((args[1] ?? {}) as IpcResult);
      return { action: 'block' as const };
    });

    const timer = setTimeout(() => finish({ error: `${command.cmdName} 调用超时` }), 8_000);
    const listeners = ipcMain.listeners(rendererChannel) as Array<(
      event: unknown,
      envelope: unknown,
      command: unknown,
    ) => void>;

    if (!listeners.length) {
      finish({ error: `未找到 QQ IPC 通道 ${rendererChannel}` });
      return;
    }

    const fakeEvent = {
      sender: wc,
      reply: (...args: unknown[]) => wc.send(rendererChannel, ...args),
    };
    for (const listener of listeners) {
      try {
        listener(fakeEvent, { peerId: wcId, callbackId, ...envelope }, command);
      } catch (error) {
        log('ERROR', `${command.cmdName} 的 QQ IPC 监听器执行失败`, error);
      }
    }
  });
}

function adaptIpcArgs(commandName: string, args: unknown[]): unknown[] {
  const lower = commandName.toLowerCase();
  if (lower === 'nodeikernelprofileservice/fetchuserdetailinfo' && args.length === 4) {
    return [{
      callFrom: args[0],
      uid: args[1],
      source: args[2],
      bizList: args[3],
    }];
  }
  if (lower === 'nodeikernelmsgservice/sendmsg' && args.length === 4) {
    return [{
      msgId: args[0],
      peer: args[1],
      msgElements: args[2],
      msgAttributeInfos: args[3],
    }];
  }
  return args;
}

async function callIpcNtApi(wcId: number, commandName: string, args: unknown[]): Promise<unknown> {
  const ipcArgs = adaptIpcArgs(commandName, args);
  const result = await dispatchIpc(
    wcId,
    { type: 'request', eventName: 'ntApi' },
    buildCommand(commandName, [...ipcArgs, null]),
  );
  if (result.error) throw new Error(result.error);
  const data = result.cmdData;
  const code = extractApiErrorCode(data);
  if (code !== undefined && code !== 0) {
    throw new Error(`${commandName} 返回错误码 ${code}: ${safeJson(data)}`);
  }
  return data;
}

function currentNativeSession(): NativeWrapperSession | undefined {
  return getNativeWrapperSession(log);
}

function handleNativeSessionReset(reason: string): void {
  resetNativeWrapperSession(reason, log);
  nativeListenerAttached = false;
  cachedSelfUid = '';
  if (config.implementation === 'native') {
    scheduleNativeAttach(500);
  }
}

function maybeResetNativeSessionOnError(error: unknown): void {
  const text = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).toLowerCase();
  if (
    text.includes('is not valid')
    || text.includes('session is changed')
    || text.includes('wrapper_session')
    || text.includes('session destroyed')
  ) {
    handleNativeSessionReset(`调用异常触发重建 (${text.slice(0, 120)})`);
  }
}

function resolveNativeService(commandName: string): NativeService | undefined {
  const [serviceName] = commandName.split('/');
  const session = currentNativeSession();
  if (!session) return undefined;

  let service: unknown;
  try {
    switch (serviceName?.toLowerCase()) {
      case 'nodeikernelbuddyservice': service = session.getBuddyService(); break;
      case 'nodeikernelprofileservice': service = session.getProfileService(); break;
      case 'nodeikernelmsgservice': service = session.getMsgService(); break;
      case 'nodeikernelmsfservice': service = session.getMSFService(); break;
      case 'nodeikerneluixconvertservice': service = session.getUixConvertService(); break;
      default: throw new Error(`Native Wrapper 不支持服务：${serviceName ?? commandName}`);
    }
  } catch (error) {
    maybeResetNativeSessionOnError(error);
    if (error instanceof Error && error.message.startsWith('Native Wrapper 不支持服务')) throw error;
    return undefined;
  }

  return service !== null && (typeof service === 'object' || typeof service === 'function')
    ? service as NativeService
    : undefined;
}

async function callNativeNtApi(commandName: string, args: unknown[]): Promise<unknown> {
  const [, methodName] = commandName.split('/');
  const service = resolveNativeService(commandName);
  if (!service) throw new Error(`Native Wrapper 服务尚未就绪：${commandName}`);
  const method = methodName ? service[methodName] : undefined;
  if (typeof method !== 'function') throw new Error(`Native Wrapper 方法不存在：${commandName}`);

  let result: unknown;
  try {
    result = await Reflect.apply(method, service, args);
  } catch (error) {
    maybeResetNativeSessionOnError(error);
    throw error;
  }
  if (result === undefined || result === null) {
    throw new Error(`${commandName} 返回空结果（Native 对象未就绪或 Proxy 拆箱异常）`);
  }
  const code = extractApiErrorCode(result);
  if (code !== undefined && code !== 0) {
    throw new Error(`${commandName} 返回错误码 ${code}: ${safeJson(result)}`);
  }
  return result;
}

async function callNtApi(wcId: number, commandName: string, args: unknown[]): Promise<unknown> {
  if (config.implementation === 'native') {
    if (resolveNativeService(commandName)) return callNativeNtApi(commandName, args);
    const fallbackWindowId = wcId || nativeContextId();
    if (fallbackWindowId) {
      log('WARN', `Native 服务暂未就绪，自动回退至 IPC 调用：${commandName}`);
      return callIpcNtApi(fallbackWindowId, commandName, args);
    }
    return callNativeNtApi(commandName, args);
  }
  const targetWindowId = wcId || nativeContextId();
  if (!targetWindowId) throw new Error(`没有可用的 QQ IPC 窗口，无法调用 ${commandName}`);
  return callIpcNtApi(targetWindowId, commandName, args);
}

function parseStrictFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseStrictInteger(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toDigitsString(value: unknown, allowZero = false): string {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return '';
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return '';
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return '';
  if (!allowZero && text === '0') return '';
  return text;
}

function extractApiErrorCode(root: unknown, depth = 0): number | undefined {
  if (!root || typeof root !== 'object' || Array.isArray(root) || root instanceof Map || root instanceof Set || root instanceof Uint8Array) {
    return undefined;
  }
  const record = root as Record<string, unknown>;
  for (const name of ['result', 'retCode', 'retcode']) {
    const code = parseStrictInteger(record[name]);
    if (code !== undefined) return code;
  }
  if (depth >= 1) return undefined;
  for (const value of Object.values(record)) {
    const nested = extractApiErrorCode(value, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function findObject(
  root: unknown,
  predicate: (value: Record<string, unknown>) => boolean,
  depth = 0,
  seen = new WeakSet<object>(),
): Record<string, unknown> | undefined {
  if (!root || typeof root !== 'object' || depth > 8 || seen.has(root)) return undefined;
  seen.add(root);
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findObject(value, predicate, depth + 1, seen);
      if (found) return found;
    }
    return undefined;
  }
  if (root instanceof Uint8Array) return undefined;
  const record = root as Record<string, unknown>;
  if (!Array.isArray(root) && predicate(record)) return record;
  for (const value of Object.values(record)) {
    const found = findObject(value, predicate, depth + 1, seen);
    if (found) return found;
  }
  return undefined;
}

function findNumericField(
  root: unknown,
  names: string[],
  depth = 0,
  seen = new WeakSet<object>(),
): number | undefined {
  if (!root || typeof root !== 'object' || depth > 7 || seen.has(root)) return undefined;
  seen.add(root);
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findNumericField(value, names, depth + 1, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (root instanceof Uint8Array) return undefined;
  const record = root as Record<string, unknown>;
  for (const name of names) {
    const numeric = parseStrictFiniteNumber(record[name]);
    if (numeric !== undefined) return numeric;
  }
  for (const value of Object.values(record)) {
    const found = findNumericField(value, names, depth + 1, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findStringField(
  root: unknown,
  names: string[],
  maxDepth = 7,
  depth = 0,
  seen = new WeakSet<object>(),
): string {
  if (!root || typeof root !== 'object' || depth > maxDepth || seen.has(root)) return '';
  seen.add(root);
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findStringField(value, names, maxDepth, depth + 1, seen);
      if (found) return found;
    }
    return '';
  }
  if (root instanceof Uint8Array) return '';
  const record = root as Record<string, unknown>;
  for (const name of names) {
    const digits = toDigitsString(record[name], false);
    if (digits) return digits;
  }
  if (depth >= maxDepth) return '';
  for (const value of Object.values(record)) {
    const found = findStringField(value, names, maxDepth, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

function scalarDigitsString(root: unknown, fieldNames: string[], allowZero = false): string {
  const direct = toDigitsString(root, allowZero);
  if (direct) return direct;
  return findStringField(root, fieldNames);
}

function findMappedValue(
  root: unknown,
  key: string,
  depth = 0,
  seen = new WeakSet<object>(),
): string {
  if (!root || typeof root !== 'object' || depth > 7 || seen.has(root)) return '';
  seen.add(root);
  if (root instanceof Map) {
    const direct = toDigitsString(root.get(key), false);
    if (direct) return direct;
    for (const value of root.values()) {
      const found = findMappedValue(value, key, depth + 1, seen);
      if (found) return found;
    }
    return '';
  }
  if (root instanceof Uint8Array) return '';
  const record = root as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, key)) {
    const direct = toDigitsString(record[key], false);
    if (direct) return direct;
  }
  for (const value of Object.values(record)) {
    const found = findMappedValue(value, key, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

function findNotify(payload: unknown): FriendRequestNotify | undefined {
  return findObject(payload, value => Array.isArray(value.buddyReqs)) as FriendRequestNotify | undefined;
}

function findBuddyRequests(root: unknown, depth = 0, seen = new WeakSet<object>()): FriendRequest[] | undefined {
  if (!root || typeof root !== 'object' || depth > 8 || seen.has(root)) return undefined;
  seen.add(root);
  if (Array.isArray(root)) {
    if (!root.length && depth <= 1) return [];
    if (root.some(item => item && typeof item === 'object' && ('friendUid' in item || 'reqTime' in item))) {
      return root as FriendRequest[];
    }
    for (const item of root) {
      const found = findBuddyRequests(item, depth + 1, seen);
      if (found) return found;
    }
    return undefined;
  }
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findBuddyRequests(value, depth + 1, seen);
      if (found) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  if (Array.isArray(record.buddyReqs)) return record.buddyReqs as FriendRequest[];
  for (const value of Object.values(record)) {
    const found = findBuddyRequests(value, depth + 1, seen);
    if (found) return found;
  }
  return undefined;
}

function findDoubtNotify(root: unknown): DoubtFriendRequestNotify | undefined {
  return findObject(root, value => Array.isArray(value.doubtList)) as DoubtFriendRequestNotify | undefined;
}

function findDoubtRequests(root: unknown): DoubtFriendRequest[] | undefined {
  return findDoubtNotify(root)?.doubtList;
}

const UNREAD_COUNT_KEYS = ['unreadNum', 'unreadCnt', 'unreadCount', 'unreadNums', 'doubtUnreadNum', 'count', 'num'];
const IGNORED_UNREAD_CONTAINER_KEYS = new Set(['result', 'retCode', 'retcode', 'errCode', 'errMsg', 'code']);

function extractUnreadCount(
  root: unknown,
  allowBare = true,
  depth = 0,
  seen = new WeakSet<object>(),
): number | undefined {
  if (allowBare) {
    const bare = parseStrictInteger(root);
    if (bare !== undefined && bare >= 0) return bare;
  }
  if (!root || typeof root !== 'object' || depth > 6 || seen.has(root)) return undefined;
  seen.add(root);
  if (root instanceof Uint8Array) return undefined;
  if (Array.isArray(root)) {
    for (const item of root) {
      const found = extractUnreadCount(item, depth === 0, depth + 1, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (root instanceof Map) {
    for (const key of UNREAD_COUNT_KEYS) {
      const count = parseStrictInteger(root.get(key));
      if (count !== undefined && count >= 0) return count;
    }
    for (const [key, value] of root.entries()) {
      if (IGNORED_UNREAD_CONTAINER_KEYS.has(String(key))) continue;
      const found = extractUnreadCount(value, false, depth + 1, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  for (const key of UNREAD_COUNT_KEYS) {
    const count = parseStrictInteger(record[key]);
    if (count !== undefined && count >= 0) return count;
  }
  for (const [key, value] of Object.entries(record)) {
    if (IGNORED_UNREAD_CONTAINER_KEYS.has(key)) continue;
    const found = extractUnreadCount(value, false, depth + 1, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

function takePendingDoubtRequest(requestId: string): { count: number; expiresAt: number; recentOnly: boolean } | undefined {
  const now = Date.now();
  for (const [id, pending] of pendingDoubtRequests) {
    if (pending.expiresAt < now) pendingDoubtRequests.delete(id);
  }
  let matched: { count: number; expiresAt: number; recentOnly: boolean } | undefined;
  if (requestId) {
    const exact = pendingDoubtRequests.get(requestId);
    if (exact) {
      pendingDoubtRequests.delete(requestId);
      matched = exact;
    }
  }
  // QQ 可能重写 reqId，或在 Native/IPC 的某一层丢失它；单请求模式下可安全回退。
  if (!matched && pendingDoubtRequests.size === 1) {
    const fallback = pendingDoubtRequests.entries().next().value as [string, { count: number; expiresAt: number; recentOnly: boolean }] | undefined;
    if (fallback) {
      pendingDoubtRequests.delete(fallback[0]);
      if (requestId && requestId !== fallback[0]) {
        log('DEBUG', `QQ 返回的过滤申请 reqId 已变化，按唯一等待请求匹配：发送=${fallback[0]} 返回=${requestId}`);
      }
      matched = fallback[1];
    }
  }
  if (matched && pendingDoubtRequests.size === 0) {
    schedulePendingDoubtSync();
  }
  return matched;
}

function normalizeDoubtRequest(request: DoubtFriendRequest): FriendRequest {
  return {
    ...request,
    guardRequestKind: 'doubt',
    friendUid: request.uid,
    friendNick: request.nick,
    extWords: request.msg || request.reason,
    reqTime: request.reqTime,
  };
}

function isRecentDoubtRequest(request: DoubtFriendRequest): boolean {
  const rawTime = parseStrictFiniteNumber(request.reqTime);
  if (rawTime === undefined || rawTime <= 0) return false;
  const milliseconds = rawTime < 10_000_000_000 ? rawTime * 1_000 : rawTime;
  const now = Date.now();
  return milliseconds >= now - DOUBT_STARTUP_LOOKBACK_MS && milliseconds <= now + DOUBT_FUTURE_CLOCK_SKEW_MS;
}

function buildRequestKey(request: FriendRequest): string {
  const uid = String(request.friendUid ?? '').trim();
  const reqTime = toDigitsString(request.reqTime, false);
  if (!uid || !reqTime) return '';
  return `${request.guardRequestKind ?? 'normal'}:${uid}:${reqTime}`;
}

function isIncomingUnreadRequest(request: FriendRequest): boolean {
  if (!request.friendUid || request.isInitiator) return false;
  if (request.guardRequestKind === 'doubt') return Boolean(toDigitsString(request.reqTime, false));
  if (request.isUnread !== true) return false;
  // 13 = KMEINITIATORWAITPEERCONFIRM，需要作为待确认申请处理。
  return !request.isDecide || request.reqType === 13;
}

function calculateLevel(level: QQLevel): number | undefined {
  const penguin = parseStrictFiniteNumber(level.penguinNum);
  const crown = parseStrictFiniteNumber(level.crownNum);
  const sun = parseStrictFiniteNumber(level.sunNum);
  const moon = parseStrictFiniteNumber(level.moonNum);
  const star = parseStrictFiniteNumber(level.starNum);
  const defined = [penguin, crown, sun, moon, star].filter((value): value is number => value !== undefined);
  if (!defined.length || defined.some(value => value < 0)) return undefined;
  return (penguin ?? 0) * 256
    + (crown ?? 0) * 64
    + (sun ?? 0) * 16
    + (moon ?? 0) * 4
    + (star ?? 0);
}

function isLevelHidden(profile: unknown): boolean {
  const flagsObject = findObject(profile, value => 'isHideQQLevel' in value);
  if (!flagsObject) return false;
  const flag = flagsObject.isHideQQLevel;
  return flag === true || flag === 1 || flag === '1' || flag === 'true';
}

function extractLevel(profile: unknown): number | undefined {
  const hidden = isLevelHidden(profile);
  const levelObject = findObject(profile, value => {
    const names = ['penguinNum', 'crownNum', 'sunNum', 'moonNum', 'starNum'];
    return names.some(name => name in value);
  });
  if (levelObject) {
    const calculated = calculateLevel(levelObject as QQLevel);
    if (calculated !== undefined) {
      if (calculated === 0 && hidden) return undefined;
      return calculated;
    }
  }
  const direct = findNumericField(profile, ['qqLevel', 'qq_level']);
  if (direct !== undefined && direct >= 0) {
    if (direct === 0 && hidden) return undefined;
    return direct;
  }
  return undefined;
}

async function resolveUin(wcId: number, request: FriendRequest): Promise<string> {
  const direct = findStringField(request, ['friendUin', 'uin', 'userUin', 'user_id'], 0);
  if (direct) {
    log('DEBUG', `从申请载荷直接获取 UIN=${direct}`, { uid: request.friendUid });
    return direct;
  }
  const uid = String(request.friendUid ?? '');
  if (!uid) return '';

  for (const [command, args] of [
    ['nodeIKernelUixConvertService/getUin', [[uid]]],
    ['nodeIKernelProfileService/getUinByUid', ['FriendsServiceImpl', [uid]]],
  ] as const) {
    try {
      const data = await callNtApi(wcId, command, [...args]);
      const mapped = findMappedValue(data, uid);
      if (mapped) {
        log('DEBUG', `${command} 按 UID 映射解析 UIN=${mapped}`, { uid });
        return mapped;
      }
      const uin = findStringField(data, ['uin', 'userUin', uid]);
      if (uin) {
        log('DEBUG', `${command} 解析 UIN=${uin}`, { uid });
        return uin;
      }
    } catch (error) {
      log('DEBUG', `${command} 未能解析 UIN`, error);
    }
  }
  return '';
}

async function queryLevel(wcId: number, uid: string, uin: string): Promise<number | undefined> {
  const safeUin = toDigitsString(uin, false);
  const calls: Array<[string, unknown[]]> = [];
  if (safeUin) calls.push(['nodeIKernelProfileService/getUserDetailInfoByUin', [safeUin]]);
  calls.push(
    ['nodeIKernelProfileService/getUserDetailInfo', [uid]],
    ['nodeIKernelProfileService/getCoreAndBaseInfo', ['QQFriendLevelGuard', [uid]]],
    ['nodeIKernelProfileService/fetchUserDetailInfo', ['BuddyProfileStore', [uid], 0, [0]]],
  );

  let sawZeroLevel = false;
  let sawHiddenLevel = false;
  for (const [command, args] of calls) {
    try {
      const profile = await callNtApi(wcId, command, args);
      if (isLevelHidden(profile)) sawHiddenLevel = true;
      const level = extractLevel(profile);
      if (level !== undefined && level > 0) {
        log('DEBUG', `${command} 命中等级=${level}`, { uid, uin: safeUin });
        return level;
      }
      if (level === 0) {
        sawZeroLevel = true;
        log('DEBUG', `${command} 返回 0 级，继续查后续接口确认`, { uid, uin: safeUin });
      }
    } catch (error) {
      log('DEBUG', `${command} 未返回等级`, error);
    }
  }
  if (sawHiddenLevel) {
    log('DEBUG', '资料标记隐藏 QQ 等级，按未知等级处理', { uid, uin: safeUin });
    return undefined;
  }
  return sawZeroLevel ? 0 : undefined;
}

async function approveRequest(wcId: number, request: FriendRequest, accept: boolean): Promise<void> {
  const safeReqTime = toDigitsString(request.reqTime, false);
  if (!safeReqTime) throw new Error('好友申请缺少有效数字 reqTime，已中止 approvalFriendRequest');
  await callNtApi(wcId, 'nodeIKernelBuddyService/approvalFriendRequest', [{
    friendUid: String(request.friendUid),
    reqTime: safeReqTime,
    accept,
  }]);
}

async function rejectRequest(wcId: number, request: FriendRequest): Promise<void> {
  if (request.guardRequestKind !== 'doubt') {
    await approveRequest(wcId, request, false);
    return;
  }

  const uid = String(request.friendUid ?? '').trim();
  if (!uid) throw new Error('被过滤好友申请缺少 UID，无法删除');
  await callNtApi(wcId, 'nodeIKernelBuddyService/delDoubtBuddyReq', [uid]);
}

async function sendText(wcId: number, uid: string, message: string, chatType: number): Promise<void> {
  if (!message.trim()) return;
  const serverTimeResult = await callNtApi(wcId, 'nodeIKernelMSFService/getServerTime', []);
  const serverTime = scalarDigitsString(serverTimeResult, ['serverTime', 'time'], false);
  if (!serverTime) throw new Error('无法获取有效的 QQ 服务器时间，未发送消息');
  const uniqueIdResult = await callNtApi(wcId, 'nodeIKernelMsgService/generateMsgUniqueId', [chatType, serverTime]);
  const messageUniqueId = scalarDigitsString(uniqueIdResult, ['msgId', 'messageId', 'uniqueId'], false);
  if (!messageUniqueId) throw new Error('无法生成有效的 QQ 消息唯一 ID，未发送消息');

  const peer = { chatType, peerUid: uid, guildId: '' };
  const elements = [{
    elementType: 1,
    elementId: '',
    textElement: {
      content: message,
      atType: 0,
      atUid: '',
      atTinyId: '',
      atNtUid: '',
    },
  }];
  await callNtApi(wcId, 'nodeIKernelMsgService/sendMsg', [messageUniqueId, peer, elements, new Map()]);
}

function findUidField(root: unknown, names: string[], depth = 0, seen = new WeakSet<object>()): string {
  if (!root || typeof root !== 'object' || depth > 6 || seen.has(root)) return '';
  seen.add(root);
  if (root instanceof Uint8Array) return '';
  const record = root as Record<string, unknown>;
  for (const name of names) {
    const value = String(record[name] ?? '').trim();
    if (value.startsWith('u_') && value.length > 2) return value;
  }
  for (const value of Object.values(record)) {
    const found = findUidField(value, names, depth + 1, seen);
    if (found) return found;
  }
  return '';
}

async function resolveSelfUid(wcId: number): Promise<string> {
  const authData = (globalThis as typeof globalThis & { authData?: { uid?: string } }).authData;
  const globalUid = String(authData?.uid ?? '').trim();
  if (globalUid.startsWith('u_') && globalUid.length > 2) {
    cachedSelfUid = globalUid;
    return globalUid;
  }
  if (cachedSelfUid) return cachedSelfUid;

  const targetWindowId = wcId || nativeContextId();
  if (!targetWindowId) return '';
  try {
    const result = await dispatchIpc(
      targetWindowId,
      { type: 'request', eventName: 'GlobalDataApi' },
      { cmdName: 'fetchAuthData', cmdType: 'invoke', payload: [] },
    );
    const fetchedUid = findUidField(result.cmdData ?? result, ['uid', 'selfUid']);
    if (fetchedUid) {
      cachedSelfUid = fetchedUid;
      return fetchedUid;
    }
  } catch (error) {
    log('DEBUG', '通过 GlobalDataApi/fetchAuthData 获取 selfUid 失败', error);
  }
  return '';
}

async function sendFriendRequestReply(wcId: number, request: FriendRequest, message: string): Promise<void> {
  const uid = String(request.friendUid);
  const selfUid = await resolveSelfUid(wcId);
  const tempChat = {
    chatType: 101,
    peerUid: uid,
    peerNickname: String(request.friendNick ?? ''),
    fromGroupCode: String(request.groupCode ?? '0'),
    sig: request.sig instanceof Uint8Array ? request.sig : String(request.sig ?? ''),
    selfPhone: '',
    selfUid,
    gameSession: {
      nickname: '',
      gameAppId: '',
      selfTinyId: '',
      peerRoleId: '',
      peerOpenId: '',
    },
  };
  log('DEBUG', `正在建立好友验证临时会话：${uid}`, {
    chatType: 101,
    selfUid: tempChat.selfUid,
    peerUid: uid,
  });
  await callNtApi(wcId, 'nodeIKernelMsgService/prepareTempChat', [tempChat]);
  await delay(200);
  const info = await callNtApi(wcId, 'nodeIKernelMsgService/getTempChatInfo', [101, uid]);
  log('DEBUG', `好友验证临时会话已就绪：${uid}`, info);
  await sendText(wcId, uid, message, 101);
}

const BLOCK_BOOL_KEYS = ['isBlocked', 'isBlock', 'blocked', 'block'];
const BLOCK_WRAPPER_KEYS = ['data', 'result'];
const IGNORED_BOOL_KEYS = new Set(['isSuccess', 'success', 'ok']);

function extractBoolean(root: unknown, depth = 0, seen = new WeakSet<object>()): boolean | undefined {
  if (typeof root === 'boolean') return root;
  if (!root || typeof root !== 'object' || depth > 4 || seen.has(root)) return undefined;
  seen.add(root);
  if (root instanceof Uint8Array) return undefined;
  if (root instanceof Map) {
    for (const key of BLOCK_BOOL_KEYS) {
      const value = root.get(key);
      if (typeof value === 'boolean') return value;
    }
    for (const value of root.values()) {
      const found = extractBoolean(value, depth + 1, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  for (const key of BLOCK_BOOL_KEYS) {
    if (typeof record[key] === 'boolean') return record[key];
  }
  for (const key of BLOCK_WRAPPER_KEYS) {
    if (key in record) {
      const found = extractBoolean(record[key], depth + 1, seen);
      if (found !== undefined) return found;
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (IGNORED_BOOL_KEYS.has(key) || BLOCK_WRAPPER_KEYS.includes(key)) continue;
    const found = extractBoolean(value, depth + 1, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function setBlocked(wcId: number, uid: string): Promise<void> {
  await callNtApi(wcId, 'nodeIKernelBuddyService/setBlock', [uid, true]);
  await delay(150);
  let status = await callNtApi(wcId, 'nodeIKernelBuddyService/isBlocked', [uid]);
  let blocked = extractBoolean(status);
  if (blocked === true) return;
  if (blocked === undefined) {
    await delay(200);
    status = await callNtApi(wcId, 'nodeIKernelBuddyService/isBlocked', [uid]);
    blocked = extractBoolean(status);
    if (blocked === true) return;
    if (blocked === undefined) {
      log('WARN', `isBlocked 未返回明确布尔结果，但 setBlock 已成功，降级确认：${uid}`, status);
      return;
    }
  }
  throw new Error(`QQ 校验返回未拉黑状态：${uid}`);
}

async function deleteAndBlock(wcId: number, uid: string, autoBlock: boolean): Promise<void> {
  try {
    await callNtApi(wcId, 'nodeIKernelBuddyService/delBuddy', [{
      friendUid: uid,
      tempBlock: autoBlock,
      tempBothDel: true,
    }]);
    if (autoBlock) {
      await delay(150);
      const status = await callNtApi(wcId, 'nodeIKernelBuddyService/isBlocked', [uid]);
      if (extractBoolean(status) !== true) await setBlocked(wcId, uid);
    }
  } catch (error) {
    if (!autoBlock) throw error;
    log('WARN', '删除好友并拉黑调用失败，改用 setBlock', error);
    await setBlocked(wcId, uid);
  }
}

async function replyRejectBlock(
  wcId: number,
  request: FriendRequest,
  uin: string,
  requestKey: string,
  cfg: GuardConfig,
): Promise<ProcessingResult> {
  const failures: Array<{ step: 'reply' | 'reject' | 'block'; error: unknown }> = [];
  const replyMessage = cfg.autoReply ? cfg.rejectMessage : '';
  let replyStatus: ReplyStatus = cfg.autoReply ? 'empty' : 'disabled';

  if (cfg.autoReply && replyMessage.trim()) {
    const alreadyRepliedAt = repliedRequestKeys.get(requestKey);
    if (alreadyRepliedAt && Date.now() - alreadyRepliedAt <= REPLIED_KEY_TTL_MS) {
      replyStatus = 'success';
      log('DEBUG', `检测到该申请已发送过临时回复，跳过重复发送：${uin || request.friendUid}`);
    } else {
      try {
        await sendFriendRequestReply(wcId, request, replyMessage);
        replyStatus = 'success';
        repliedRequestKeys.set(requestKey, Date.now());
        log('INFO', `已通过好友验证临时会话回复：${uin || request.friendUid}`);
      } catch (error) {
        replyStatus = 'failed';
        failures.push({ step: 'reply', error });
        log('ERROR', `好友验证临时消息发送失败，仍继续拒绝和拉黑：${uin || request.friendUid}`, error);
      }
      await delay(cfg.operationDelayMs);
    }
  }

  try {
    await rejectRequest(wcId, request);
    log('INFO', request.guardRequestKind === 'doubt'
      ? `已提交拒绝并清理被过滤好友申请：${uin || request.friendUid}`
      : `已拒绝好友申请：${uin || request.friendUid}`);
  } catch (error) {
    failures.push({ step: 'reject', error });
    log('WARN', `拒绝调用失败或申请已处理，继续尝试拉黑：${uin || request.friendUid}`, error);
  }

  if (cfg.autoBlock) {
    await delay(cfg.operationDelayMs);
    try {
      await setBlocked(wcId, String(request.friendUid));
      log('INFO', `已加入 QQ 黑名单：${uin || request.friendUid}`);
    } catch (error) {
      failures.push({ step: 'block', error });
      log('ERROR', `加入 QQ 黑名单失败：${uin || request.friendUid}`, error);
    }
  } else {
    log('INFO', `自动拉黑已关闭，仅拒绝申请：${uin || request.friendUid}`);
  }

  const criticalFailures = failures.filter(failure => failure.step !== 'reply');
  if (criticalFailures.length) {
    throw new Error(`拒绝/拉黑存在失败步骤：${safeJson(criticalFailures)}`);
  }
  if (failures.length) {
    log('WARN', `申请已拒绝并按配置拉黑，但临时回复发送失败：${uin || request.friendUid}`);
  }
  return {
    replyMessage,
    replyStatus,
    rejectStatus: 'success',
    blockStatus: cfg.autoBlock ? 'success' : 'disabled',
  };
}

async function notifyThenBlock(
  wcId: number,
  request: FriendRequest,
  uin: string,
  requestKey: string,
  cfg: GuardConfig,
): Promise<ProcessingResult> {
  if (!cfg.autoReply || !cfg.rejectMessage.trim() || request.guardRequestKind === 'doubt') {
    return replyRejectBlock(wcId, request, uin, requestKey, cfg);
  }
  const uid = String(request.friendUid);
  try {
    await approveRequest(wcId, request, true);
    log('INFO', `为确保消息送达，已临时同意好友申请：${uin || uid}`);
  } catch (error) {
    // 如果上次运行已同意但后续步骤失败，允许从发送/拉黑步骤继续恢复。
    log('WARN', `同意调用失败或申请已处理，继续尝试发送并拉黑：${uin || uid}`, error);
  }

  let replyStatus: ReplyStatus = 'success';
  const alreadyRepliedAt = repliedRequestKeys.get(requestKey);
  if (alreadyRepliedAt && Date.now() - alreadyRepliedAt <= REPLIED_KEY_TTL_MS) {
    log('DEBUG', `检测到该申请已发送过通知消息，跳过重复发送：${uin || uid}`);
  } else {
    await delay(cfg.operationDelayMs);
    try {
      await sendText(wcId, uid, cfg.rejectMessage, 1);
      repliedRequestKeys.set(requestKey, Date.now());
      log('INFO', `指定消息已发送：${uin || uid}`);
    } catch (error) {
      replyStatus = 'failed';
      log('ERROR', `临时好友消息发送失败，仍继续删除并拉黑：${uin || uid}`, error);
    }
  }

  await delay(cfg.operationDelayMs);
  await deleteAndBlock(wcId, uid, cfg.autoBlock);
  log('INFO', cfg.autoBlock
    ? `已删除并加入 QQ 黑名单：${uin || uid}`
    : `已删除临时好友，自动拉黑已关闭：${uin || uid}`);
  return {
    replyMessage: cfg.rejectMessage,
    replyStatus,
    rejectStatus: 'success',
    blockStatus: cfg.autoBlock ? 'success' : 'disabled',
  };
}

async function handleRequest(wcId: number, request: FriendRequest): Promise<void> {
  const cfg: GuardConfig = { ...config };
  if (!cfg.enabled || !isIncomingUnreadRequest(request)) return;
  if (request.guardRequestKind === 'doubt' && !cfg.handleFilteredRequests) {
    log('INFO', `被过滤申请处理已关闭，保留申请：${request.friendUid}`);
    return;
  }

  const uid = String(request.friendUid ?? '').trim();
  const requestTime = toDigitsString(request.reqTime, false);
  if (!uid || !requestTime) {
    log('WARN', '好友申请缺少有效 UID 或数字 reqTime，忽略以防误操作', { uid, reqTime: request.reqTime });
    return;
  }

  const requestKey = `${request.guardRequestKind ?? 'normal'}:${uid}:${requestTime}`;
  if (processed.has(requestKey)) return;

  const backoffUntil = unknownLevelBackoff.get(requestKey);
  if (backoffUntil && Date.now() < backoffUntil) {
    log('DEBUG', `申请处于未知等级退避窗口内，跳过重复查资料：${requestKey}`);
    return;
  }

  const uin = await resolveUin(wcId, request);
  const level = await queryLevel(wcId, uid, uin);
  log('INFO', `${request.guardRequestKind === 'doubt' ? '收到被过滤好友申请' : '收到好友申请'}：QQ=${uin || '未知'} UID=${uid} 等级=${level ?? '未知'}`);

  if (level === undefined && cfg.unknownLevelPolicy === 'ignore') {
    unknownLevelBackoff.set(requestKey, Date.now() + UNKNOWN_LEVEL_BACKOFF_MS);
    log('WARN', `无法核对 QQ 等级，按配置保留申请：${uin || uid}`);
    return;
  }
  if (level !== undefined && level >= cfg.minimumLevel) {
    log('INFO', `QQ 等级 ${level} 不低于门槛 ${cfg.minimumLevel}，保留申请：${uin || uid}`);
    processed.set(requestKey, Date.now());
    saveState();
    return;
  }

  try {
    const result = cfg.workflow === 'notify_then_block'
      ? await notifyThenBlock(wcId, request, uin, requestKey, cfg)
      : await replyRejectBlock(wcId, request, uin, requestKey, cfg);
    appendHistory({
      id: requestKey,
      qq: uin,
      uid,
      nickname: String(request.friendNick ?? ''),
      avatarUrl: uin ? `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(uin)}&s=100` : '',
      level: level ?? null,
      source: request.guardRequestKind === 'doubt' ? 'filtered' : 'normal',
      requestTime: normalizeRequestTime(requestTime),
      handledTime: new Date().toISOString(),
      ...result,
    });
    processed.set(requestKey, Date.now());
    repliedRequestKeys.delete(requestKey);
    unknownLevelBackoff.delete(requestKey);
    saveState();
  } catch (error) {
    log('ERROR', `处理好友申请失败，未标记为已处理，后续事件可重试：${uin || uid}`, error);
  }
}

function enqueueBuddyRequests(wcId: number, requests: FriendRequest[], source: string): void {
  let queued = 0;
  for (const request of requests) {
    if (!isIncomingUnreadRequest(request)) continue;
    const key = buildRequestKey(request);
    if (!key || processed.has(key) || queuedRequestKeys.has(key)) continue;
    queuedRequestKeys.add(key);
    queued += 1;
    workQueue = workQueue
      .then(() => handleRequest(wcId, request))
      .catch(error => log('ERROR', '好友申请任务队列异常', error))
      .finally(() => {
        queuedRequestKeys.delete(key);
      });
  }
  const summaryKey = `${wcId}:${source}:${requests.length}:${queued}`;
  const now = Date.now();
  if (queued || now - (listSummaryTimestamps.get(summaryKey) ?? 0) >= LIST_SUMMARY_COOLDOWN_MS) {
    listSummaryTimestamps.set(summaryKey, now);
    log('INFO', `${source}：返回 ${requests.length} 条申请，匹配 ${queued} 条待处理申请`);
  }
}

function enqueueDoubtRequests(wcId: number, requests: DoubtFriendRequest[], requestedCount: number, recentOnly = false): void {
  const candidates = recentOnly ? requests.filter(isRecentDoubtRequest) : requests;
  const selected = candidates.slice(0, Math.min(requestedCount, candidates.length));
  enqueueBuddyRequests(
    wcId,
    selected.map(normalizeDoubtRequest),
    recentOnly ? '被过滤好友申请启动恢复结果' : '被过滤好友申请同步结果',
  );
}

function schedulePendingBuddySync(): void {
  if (!pendingBuddySync || buddyPullInFlight || buddySyncTimer) return;
  const waitMs = Math.max(50, BUDDY_PULL_COOLDOWN_MS - (Date.now() - lastBuddyPullTimestamp));
  buddySyncTimer = setTimeout(() => {
    buddySyncTimer = undefined;
    const next = pendingBuddySync;
    pendingBuddySync = undefined;
    if (next) void requestBuddyList(next.wcId, next.reason);
  }, waitMs);
  buddySyncTimer.unref();
}

async function requestBuddyList(wcId: number, reason: string): Promise<void> {
  if (!config.enabled) return;
  const now = Date.now();
  if (buddyPullInFlight || now - lastBuddyPullTimestamp < BUDDY_PULL_COOLDOWN_MS) {
    pendingBuddySync = {
      wcId: wcId || pendingBuddySync?.wcId || 0,
      reason,
    };
    schedulePendingBuddySync();
    log('DEBUG', `普通好友申请同步处于冷却或进行中，已登记尾随补扫：${reason}`);
    return;
  }

  buddyPullInFlight = true;
  lastBuddyPullTimestamp = now;
  try {
    log('INFO', `检测到${reason}，正在同步好友申请列表`);
    const result = await callNtApi(wcId, 'nodeIKernelBuddyService/getBuddyReq', []);
    const requests = findBuddyRequests(result);
    if (requests) enqueueBuddyRequests(wcId, requests, '好友申请列表同步结果');
    else log('INFO', 'getBuddyReq 已返回；申请详情将由 QQ 的变化回调异步送达');
  } catch (error) {
    lastBuddyPullTimestamp = Math.max(0, Date.now() - BUDDY_PULL_COOLDOWN_MS + FAILED_PULL_RETRY_MS);
    log('ERROR', '同步好友申请列表失败', error);
  } finally {
    buddyPullInFlight = false;
    schedulePendingBuddySync();
  }
}

function schedulePendingDoubtSync(): void {
  if (!pendingDoubtSync || doubtPullInFlight || pendingDoubtRequests.size > 0 || doubtSyncTimer) return;
  const waitMs = Math.max(50, BUDDY_PULL_COOLDOWN_MS - (Date.now() - lastDoubtPullTimestamp));
  doubtSyncTimer = setTimeout(() => {
    doubtSyncTimer = undefined;
    const next = pendingDoubtSync;
    pendingDoubtSync = undefined;
    if (next) void requestDoubtList(next.wcId, next.count, next.reason, next.recentOnly);
  }, waitMs);
  doubtSyncTimer.unref();
}

async function requestDoubtList(wcId: number, count: number, reason: string, recentOnly = false): Promise<void> {
  if (!config.enabled || !config.handleFilteredRequests) return;
  const safeCount = Math.max(0, Math.min(100, Math.floor(count)));
  if (!safeCount) return;

  const now = Date.now();
  for (const [requestId, pending] of pendingDoubtRequests) {
    if (pending.expiresAt <= now) pendingDoubtRequests.delete(requestId);
  }
  if (doubtPullInFlight || pendingDoubtRequests.size > 0 || now - lastDoubtPullTimestamp < BUDDY_PULL_COOLDOWN_MS) {
    pendingDoubtSync = pendingDoubtSync
      ? {
          wcId: wcId || pendingDoubtSync.wcId,
          count: Math.max(pendingDoubtSync.count, safeCount),
          reason: pendingDoubtSync.recentOnly && !recentOnly
            ? reason
            : (pendingDoubtSync.reason.includes(reason) ? pendingDoubtSync.reason : `${pendingDoubtSync.reason} / ${reason}`),
          recentOnly: pendingDoubtSync.recentOnly && recentOnly,
        }
      : { wcId, count: safeCount, reason, recentOnly };
    schedulePendingDoubtSync();
    log('DEBUG', `被过滤申请同步已有进行中或处于冷却，已登记尾随补扫：${reason}`, {
      count: pendingDoubtSync.count,
      recentOnly: pendingDoubtSync.recentOnly,
    });
    return;
  }

  doubtPullInFlight = true;
  lastDoubtPullTimestamp = now;
  const reqId = `${now}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
  pendingDoubtRequests.set(reqId, { count: safeCount, expiresAt: now + 30_000, recentOnly });
  setTimeout(() => {
    if (!pendingDoubtRequests.delete(reqId)) return;
    log('WARN', `被过滤申请同步等待回调超时：${reason}`);
    schedulePendingDoubtSync();
  }, 30_050).unref();

  try {
    log('INFO', `检测到${reason}，正在同步 ${safeCount} 条被过滤好友申请`);
    const result = await callNtApi(wcId, 'nodeIKernelBuddyService/getDoubtBuddyReq', [reqId, safeCount, '']);
    const requests = findDoubtRequests(result);
    if (requests) {
      pendingDoubtRequests.delete(reqId);
      enqueueDoubtRequests(wcId, requests, safeCount, recentOnly);
    }
  } catch (error) {
    pendingDoubtRequests.delete(reqId);
    lastDoubtPullTimestamp = Math.max(0, Date.now() - BUDDY_PULL_COOLDOWN_MS + FAILED_PULL_RETRY_MS);
    log('ERROR', '同步被过滤好友申请失败', error);
  } finally {
    doubtPullInFlight = false;
    schedulePendingDoubtSync();
  }
}

async function syncUnreadDoubtRequests(wcId: number, reason: string, hintedCount?: number): Promise<void> {
  if (!config.enabled || !config.handleFilteredRequests) return;
  try {
    if (hintedCount !== undefined) {
      const count = Math.max(0, Math.floor(hintedCount));
      if (count > 0) await requestDoubtList(wcId, count, reason);
      else log('DEBUG', `${reason}：没有未读的被过滤好友申请`, { hintedCount });
      return;
    }
    const result = await callNtApi(wcId, 'nodeIKernelBuddyService/getDoubtBuddyUnreadNum', []);
    const count = extractUnreadCount(result, true);
    if (count !== undefined && count > 0) {
      await requestDoubtList(wcId, count, reason);
    } else if (count === 0) {
      log('DEBUG', `${reason}：没有未读的被过滤好友申请`, result);
    } else {
      log('DEBUG', `${reason}：getDoubtBuddyUnreadNum 已返回，等待异步未读回调或启动恢复`, result);
    }
  } catch (error) {
    log('ERROR', '读取被过滤好友申请未读数失败', error);
  }
}

function parseQqWindowId(channel: string): number | undefined {
  const match = /^RM_IPCFROM_MAIN(\d+)$/.exec(channel);
  if (!match) return undefined;
  const wcId = Number(match[1]);
  return Number.isSafeInteger(wcId) && wcId > 0 ? wcId : undefined;
}

function windowPriority(url: string): number {
  const lower = url.toLowerCase();
  if (lower.includes('#/main')) return 0;
  if (lower.includes('newlogin') || lower.includes('hiddenwindow')) return 2;
  return 1;
}

function activeQqWindowIds(): number[] {
  return webContents.getAllWebContents()
    .filter(contents => !contents.isDestroyed() && ipcMain.listenerCount(`RM_IPCFROM_RENDERER${contents.id}`) > 0)
    .sort((left, right) => {
      const leftUrl = (() => { try { return left.getURL(); } catch { return ''; } })();
      const rightUrl = (() => { try { return right.getURL(); } catch { return ''; } })();
      return windowPriority(leftUrl) - windowPriority(rightUrl);
    })
    .map(contents => contents.id);
}

function nativeContextId(): number {
  return activeQqWindowIds()[0] ?? 0;
}

function processDoubtChange(wcId: number, payload: unknown): void {
  const notify = findDoubtNotify(payload);
  const requests = notify?.doubtList;
  if (!requests) {
    log('DEBUG', '捕获被过滤好友申请事件，但未解析到申请列表', summarizeBuddyEvent(payload));
    return;
  }
  const pending = takePendingDoubtRequest(String(notify?.reqId ?? ''));
  if (pending) {
    enqueueDoubtRequests(wcId, requests, pending.count, pending.recentOnly);
    return;
  }
  log('DEBUG', '捕获被过滤好友申请列表，但它不是本插件针对未读记录发起的同步，已安全忽略', summarizeBuddyEvent(payload));
}

function processBuddyChange(wcId: number, payload: unknown, source: string): void {
  const notify = findNotify(payload);
  const requests = notify?.buddyReqs ?? findBuddyRequests(payload);
  if (!requests) {
    log('WARN', '已捕获好友申请变化事件，但未能解析申请列表；可开启调试日志后复现', summarizeBuddyEvent(payload));
    void requestBuddyList(wcId, '好友申请变化事件');
    return;
  }
  enqueueBuddyRequests(wcId, requests, source);
}

function summarizeBuddyEvent(payload: unknown): unknown {
  const doubt = findDoubtNotify(payload);
  if (doubt) {
    return {
      reqId: String(doubt.reqId ?? ''),
      count: doubt.doubtList?.length ?? 0,
      requests: doubt.doubtList?.slice(0, 5).map(request => ({ uid: request.uid, reqTime: request.reqTime })),
    };
  }
  const buddy = findNotify(payload);
  if (buddy) return { unreadNums: buddy.unreadNums, count: buddy.buddyReqs?.length ?? 0 };
  return payload;
}

class NativeBuddyListener {
  onBuddyReqChange(notify: unknown): void {
    try {
      if (!config.enabled || config.implementation !== 'native') return;
      log('DEBUG', 'Native onBuddyReqChange', summarizeBuddyEvent(notify));
      processBuddyChange(nativeContextId(), notify, 'Native 普通好友申请事件');
    } catch (error) {
      log('ERROR', 'Native onBuddyReqChange 处理异常', error);
    }
  }

  onBuddyReqUnreadCntChange(unreadCnt?: unknown): void {
    try {
      if (!config.enabled || config.implementation !== 'native') return;
      const count = extractUnreadCount(unreadCnt, true);
      log('DEBUG', 'Native onBuddyReqUnreadCntChange', { unreadCnt: count ?? unreadCnt });
      if (count === 0) return;
      void requestBuddyList(nativeContextId(), 'Native 好友申请未读数变化');
    } catch (error) {
      log('ERROR', 'Native onBuddyReqUnreadCntChange 处理异常', error);
    }
  }

  onDoubtBuddyReqChange(notify: unknown): void {
    try {
      if (!config.enabled || config.implementation !== 'native' || !config.handleFilteredRequests) return;
      log('DEBUG', 'Native onDoubtBuddyReqChange', summarizeBuddyEvent(notify));
      processDoubtChange(nativeContextId(), notify);
    } catch (error) {
      log('ERROR', 'Native onDoubtBuddyReqChange 处理异常', error);
    }
  }

  onDoubtBuddyReqUnreadNumChange(count?: unknown): void {
    try {
      if (!config.enabled || config.implementation !== 'native' || !config.handleFilteredRequests) return;
      const parsed = extractUnreadCount(count, true);
      log('DEBUG', 'Native onDoubtBuddyReqUnreadNumChange', { unreadNum: parsed ?? count });
      if (parsed === 0) return;
      void syncUnreadDoubtRequests(nativeContextId(), 'Native 被过滤好友申请未读数变化', parsed);
    } catch (error) {
      log('ERROR', 'Native onDoubtBuddyReqUnreadNumChange 处理异常', error);
    }
  }

  onBuddyListChangedV2(): void {}
  onBuddyAiAuthListChanged(): void {}
  onBuddyDeleted(): void {}
  onBuddyInfo(): void {}
  onAddBuddyNeedVerify(): void {}
  onAddMeSettingChanged(): void {}
  onAvatarUrlUpdated(): void {}
  onBlockChanged(): void {}
  onBuddyDetailInfoChange(): void {}
  onBuddyInfoChange(): void {}
  onBuddyListChange(): void {}
  onBuddyRemarkUpdated(): void {}
  onCheckBuddySettingResult(): void {}
  onDelBatchBuddyInfos(): void {}
  onNickUpdated(): void {}
  onSmartInfos(): void {}
  onSpacePermissionInfos(): void {}
}

const noopBuddyCallback = (): void => {};
const boundBuddyMethods = new Map<PropertyKey, unknown>();
const nativeBuddyListener = new Proxy(new NativeBuddyListener(), {
  get(target, property, receiver) {
    if (property === 'constructor') return target.constructor;
    if (boundBuddyMethods.has(property)) return boundBuddyMethods.get(property);
    const existing = Reflect.get(target, property, receiver);
    if (typeof existing === 'function') {
      const bound = existing.bind(target);
      boundBuddyMethods.set(property, bound);
      return bound;
    }
    if (existing !== undefined) return existing;
    if (typeof property === 'string' && property.startsWith('on')) return noopBuddyCallback;
    return undefined;
  },
});

function scheduleNativeStartupSync(): void {
  setTimeout(() => {
    const wcId = nativeContextId();
    void requestBuddyList(wcId, 'Native 后端启动');
    void (async () => {
      await syncUnreadDoubtRequests(wcId, 'Native 后端启动');
      await requestDoubtList(wcId, DOUBT_STARTUP_FETCH_COUNT, 'Native 启动恢复', true);
    })();
  }, 800).unref();
}

function syncConfiguredBackend(reason: string): void {
  if (!config.enabled) return;
  if (config.implementation === 'native') {
    const wcId = nativeContextId();
    void requestBuddyList(wcId, reason);
    void syncUnreadDoubtRequests(wcId, reason);
    return;
  }
  const targetId = activeQqWindowIds()[0];
  if (targetId) {
    void requestBuddyList(targetId, reason);
    void syncUnreadDoubtRequests(targetId, reason);
  }
}

function scheduleNativeAttach(delayMs: number): void {
  if (nativeAttachTimer || nativeListenerAttached || config.implementation !== 'native') return;
  nativeAttachTimer = setTimeout(() => {
    nativeAttachTimer = undefined;
    attachNativeListener();
  }, delayMs);
  nativeAttachTimer.unref();
}

function attachNativeListener(): void {
  if (nativeAttachTimer) {
    clearTimeout(nativeAttachTimer);
    nativeAttachTimer = undefined;
  }
  if (config.implementation !== 'native' || nativeListenerAttached) return;
  const session = currentNativeSession();
  if (!session) {
    scheduleNativeAttach(500);
    return;
  }

  let buddyService: NativeService | undefined;
  try {
    const candidate = session.getBuddyService();
    if (candidate && (typeof candidate === 'object' || typeof candidate === 'function')) {
      buddyService = candidate;
    }
  } catch (error) {
    log('DEBUG', 'Native BuddyService 获取暂未就绪，稍后重试', error);
    scheduleNativeAttach(500);
    return;
  }

  if (!buddyService || typeof buddyService.addKernelBuddyListener !== 'function') {
    log('DEBUG', 'Native BuddyService 尚未就绪，稍后重试');
    scheduleNativeAttach(500);
    return;
  }

  try {
    buddyService.addKernelBuddyListener.call(buddyService, nativeBuddyListener);
    nativeListenerAttached = true;
    log('INFO', '内置 Native Wrapper 后端已就绪，BuddyListener 注册成功', getNativeWrapperSessionStatus());
    scheduleNativeStartupSync();
  } catch (error) {
    maybeResetNativeSessionOnError(error);
    log('ERROR', 'Native Wrapper BuddyListener 注册失败，稍后重试', error);
    scheduleNativeAttach(1_500);
  }
}

function activateConfiguredBackend(): void {
  if (config.implementation === 'native') {
    attachNativeListener();
    return;
  }
  attachInterceptor();
}

function onBuddyRequestEvent(channel: string, _event: unknown, command: IpcCommand): void {
  const commandName = String(command?.cmdName ?? '');
  if (!commandName) return;

  if (commandName.endsWith('onSessionInitComplete')) {
    const nextUid = findUidField(command.payload, ['uid', 'selfUid']);
    if (nextUid) {
      if (cachedSelfUid && cachedSelfUid !== nextUid) {
        log('INFO', '检测到 QQ 登录账号切换，重建 Native 会话');
        handleNativeSessionReset('账号切换');
      }
      cachedSelfUid = nextUid;
      log('DEBUG', '已从 onSessionInitComplete 更新 selfUid', { selfUid: nextUid });
    }
    return;
  }

  if (config.implementation === 'native' && nativeListenerAttached) return;
  if (!config.enabled) return;

  const lowerName = commandName.toLowerCase();
  if (!lowerName.includes('buddyreq')) return;

  const wcId = parseQqWindowId(channel);
  if (!wcId) return;
  log('DEBUG', `捕获好友申请相关 IPC：${commandName}`, summarizeBuddyEvent(command.payload));

  if (lowerName.includes('ondoubtbuddyrequnreadnumchange')) {
    if (!config.handleFilteredRequests) {
      log('DEBUG', '被过滤申请处理已关闭，忽略未读数变化事件');
      return;
    }
    const parsed = extractUnreadCount(command.payload, true);
    if (parsed === 0) return;
    void syncUnreadDoubtRequests(wcId, '被过滤好友申请未读数变化', parsed);
    return;
  }

  if (lowerName.includes('ondoubtbuddyreqchange')) {
    if (!config.handleFilteredRequests) return;
    processDoubtChange(wcId, command.payload);
    return;
  }

  if (lowerName.includes('onbuddyrequnreadcntchange')) {
    const parsed = extractUnreadCount(command.payload, true);
    if (parsed === 0) return;
    void requestBuddyList(wcId, '好友申请未读数变化');
    return;
  }

  if (!lowerName.includes('onbuddyreqchange')) return;
  processBuddyChange(wcId, command.payload, 'IPC 好友申请变化事件');
}

function attachInterceptor(): void {
  if (ipcListenerAttached) return;
  const interceptor = currentInterceptor();
  if (!interceptor) {
    setTimeout(attachInterceptor, 500).unref();
    return;
  }
  interceptor.onIpcSend(onBuddyRequestEvent);
  ipcListenerAttached = true;
  log('INFO', 'QwQNT IPC 兼容后端已就绪');
  setTimeout(() => {
    if (config.implementation !== 'ipc' || !config.enabled) return;
    const targetWindowId = activeQqWindowIds()[0];
    if (!targetWindowId) {
      log('WARN', '启动同步时尚未找到 QQ IPC 窗口；等待好友申请未读事件触发');
      return;
    }
    void requestBuddyList(targetWindowId, '插件启动');
    void syncUnreadDoubtRequests(targetWindowId, '插件启动');
  }, 1_500).unref();
}

ensureFiles();
loadConfig();
loadState();
loadHistory();
registerConfigIpc();
log('INFO', `插件已启动；实现=${config.implementation}，等级门槛=${config.minimumLevel}，工作流=${config.workflow}`);
fs.watchFile(configPath, { interval: 2_000 }, (curr, prev) => {
  if (curr.mtimeMs === 0 || curr.mtimeMs === prev.mtimeMs) return;
  if (lastSelfWriteMtimeMs > 0 && Math.abs(curr.mtimeMs - lastSelfWriteMtimeMs) < 10) {
    try {
      const currentText = fs.readFileSync(configPath, 'utf8');
      if (currentText === lastConfigText) return;
    } catch {
      return;
    }
  }
  const wasEnabled = config.enabled;
  const wasFiltered = config.handleFilteredRequests;
  if (!loadConfig()) return;
  broadcastConfig();
  log('INFO', '配置已热重载');
  activateConfiguredBackend();
  syncIfNewlyActivated(wasEnabled, wasFiltered, '配置热重载');
}).unref();
attachInterceptor();
activateConfiguredBackend();
