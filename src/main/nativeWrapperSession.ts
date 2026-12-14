// Copyright (c) 2026 MoAccelerator

import path from 'node:path';
import { createRequire } from 'node:module';

export interface NativeWrapperService {
  [method: string]: ((...args: unknown[]) => unknown) | unknown;
}

export interface NativeWrapperSession {
  getBuddyService: () => NativeWrapperService | undefined;
  getProfileService: () => NativeWrapperService | undefined;
  getMsgService: () => NativeWrapperService | undefined;
  getMSFService: () => NativeWrapperService | undefined;
  getUixConvertService: () => NativeWrapperService | undefined;
}

export type NativeLogLevel = 'DEBUG' | 'INFO' | 'WARN';
export type NativeLogger = (level: NativeLogLevel, message: string, detail?: unknown) => void;

interface WrapperApi {
  NodeIQQNTWrapperSession: {
    getNTWrapperSession: (sessionId: string) => unknown;
  };
}

interface GlobalWithStarWand {
  starWand?: {
    Wrapper?: unknown;
  };
}

const runtimeRequire = createRequire(import.meta.url);
const SESSION_ID = 'nt_1';
const RETRY_INTERVAL_MS = 250;
const FALLBACK_DLOPEN_GRACE_MS = 3_000;
const MODULE_LOADED_AT = Date.now();
const DLOPEN_OBSERVER_FLAG = Symbol.for('qwqnt-level-guard.passiveDlopenObserver');

let cachedSession: NativeWrapperSession | undefined;
let cachedSource = '';
let lastAttemptAt = 0;
let lastErrorKey = '';
let connectedReported = false;
let capturedWrapperModule: { exports?: unknown } | undefined;
let capturedWrapperSource = '';

