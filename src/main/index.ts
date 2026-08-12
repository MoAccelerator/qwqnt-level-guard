// Copyright (c) 2026 MoAccelerator

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ipcMain, webContents } from 'electron';
import {
  getNativeWrapperSession,
  getNativeWrapperSessionStatus,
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
let processed = new Map<string, number>();
let processingHistory: HistoryRecord[] = [];
let workQueue = Promise.resolve();
let nativeListenerAttached = false;
let ipcListenerAttached = false;
const buddyPullTimestamps = new Map<number, number>();
let lastDoubtPullTimestamp = 0;
const pendingDoubtRequests = new Map<string, { count: number; expiresAt: number; recentOnly: boolean }>();
const listSummaryTimestamps = new Map<string, number>();
const BUDDY_PULL_COOLDOWN_MS = 1_500;
const LIST_SUMMARY_COOLDOWN_MS = 10_000;
const DOUBT_STARTUP_FETCH_COUNT = 20;
const DOUBT_STARTUP_LOOKBACK_MS = 30 * 60 * 1000;

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return item.toString();
      if (item instanceof Error) {
        return {
          name: item.name,
          message: item.message,
          stack: item.stack,
          cause: item.cause,
        };
      }
      return item;
    });
  } catch {
    return String(value);
  }
}

function log(level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR', message: string, detail?: unknown): void {
  if (level === 'DEBUG' && !config.debug) return;
  const suffix = detail === undefined ? '' : ` ${safeJson(detail)}`;
  const line = `${new Date().toISOString()} [${level}] ${message}${suffix}`;
  const output = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
  output(`[${PLUGIN_ID}] ${message}`, detail ?? '');
  try {
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
  } catch (error) {
    console.error(`[${PLUGIN_ID}] 无法写入日志`, error);
  }
}

function ensureFiles(): void {
  fs.mkdirSync(pluginDirectory, { recursive: true });
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, 'utf8');
  }
  if (!fs.existsSync(statePath)) {
    fs.writeFileSync(statePath, '{}\n', 'utf8');
  }
  if (!fs.existsSync(historyPath)) {
    fs.writeFileSync(historyPath, '[]\n', 'utf8');
  }
}

function loadConfig(): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Omit<Partial<GuardConfig>, 'workflow'> & { workflow?: string };
    config = normalizeConfig(parsed);
  } catch (error) {
    log('ERROR', `配置读取失败，继续使用上一次有效配置：${configPath}`, error);
  }
}

function normalizeConfig(raw: Omit<Partial<GuardConfig>, 'workflow'> & { workflow?: string }): GuardConfig {
  const normalizedWorkflow = raw.workflow === 'strict_reject' ? 'reply_reject_block' : raw.workflow;
  const next = {
    ...DEFAULT_CONFIG,
    ...raw,
    workflow: normalizedWorkflow,
  } as GuardConfig;

  const minimumLevel = Number(next.minimumLevel);
  next.minimumLevel = Number.isFinite(minimumLevel)
    ? Math.max(0, Math.min(320, Math.floor(minimumLevel)))
    : DEFAULT_CONFIG.minimumLevel;
  const operationDelayMs = Number(next.operationDelayMs);
  next.operationDelayMs = Number.isFinite(operationDelayMs)
    ? Math.max(0, Math.min(10_000, Math.floor(operationDelayMs)))
    : DEFAULT_CONFIG.operationDelayMs;
  const retention = Number(next.processedRetentionHours);
  next.processedRetentionHours = Number.isFinite(retention)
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
  config = normalizeConfig(next);
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function broadcastConfig(): void {
  for (const contents of webContents.getAllWebContents()) {
    if (!contents.isDestroyed()) contents.send(`${PLUGIN_ID}:config-changed`, { ...config });
  }
}

function registerConfigIpc(): void {
  const getChannel = `${PLUGIN_ID}:get-config`;
  const saveChannel = `${PLUGIN_ID}:save-config`;
  const reloadChannel = `${PLUGIN_ID}:reload-config`;
  const historyChannel = `${PLUGIN_ID}:get-history`;
  ipcMain.removeHandler(getChannel);
  ipcMain.removeHandler(saveChannel);
  ipcMain.removeHandler(reloadChannel);
  ipcMain.removeHandler(historyChannel);

  ipcMain.handle(getChannel, () => ({ ...config }));
  ipcMain.handle(saveChannel, (_event, update: Partial<GuardConfig>) => {
    const wasEnabled = config.enabled;
    writeConfig({ ...config, ...update });
    broadcastConfig();
    log('INFO', 'GUI 配置已保存并立即生效');
    activateConfiguredBackend();
    if (!wasEnabled && config.enabled) syncConfiguredBackend('GUI 开启过滤');
    return { ...config };
  });
  ipcMain.handle(reloadChannel, () => {
    const wasEnabled = config.enabled;
    loadConfig();
    broadcastConfig();
    log('INFO', '已从磁盘重新载入配置');
    activateConfiguredBackend();
    if (!wasEnabled && config.enabled) syncConfiguredBackend('配置重载后开启过滤');
    return { ...config };
  });
  ipcMain.handle(historyChannel, () => processingHistory.map(record => ({ ...record })));
}

function loadHistory(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as unknown;
    processingHistory = Array.isArray(raw) ? raw.slice(0, 500) as HistoryRecord[] : [];
  } catch (error) {
    processingHistory = [];
    log('WARN', '处理记录读取失败，将使用空记录', error);
  }
}

