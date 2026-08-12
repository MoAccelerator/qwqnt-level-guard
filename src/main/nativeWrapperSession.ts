// Copyright (c) 2026 MoAccelerator

import path from 'node:path';
import { createRequire } from 'node:module';

export interface NativeWrapperService {
  [method: string]: ((...args: unknown[]) => unknown) | unknown;
}

export interface NativeWrapperSession {
  getBuddyService: () => NativeWrapperService;
  getProfileService: () => NativeWrapperService;
  getMsgService: () => NativeWrapperService;
  getMSFService: () => NativeWrapperService;
  getUixConvertService: () => NativeWrapperService;
}

type NativeLogLevel = 'INFO' | 'WARN';
type NativeLogger = (level: NativeLogLevel, message: string, detail?: unknown) => void;

interface WrapperApi {
  NodeIQQNTWrapperSession: {
    getNTWrapperSession: (sessionId: string) => unknown;
  };
}

const runtimeRequire = createRequire(import.meta.url);
const SESSION_ID = 'nt_1';
const RETRY_INTERVAL_MS = 500;

let cachedSession: NativeWrapperSession | undefined;
let cachedSource = '';
let lastAttemptAt = 0;
let lastErrorKey = '';
let connectedReported = false;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function normalizeWrapperExports(value: unknown): WrapperApi | undefined {
  const record = asRecord(value);
  const directFactory = asRecord(record?.NodeIQQNTWrapperSession);
  if (typeof directFactory?.getNTWrapperSession === 'function') return record as unknown as WrapperApi;

  const defaultExport = asRecord(record?.default);
  const defaultFactory = asRecord(defaultExport?.NodeIQQNTWrapperSession);
  if (typeof defaultFactory?.getNTWrapperSession === 'function') return defaultExport as unknown as WrapperApi;
  return undefined;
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

function report(logger: NativeLogger | undefined, level: NativeLogLevel, message: string, detail?: unknown): void {
  try {
    logger?.(level, message, detail);
  } catch {
    // 日志不能影响 Native Session 建立。
  }
}

export function getNativeWrapperSession(logger?: NativeLogger): NativeWrapperSession | undefined {
  if (cachedSession) return cachedSession;
  const now = Date.now();
  if (now - lastAttemptAt < RETRY_INTERVAL_MS) return undefined;
  lastAttemptAt = now;

  try {
    const located = findLoadedWrapper() ?? loadBundledWrapper();
    const session = located.wrapper.NodeIQQNTWrapperSession.getNTWrapperSession(SESSION_ID);
    const sessionRecord = asRecord(session);
    if (!sessionRecord || typeof sessionRecord.getBuddyService !== 'function') {
      throw new Error(`QQ Native Session ${SESSION_ID} 尚未就绪`);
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

export function getNativeWrapperSessionStatus(): Record<string, unknown> {
  return {
    connected: Boolean(cachedSession),
    sessionId: SESSION_ID,
    source: cachedSource,
    lastError: lastErrorKey,
  };
}