function asObjectLike(value: unknown): Record<string, unknown> | undefined {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeWrapperExports(value: unknown): WrapperApi | undefined {
  const record = asObjectLike(value);
  const directFactory = asObjectLike(record?.NodeIQQNTWrapperSession);
  if (typeof directFactory?.getNTWrapperSession === 'function') return record as unknown as WrapperApi;

  const defaultExport = asObjectLike(record?.default);
  const defaultFactory = asObjectLike(defaultExport?.NodeIQQNTWrapperSession);
  if (typeof defaultFactory?.getNTWrapperSession === 'function') return defaultExport as unknown as WrapperApi;
  return undefined;
}

function installPassiveDlopenObserver(): void {
  const processRecord = process as NodeJS.Process & { [DLOPEN_OBSERVER_FLAG]?: boolean };
  if (processRecord[DLOPEN_OBSERVER_FLAG]) return;
  const originalDlopen = process.dlopen;
  if (typeof originalDlopen !== 'function') return;

  processRecord[DLOPEN_OBSERVER_FLAG] = true;
  process.dlopen = function passiveWrapperDlopenObserver(
    this: NodeJS.Process,
    ...args: Parameters<typeof process.dlopen>
  ): void {
    const result = Reflect.apply(originalDlopen, this, args);
    try {
      const [moduleRecord, filename] = args;
      if (typeof filename === 'string' && filename.toLowerCase().endsWith('wrapper.node')) {
        capturedWrapperModule = asObjectLike(moduleRecord);
        capturedWrapperSource = filename;
      }
    } catch {
      // 只读观察不能影响宿主 dlopen。
    }
    return result;
  } as typeof process.dlopen;
}

installPassiveDlopenObserver();

function findStarWandWrapper(): { wrapper: WrapperApi; source: string } | undefined {
  const starWandWrapper = (globalThis as typeof globalThis & GlobalWithStarWand).starWand?.Wrapper;
  const wrapper = normalizeWrapperExports(starWandWrapper);
  return wrapper ? { wrapper, source: 'globalThis.starWand.Wrapper' } : undefined;
}

function findCapturedWrapper(): { wrapper: WrapperApi; source: string } | undefined {
  if (!capturedWrapperModule) return undefined;
  const wrapper = normalizeWrapperExports(capturedWrapperModule.exports);
  return wrapper ? { wrapper, source: capturedWrapperSource || 'dlopen(wrapper.node)' } : undefined;
}

function findLoadedWrapper(): { wrapper: WrapperApi; source: string } | undefined {
  for (const moduleEntry of Object.values(runtimeRequire.cache ?? {})) {
    const wrapper = normalizeWrapperExports(moduleEntry?.exports);
    if (!wrapper) continue;
    return { wrapper, source: moduleEntry?.filename ?? 'Node require cache' };
  }
  return undefined;
}

function loadBundledWrapper(): { wrapper: WrapperApi; source: string } {
  if (!process.resourcesPath) throw new Error('Electron resourcesPath 不可用');
  const wrapperPath = path.join(process.resourcesPath, 'app', 'wrapper.node');
  const wrapper = normalizeWrapperExports(runtimeRequire(wrapperPath));
  if (!wrapper) throw new Error(`QQ Wrapper 未导出 NodeIQQNTWrapperSession：${wrapperPath}`);
  return { wrapper, source: wrapperPath };
}

function locateWrapper(): { wrapper: WrapperApi; source: string } | undefined {
  const existing = findStarWandWrapper() ?? findCapturedWrapper() ?? findLoadedWrapper();
  if (existing) return existing;
  // 宽限期内等待 QQ 主进程及 StarWand 自行加载 wrapper.node，避免抢先 dlopen 破坏共存。
  if (Date.now() - MODULE_LOADED_AT < FALLBACK_DLOPEN_GRACE_MS) return undefined;
  return loadBundledWrapper();
}

function report(logger: NativeLogger | undefined, level: NativeLogLevel, message: string, detail?: unknown): void {
  try {
    logger?.(level, message, detail);
  } catch {
    // 日志不能影响 Native Session 建立。
  }
}

export function resetNativeWrapperSession(reason?: string, logger?: NativeLogger): void {
  const hadSession = Boolean(cachedSession);
  cachedSession = undefined;
  cachedSource = '';
  lastAttemptAt = 0;
  lastErrorKey = '';
  connectedReported = false;
  if (reason && hadSession) {
    report(logger, 'INFO', `已重置内置 Native Session：${reason}`);
  }
}

export function getNativeWrapperSession(logger?: NativeLogger): NativeWrapperSession | undefined {
  if (cachedSession) return cachedSession;
  const now = Date.now();
  if (now - lastAttemptAt < RETRY_INTERVAL_MS) return undefined;
  lastAttemptAt = now;

  try {
    const located = locateWrapper();
    if (!located) {
      if (lastErrorKey !== 'waiting:wrapper') {
        lastErrorKey = 'waiting:wrapper';
        report(logger, 'DEBUG', '等待 QQ 主进程加载 wrapper.node');
      }
      return undefined;
    }

    const sessionFactory = located.wrapper.NodeIQQNTWrapperSession;
    const session = sessionFactory.getNTWrapperSession.call(sessionFactory, SESSION_ID);
    const sessionRecord = asObjectLike(session);
    if (!sessionRecord || typeof sessionRecord.getBuddyService !== 'function') {
      if (lastErrorKey !== 'waiting:session') {
        lastErrorKey = 'waiting:session';
        report(logger, 'DEBUG', `QQ Native Session ${SESSION_ID} 尚未创建，稍后重试`);
      }
      return undefined;
    }

    const buddyService = asObjectLike(sessionRecord.getBuddyService.call(sessionRecord));
    if (!buddyService || typeof buddyService.addKernelBuddyListener !== 'function') {
      if (lastErrorKey !== 'waiting:buddyService') {
        lastErrorKey = 'waiting:buddyService';
        report(logger, 'DEBUG', `QQ Native Session ${SESSION_ID} 的 BuddyService 尚未就绪，稍后重试`);
      }
      return undefined;
    }

    cachedSession = sessionRecord as unknown as NativeWrapperSession;
    cachedSource = located.source;
    lastErrorKey = '';
    if (!connectedReported) {
      connectedReported = true;
      report(logger, 'INFO', `内置 Native Session 已连接：${SESSION_ID}`, { source: cachedSource });
    }
    return cachedSession;
  } catch (error) {
    const errorKey = error instanceof Error ? `${error.name}:${error.message}` : String(error);
    if (errorKey !== lastErrorKey) {
      lastErrorKey = errorKey;
      report(logger, 'WARN', '内置 Native Session 暂未就绪，将自动重试', error);
    }
    return undefined;
  }
}

export function getNativeWrapperSessionStatus(): {
  connected: boolean;
  sessionId: string;
  source: string;
  lastError: string;
} {
  return {
    connected: Boolean(cachedSession),
    sessionId: SESSION_ID,
    source: cachedSource,
    lastError: lastErrorKey,
  };
}