function appendHistory(record: HistoryRecord): void {
  processingHistory.unshift(record);
  processingHistory = processingHistory.slice(0, 500);
  try {
    fs.writeFileSync(historyPath, `${JSON.stringify(processingHistory, null, 2)}\n`, 'utf8');
  } catch (error) {
    log('ERROR', '处理记录写入失败', error);
  }
}

function normalizeRequestTime(value: unknown): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return String(value ?? '');
  return new Date(numeric < 10_000_000_000 ? numeric * 1_000 : numeric).toISOString();
}

function loadState(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, number>;
    processed = new Map(Object.entries(raw).filter(([, time]) => Number.isFinite(time)));
    pruneState();
  } catch (error) {
    log('WARN', '状态文件读取失败，将使用空状态', error);
    processed.clear();
  }
}

function pruneState(): void {
  const expiresBefore = Date.now() - config.processedRetentionHours * 60 * 60 * 1000;
  for (const [key, time] of processed) {
    if (time < expiresBefore) processed.delete(key);
  }
}

function saveState(): void {
  pruneState();
  try {
    fs.writeFileSync(statePath, `${JSON.stringify(Object.fromEntries(processed), null, 2)}\n`, 'utf8');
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

async function callIpcNtApi(wcId: number, commandName: string, args: unknown[]): Promise<unknown> {
  const result = await dispatchIpc(
    wcId,
    { type: 'request', eventName: 'ntApi' },
    buildCommand(commandName, [...args, null]),
  );
  if (result.error) throw new Error(result.error);
  const data = result.cmdData;
  const code = findNumericField(data, ['result', 'retCode', 'retcode']);
  if (code !== undefined && code !== 0) {
    throw new Error(`${commandName} 返回错误码 ${code}: ${safeJson(data)}`);
  }
  return data;
}

function currentNativeSession(): NativeWrapperSession | undefined {
  return getNativeWrapperSession(log);
}

function nativeService(commandName: string): NativeService {
  const [serviceName] = commandName.split('/');
  const session = currentNativeSession();
  if (!session) throw new Error('Native Wrapper 会话尚未就绪');

  switch (serviceName?.toLowerCase()) {
    case 'nodeikernelbuddyservice': return session.getBuddyService();
    case 'nodeikernelprofileservice': return session.getProfileService();
    case 'nodeikernelmsgservice': return session.getMsgService();
    case 'nodeikernelmsfservice': return session.getMSFService();
    case 'nodeikerneluixconvertservice': return session.getUixConvertService();
    default: throw new Error(`Native Wrapper 不支持服务：${serviceName ?? commandName}`);
  }
}

async function callNativeNtApi(commandName: string, args: unknown[]): Promise<unknown> {
  const [, methodName] = commandName.split('/');
  const service = nativeService(commandName);
  const method = methodName ? service[methodName] : undefined;
  if (typeof method !== 'function') throw new Error(`Native Wrapper 方法不存在：${commandName}`);
  const result = await Reflect.apply(method, service, args);
  const code = findNumericField(result, ['result', 'retCode', 'retcode']);
  if (code !== undefined && code !== 0) {
    throw new Error(`${commandName} 返回错误码 ${code}: ${safeJson(result)}`);
  }
  return result;
}

async function callNtApi(wcId: number, commandName: string, args: unknown[]): Promise<unknown> {
  if (config.implementation === 'native') return callNativeNtApi(commandName, args);
  const targetWindowId = wcId || nativeContextId();
  if (!targetWindowId) throw new Error(`没有可用的 QQ IPC 窗口，无法调用 ${commandName}`);
  return callIpcNtApi(targetWindowId, commandName, args);
}

function findObject(root: unknown, predicate: (value: Record<string, unknown>) => boolean, depth = 0): Record<string, unknown> | undefined {
  if (!root || typeof root !== 'object' || depth > 8) return undefined;
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findObject(value, predicate, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  if (predicate(record)) return record;
  for (const value of Object.values(record)) {
    const found = findObject(value, predicate, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function findNumericField(root: unknown, names: string[], depth = 0): number | undefined {
  if (!root || typeof root !== 'object' || depth > 7) return undefined;
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findNumericField(value, names, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  for (const name of names) {
    const numeric = Number(record[name]);
    if (Number.isFinite(numeric)) return numeric;
  }
  for (const value of Object.values(record)) {
    const found = findNumericField(value, names, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findStringField(root: unknown, names: string[], depth = 0): string {
  if (!root || typeof root !== 'object' || depth > 7) return '';
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findStringField(value, names, depth + 1);
      if (found) return found;
    }
    return '';
  }
  const record = root as Record<string, unknown>;
  for (const name of names) {
    const value = record[name];
    if ((typeof value === 'string' || typeof value === 'number') && /^\d+$/.test(String(value)) && String(value) !== '0') {
      return String(value);
    }
  }
  for (const value of Object.values(record)) {
    const found = findStringField(value, names, depth + 1);
    if (found) return found;
  }
  return '';
}

function scalarString(root: unknown, fieldNames: string[]): string {
  if (typeof root === 'string' || typeof root === 'number' || typeof root === 'bigint') return String(root);
  return findStringField(root, fieldNames);
}

function identityCandidates(uid: string, uin: string): unknown[] {
  const numericUin = uin && Number.isSafeInteger(Number(uin)) ? Number(uin) : undefined;
  const ordered = config.implementation === 'native'
    ? [numericUin, uin, uid]
    : [uid, uin, numericUin];
  return [...new Set(ordered.filter(value => value !== undefined && value !== ''))];
}

function findMappedValue(root: unknown, key: string, depth = 0): string {
  if (!root || typeof root !== 'object' || depth > 7) return '';
  if (root instanceof Map) {
    const direct = root.get(key);
    if ((typeof direct === 'string' || typeof direct === 'number') && /^\d+$/.test(String(direct))) {
      return String(direct);
    }
    for (const value of root.values()) {
      const found = findMappedValue(value, key, depth + 1);
      if (found) return found;
    }
    return '';
  }
  for (const value of Object.values(root as Record<string, unknown>)) {
    const found = findMappedValue(value, key, depth + 1);
    if (found) return found;
  }
  return '';
}

function findNotify(payload: unknown): FriendRequestNotify | undefined {
  return findObject(payload, value => Array.isArray(value.buddyReqs)) as FriendRequestNotify | undefined;
}

function findBuddyRequests(root: unknown, depth = 0): FriendRequest[] | undefined {
  if (!root || typeof root !== 'object' || depth > 8) return undefined;
  if (Array.isArray(root)) {
    if (!root.length && depth <= 1) return [];
    if (root.some(item => item && typeof item === 'object' && ('friendUid' in item || 'reqTime' in item))) {
      return root as FriendRequest[];
    }
    for (const item of root) {
      const found = findBuddyRequests(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findBuddyRequests(value, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const record = root as Record<string, unknown>;
  if (Array.isArray(record.buddyReqs)) return record.buddyReqs as FriendRequest[];
  for (const value of Object.values(record)) {
    const found = findBuddyRequests(value, depth + 1);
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

function takePendingDoubtRequest(requestId: string): { count: number; expiresAt: number; recentOnly: boolean } | undefined {
  const now = Date.now();
  for (const [id, pending] of pendingDoubtRequests) {
    if (pending.expiresAt < now) pendingDoubtRequests.delete(id);
  }
  if (requestId) {
    const exact = pendingDoubtRequests.get(requestId);
    if (exact) {
      pendingDoubtRequests.delete(requestId);
      return exact;
    }
  }
  // QQ 9.9.27 可能重写 reqId，或在 Native/IPC 的某一层丢失它；单请求模式下可安全回退。
  if (pendingDoubtRequests.size !== 1) return undefined;
  const fallback = pendingDoubtRequests.entries().next().value as [string, { count: number; expiresAt: number; recentOnly: boolean }] | undefined;
  if (!fallback) return undefined;
  pendingDoubtRequests.delete(fallback[0]);
  if (requestId && requestId !== fallback[0]) {
    log('DEBUG', `QQ 返回的过滤申请 reqId 已变化，按唯一等待请求匹配：发送=${fallback[0]} 返回=${requestId}`);
  }
  return fallback[1];
}

function findFirstNumber(root: unknown, depth = 0): number | undefined {
  if (typeof root === 'number' && Number.isFinite(root)) return root;
  if (typeof root === 'string' && root.trim() && Number.isFinite(Number(root))) return Number(root);
  if (!root || typeof root !== 'object' || depth > 7) return undefined;
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = findFirstNumber(value, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const value of Object.values(root as Record<string, unknown>)) {
    const found = findFirstNumber(value, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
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
  const rawTime = Number(request.reqTime);
  if (!Number.isFinite(rawTime) || rawTime <= 0) return false;
  const milliseconds = rawTime < 10_000_000_000 ? rawTime * 1_000 : rawTime;
  return milliseconds >= Date.now() - DOUBT_STARTUP_LOOKBACK_MS && milliseconds <= Date.now() + 60_000;
}

function isIncomingUnreadRequest(request: FriendRequest): boolean {
  if (!request.friendUid || request.isInitiator) return false;
  if (request.guardRequestKind === 'doubt') return Boolean(request.reqTime);
  if (request.isUnread === false) return false;
  // 13 = KMEINITIATORWAITPEERCONFIRM，需要作为待确认申请处理。
  return !request.isDecide || request.reqType === 13;
}

function calculateLevel(level: QQLevel): number | undefined {
  const values = [level.crownNum, level.sunNum, level.moonNum, level.starNum];
  if (!values.some(value => Number.isFinite(Number(value)))) return undefined;
  return (Number(level.crownNum) || 0) * 64
    + (Number(level.sunNum) || 0) * 16
    + (Number(level.moonNum) || 0) * 4
    + (Number(level.starNum) || 0);
}

function extractLevel(profile: unknown): number | undefined {
  const levelObject = findObject(profile, value => {
    const names = ['crownNum', 'sunNum', 'moonNum', 'starNum'];
    return names.some(name => name in value);
  });
  if (levelObject) return calculateLevel(levelObject as QQLevel);
  const direct = findNumericField(profile, ['qqLevel', 'qq_level']);
  return direct === undefined ? undefined : direct;
}

async function resolveUin(wcId: number, request: FriendRequest): Promise<string> {
  const direct = findStringField(request, ['friendUin', 'uin', 'userUin', 'user_id']);
  if (direct) return direct;
  const uid = String(request.friendUid ?? '');

  for (const [command, args] of [
    ['nodeIKernelUixConvertService/getUin', [[uid]]],
    ['nodeIKernelProfileService/getUinByUid', ['FriendsServiceImpl', [uid]]],
  ] as const) {
    try {
      const data = await callNtApi(wcId, command, [...args]);
      const uin = findStringField(data, ['uin', 'userUin', uid]);
      if (uin) return uin;
      const mapped = findMappedValue(data, uid);
      if (mapped) return mapped;
    } catch (error) {
      log('DEBUG', `${command} 未能解析 UIN`, error);
    }
  }
  return '';
}

async function queryLevel(wcId: number, uid: string, uin: string): Promise<number | undefined> {
  const calls: Array<[string, unknown[]]> = [];
  if (uin) calls.push(['nodeIKernelProfileService/getUserDetailInfoByUin', [uin]]);
  calls.push(
    ['nodeIKernelProfileService/getUserDetailInfo', [uid]],
    ['nodeIKernelProfileService/getCoreAndBaseInfo', ['QQFriendLevelGuard', [uid]]],
  );

  for (const [command, args] of calls) {
    try {
      const profile = await callNtApi(wcId, command, args);
      const level = extractLevel(profile);
      if (level !== undefined) return level;
    } catch (error) {
      log('DEBUG', `${command} 未返回等级`, error);
    }
  }
  return undefined;
}

async function approveRequest(wcId: number, request: FriendRequest, accept: boolean): Promise<void> {
  await callNtApi(wcId, 'nodeIKernelBuddyService/approvalFriendRequest', [{
    friendUid: String(request.friendUid),
    reqTime: String(request.reqTime),
    accept,
  }]);
}

async function rejectRequest(wcId: number, request: FriendRequest, uin: string): Promise<void> {
  if (request.guardRequestKind !== 'doubt') {
    await approveRequest(wcId, request, false);
    return;
  }

  const uid = String(request.friendUid);
  const identities = identityCandidates(uid, uin);
  let lastError: unknown;
  for (const identity of identities) {
    try {
      await callNtApi(wcId, 'nodeIKernelBuddyService/delDoubtBuddyReq', [identity]);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('删除被过滤好友申请失败');
}

async function sendText(wcId: number, uid: string, message: string, chatType: number): Promise<void> {
  if (!message.trim()) return;
  const serverTimeResult = await callNtApi(wcId, 'nodeIKernelMSFService/getServerTime', []);
  const serverTime = scalarString(serverTimeResult, ['serverTime', 'time']);
  if (!serverTime) throw new Error('无法获取 QQ 服务器时间，未发送消息');
  const uniqueIdResult = await callNtApi(wcId, 'nodeIKernelMsgService/generateMsgUniqueId', [chatType, serverTime]);
  const messageUniqueId = scalarString(uniqueIdResult, ['msgId', 'messageId', 'guildId']);
  if (!messageUniqueId) throw new Error('无法生成 QQ 消息唯一 ID，未发送消息');

  const peer = { chatType, peerUid: uid, guildId: messageUniqueId };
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
  await callNtApi(wcId, 'nodeIKernelMsgService/sendMsg', ['0', peer, elements, new Map()]);
}

async function sendFriendRequestReply(wcId: number, request: FriendRequest): Promise<void> {
  const uid = String(request.friendUid);
  const authData = (globalThis as typeof globalThis & { authData?: { uid?: string } }).authData;
  const tempChat = {
    chatType: 101,
    peerUid: uid,
    peerNickname: String(request.friendNick ?? ''),
    fromGroupCode: String(request.groupCode ?? '0'),
    sig: String(request.sig ?? ''),
    selfPhone: '',
    selfUid: String(authData?.uid ?? ''),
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
  await sendText(wcId, uid, config.rejectMessage, 101);
}

function extractBoolean(root: unknown): boolean | undefined {
  if (typeof root === 'boolean') return root;
  if (!root || typeof root !== 'object') return undefined;
  if (root instanceof Map) {
    for (const value of root.values()) {
      const found = extractBoolean(value);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const value of Object.values(root as Record<string, unknown>)) {
    const found = extractBoolean(value);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function setBlocked(wcId: number, uid: string, uin: string): Promise<void> {
  let lastError: unknown;
  const identities = identityCandidates(uid, uin);
  for (const identity of identities) {
    try {
      await callNtApi(wcId, 'nodeIKernelBuddyService/setBlock', [identity, true]);
      await delay(150);
      const status = await callNtApi(wcId, 'nodeIKernelBuddyService/isBlocked', [identity]);
      if (extractBoolean(status) !== false) return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('QQ 未确认拉黑结果');
}

async function deleteAndBlock(wcId: number, uid: string, uin: string): Promise<void> {
  try {
    await callNtApi(wcId, 'nodeIKernelBuddyService/delBuddy', [{
      friendUid: uid,
      tempBlock: config.autoBlock,
      tempBothDel: true,
    }]);
    if (config.autoBlock) {
      await delay(150);
      const status = await callNtApi(wcId, 'nodeIKernelBuddyService/isBlocked', [uid]);
      if (extractBoolean(status) === false) await setBlocked(wcId, uid, uin);
    }
  } catch (error) {
    if (!config.autoBlock) throw error;
    log('WARN', '删除好友并拉黑调用失败，改用 setBlock', error);
    await setBlocked(wcId, uid, uin);
  }
}

async function replyRejectBlock(wcId: number, request: FriendRequest, uin: string): Promise<ProcessingResult> {
  const failures: Array<{ step: 'reply' | 'reject' | 'block'; error: unknown }> = [];
  const replyMessage = config.autoReply ? config.rejectMessage : '';
  let replyStatus: ReplyStatus = config.autoReply ? 'empty' : 'disabled';

  if (config.autoReply && replyMessage.trim()) {
    try {
      await sendFriendRequestReply(wcId, request);
      replyStatus = 'success';
      log('INFO', `已通过好友验证临时会话回复：${uin || request.friendUid}`);
    } catch (error) {
      replyStatus = 'failed';
      failures.push({ step: 'reply', error });
      log('ERROR', `好友验证临时消息发送失败，仍继续拒绝和拉黑：${uin || request.friendUid}`, error);
    }
    await delay(config.operationDelayMs);
  }

  try {
    await rejectRequest(wcId, request, uin);
    log('INFO', request.guardRequestKind === 'doubt'
      ? `已提交拒绝并清理被过滤好友申请：${uin || request.friendUid}`
      : `已拒绝好友申请：${uin || request.friendUid}`);
  } catch (error) {
    failures.push({ step: 'reject', error });
    log('WARN', `拒绝调用失败或申请已处理，继续尝试拉黑：${uin || request.friendUid}`, error);
  }

  if (config.autoBlock) {
    await delay(config.operationDelayMs);
    try {
      await setBlocked(wcId, String(request.friendUid), uin);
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
    blockStatus: config.autoBlock ? 'success' : 'disabled',
  };
}

async function notifyThenBlock(wcId: number, request: FriendRequest, uin: string): Promise<ProcessingResult> {
  if (!config.autoReply) return replyRejectBlock(wcId, request, uin);
  const uid = String(request.friendUid);
  try {
    await approveRequest(wcId, request, true);
    log('INFO', `为确保消息送达，已临时同意好友申请：${uin || uid}`);
  } catch (error) {
    // 如果上次运行已同意但后续步骤失败，允许从发送/拉黑步骤继续恢复。
    log('WARN', `同意调用失败或申请已处理，继续尝试发送并拉黑：${uin || uid}`, error);
  }
  await delay(config.operationDelayMs);
  await sendText(wcId, uid, config.rejectMessage, 1);
  log('INFO', `指定消息已发送：${uin || uid}`);
  await delay(config.operationDelayMs);
  await deleteAndBlock(wcId, uid, uin);
  log('INFO', config.autoBlock
    ? `已删除并加入 QQ 黑名单：${uin || uid}`
    : `已删除临时好友，自动拉黑已关闭：${uin || uid}`);
  return {
    replyMessage: config.rejectMessage,
    replyStatus: config.rejectMessage.trim() ? 'success' : 'empty',
    rejectStatus: 'success',
    blockStatus: config.autoBlock ? 'success' : 'disabled',
  };
}

async function handleRequest(wcId: number, request: FriendRequest): Promise<void> {
  loadConfig();
  if (!config.enabled || !isIncomingUnreadRequest(request)) return;
  if (request.guardRequestKind === 'doubt' && !config.handleFilteredRequests) {
    log('INFO', `被过滤申请处理已关闭，保留申请：${request.friendUid}`);
    return;
  }

  const uid = String(request.friendUid);
  const requestTime = String(request.reqTime ?? '');
  if (!requestTime) {
    log('WARN', '好友申请缺少 reqTime，忽略以防误操作', request);
    return;
  }

  const requestKey = `${request.guardRequestKind ?? 'normal'}:${uid}:${requestTime}`;
  if (processed.has(requestKey)) return;

  const uin = await resolveUin(wcId, request);
  const level = await queryLevel(wcId, uid, uin);
  log('INFO', `${request.guardRequestKind === 'doubt' ? '收到被过滤好友申请' : '收到好友申请'}：QQ=${uin || '未知'} UID=${uid} 等级=${level ?? '未知'}`);

  if (level === undefined && config.unknownLevelPolicy === 'ignore') {
    log('WARN', `无法核对 QQ 等级，按配置保留申请：${uin || uid}`);
    return;
  }
  if (level !== undefined && level >= config.minimumLevel) {
    log('INFO', `QQ 等级 ${level} 不低于门槛 ${config.minimumLevel}，保留申请：${uin || uid}`);
    processed.set(requestKey, Date.now());
    saveState();
    return;
  }

  try {
    const result = config.workflow === 'notify_then_block'
      ? await notifyThenBlock(wcId, request, uin)
      : await replyRejectBlock(wcId, request, uin);
    appendHistory({
      id: requestKey,
      qq: uin,
      uid,
      nickname: String(request.friendNick ?? ''),
      avatarUrl: uin ? `https://q1.qlogo.cn/g?b=qq&nk=${encodeURIComponent(uin)}&s=100` : '',
      level: level ?? null,
      source: request.guardRequestKind === 'doubt' ? 'filtered' : 'normal',
      requestTime: normalizeRequestTime(request.reqTime),
      handledTime: new Date().toISOString(),
      ...result,
    });
    processed.set(requestKey, Date.now());
    saveState();
  } catch (error) {
    log('ERROR', `处理好友申请失败，未标记为已处理，后续事件可重试：${uin || uid}`, error);
  }
}

function enqueueBuddyRequests(wcId: number, requests: FriendRequest[], source: string): void {
  let queued = 0;
  for (const request of requests) {
    if (!isIncomingUnreadRequest(request)) continue;
    queued += 1;
    workQueue = workQueue
      .then(() => handleRequest(wcId, request))
      .catch(error => log('ERROR', '好友申请任务队列异常', error));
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

async function requestBuddyList(wcId: number, reason: string): Promise<void> {
  loadConfig();
  if (!config.enabled) return;
  const now = Date.now();
  if (now - (buddyPullTimestamps.get(wcId) ?? 0) < BUDDY_PULL_COOLDOWN_MS) return;
  buddyPullTimestamps.set(wcId, now);

  try {
    log('INFO', `检测到${reason}，正在同步好友申请列表`);
    const result = await callNtApi(wcId, 'nodeIKernelBuddyService/getBuddyReq', []);
    const requests = findBuddyRequests(result);
    if (requests) enqueueBuddyRequests(wcId, requests, '好友申请列表同步结果');
    else log('INFO', 'getBuddyReq 已返回；申请详情将由 QQ 的变化回调异步送达');
  } catch (error) {
    log('ERROR', '同步好友申请列表失败', error);
  }
}

async function requestDoubtList(wcId: number, count: number, reason: string, recentOnly = false): Promise<void> {
  loadConfig();
  if (!config.enabled || !config.handleFilteredRequests) return;
  const safeCount = Math.max(0, Math.min(100, Math.floor(count)));
  if (!safeCount) return;
  const now = Date.now();
  for (const [requestId, pending] of pendingDoubtRequests) {
    if (pending.expiresAt <= now) pendingDoubtRequests.delete(requestId);
  }
  if (now - lastDoubtPullTimestamp < BUDDY_PULL_COOLDOWN_MS || pendingDoubtRequests.size > 0) {
    log('DEBUG', `被过滤申请同步已有进行中的请求，跳过本次触发：${reason}`);
    return;
  }
  lastDoubtPullTimestamp = now;
  const reqId = now.toString();
  pendingDoubtRequests.set(reqId, { count: safeCount, expiresAt: now + 30_000, recentOnly });
  setTimeout(() => {
    if (!pendingDoubtRequests.delete(reqId)) return;
    log('WARN', `被过滤申请同步等待回调超时：${reason}`);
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
    log('ERROR', '同步被过滤好友申请失败', error);
  }
}

async function syncUnreadDoubtRequests(wcId: number, reason: string, hintedCount?: number): Promise<void> {
  loadConfig();
  if (!config.enabled || !config.handleFilteredRequests) return;
  try {
    const result = hintedCount === undefined
      ? await callNtApi(wcId, 'nodeIKernelBuddyService/getDoubtBuddyUnreadNum', [])
      : hintedCount;
    const count = Math.max(0, Math.floor(findFirstNumber(result) ?? 0));
    if (count) await requestDoubtList(wcId, count, reason);
    else log('DEBUG', `${reason}：没有未读的被过滤好友申请`, result);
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

function activeQqWindowIds(): number[] {
  return webContents.getAllWebContents()
    .filter(contents => !contents.isDestroyed() && ipcMain.listenerCount(`RM_IPCFROM_RENDERER${contents.id}`) > 0)
    .map(contents => contents.id);
}

function nativeContextId(): number {
  return activeQqWindowIds()[0] ?? 0;
}

function processDoubtChange(wcId: number, payload: unknown): void {
  const notify = findDoubtNotify(payload);
  const requests = notify?.doubtList;
  if (!requests) {
    log('DEBUG', '捕获被过滤好友申请事件，但未解析到申请列表', payload);
    return;
  }
  const pending = takePendingDoubtRequest(String(notify?.reqId ?? ''));
  if (pending) {
    enqueueDoubtRequests(wcId, requests, pending.count, pending.recentOnly);
    return;
  }
  log('DEBUG', '捕获被过滤好友申请列表，但它不是本插件针对未读记录发起的同步，已安全忽略', payload);
}

function processBuddyChange(wcId: number, payload: unknown, source: string): void {
  const notify = findNotify(payload);
  const requests = notify?.buddyReqs ?? findBuddyRequests(payload);
  if (!requests) {
    log('WARN', '已捕获好友申请变化事件，但未能解析申请列表；可开启调试日志后复现', payload);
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
    loadConfig();
    if (!config.enabled || config.implementation !== 'native') return;
    processBuddyChange(nativeContextId(), notify, 'Native 普通好友申请事件');
  }

  onBuddyReqUnreadCntChange(): void {
    loadConfig();
    if (!config.enabled || config.implementation !== 'native') return;
    void requestBuddyList(nativeContextId(), 'Native 好友申请未读数变化');
  }

  onDoubtBuddyReqChange(notify: unknown): void {
    loadConfig();
    if (!config.enabled || config.implementation !== 'native' || !config.handleFilteredRequests) return;
    processDoubtChange(nativeContextId(), notify);
  }

  onDoubtBuddyReqUnreadNumChange(count: unknown): void {
    loadConfig();
    if (!config.enabled || config.implementation !== 'native' || !config.handleFilteredRequests) return;
    void syncUnreadDoubtRequests(nativeContextId(), 'Native 被过滤好友申请未读数变化', findFirstNumber(count));
  }

  onBuddyListChangedV2(): void {}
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

const nativeBuddyListener = new NativeBuddyListener();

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
  loadConfig();
  if (!config.enabled) return;
  if (config.implementation === 'native') {
    const wcId = nativeContextId();
    void requestBuddyList(wcId, reason);
    void syncUnreadDoubtRequests(wcId, reason);
    return;
  }
  for (const wcId of activeQqWindowIds()) {
    void requestBuddyList(wcId, reason);
    void syncUnreadDoubtRequests(wcId, reason);
  }
}

function attachNativeListener(): void {
  loadConfig();
  if (config.implementation !== 'native' || nativeListenerAttached) return;
  const session = currentNativeSession();
  if (!session) {
    setTimeout(attachNativeListener, 500).unref();
    return;
  }

  let buddyService: NativeService;
  try {
    buddyService = session.getBuddyService();
  } catch (error) {
    log('DEBUG', 'Native BuddyService 尚未就绪，稍后重试', error);
    setTimeout(attachNativeListener, 1_000).unref();
    return;
  }

  try {
    const addListener = buddyService.addKernelBuddyListener;
    if (typeof addListener !== 'function') throw new Error('addKernelBuddyListener 不存在');
    addListener.call(buddyService, nativeBuddyListener);
    nativeListenerAttached = true;
    log('INFO', '内置 Native Wrapper 后端已就绪，BuddyListener 注册成功', getNativeWrapperSessionStatus());
    scheduleNativeStartupSync();
  } catch (error) {
    log('ERROR', 'Native Wrapper BuddyListener 注册失败，稍后重试', error);
    setTimeout(attachNativeListener, 1_500).unref();
  }
}

function activateConfiguredBackend(): void {
  loadConfig();
  if (config.implementation === 'native') {
    attachNativeListener();
    return;
  }
  attachInterceptor();
}

function onBuddyRequestEvent(channel: string, _event: unknown, command: IpcCommand): void {
  loadConfig();
  const commandName = String(command?.cmdName ?? '');
  const lowerName = commandName.toLowerCase();
  if (!lowerName.includes('buddyreq')) return;

  const wcId = parseQqWindowId(channel);
  if (!wcId) return;
  log('DEBUG', `捕获好友申请相关 IPC：${commandName}`, summarizeBuddyEvent(command.payload));

  if (lowerName.includes('ondoubtbuddyrequnreadnumchange')) {
    loadConfig();
    if (!config.enabled || !config.handleFilteredRequests) {
      log('DEBUG', '被过滤申请处理已关闭，忽略未读数变化事件');
      return;
    }
    void syncUnreadDoubtRequests(wcId, '被过滤好友申请未读数变化', findFirstNumber(command.payload));
    return;
  }

  if (lowerName.includes('ondoubtbuddyreqchange')) {
    processDoubtChange(wcId, command.payload);
    return;
  }

  if (lowerName.includes('onbuddyrequnreadcntchange')) {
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
    setTimeout(attachInterceptor, 500);
    return;
  }
  interceptor.onIpcSend(onBuddyRequestEvent);
  ipcListenerAttached = true;
  log('INFO', 'QwQNT IPC 兼容后端已就绪');
  setTimeout(() => {
    const windowIds = activeQqWindowIds();
    if (!windowIds.length) {
      log('WARN', '启动同步时尚未找到 QQ IPC 窗口；等待好友申请未读事件触发');
      return;
    }
    for (const wcId of windowIds) {
      void requestBuddyList(wcId, '插件启动');
      void syncUnreadDoubtRequests(wcId, '插件启动');
    }
  }, 1_500).unref();
}

ensureFiles();
loadConfig();
loadState();
loadHistory();
registerConfigIpc();
log('INFO', `插件已启动；实现=${config.implementation}，等级门槛=${config.minimumLevel}，工作流=${config.workflow}`);
fs.watchFile(configPath, { interval: 2_000 }, () => {
  loadConfig();
  broadcastConfig();
  log('INFO', '配置已热重载');
  activateConfiguredBackend();
}).unref();
attachInterceptor();
activateConfiguredBackend();
