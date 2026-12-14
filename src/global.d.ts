/// <reference types="vite/client" />

type IpcCallback = (...args: any[]) => void;
type IpcInterceptCallback = (...args: any[]) =>
  | { action: 'replace' | 'block' | 'pass'; args?: any[] }
  | any[]
  | void;

interface IpcInterceptorType {
  onIpcReceive(callback: IpcCallback): () => void;
  onIpcSend(callback: IpcCallback): () => void;
  onIpcReceiveEvents(eventName: string | string[], callback: IpcCallback): () => void;
  onIpcSendEvents(eventName: string | string[], callback: IpcCallback): () => void;
  interceptIpcReceive(callback: IpcInterceptCallback): () => void;
  interceptIpcSend(callback: IpcInterceptCallback): () => void;
}

interface IQwQNTPlugin {
  name: string;
  qwqnt?: {
    name?: string;
    icon?: string;
    inject?: { main?: string; renderer?: string; preload?: string };
  };
}

declare namespace RendererEvents {
  const onSettingsWindowCreated: (callback: () => void) => void;
}

declare namespace PluginSettings {
  interface IRenderer {
    registerPluginSettings: (packageJson: IQwQNTPlugin) => Promise<HTMLDivElement>;
  }
  const renderer: IRenderer;
}

interface FriendLevelGuardConfig {
  enabled: boolean;
  implementation: 'native' | 'ipc';
  handleFilteredRequests: boolean;
  autoBlock: boolean;
  autoReply: boolean;
  minimumLevel: number;
  rejectMessage: string;
  workflow: 'reply_reject_block' | 'notify_then_block';
  unknownLevelPolicy: 'ignore' | 'reject';
  operationDelayMs: number;
  processedRetentionHours: number;
  debug: boolean;
}

interface FriendLevelGuardStatus {
  implementation: 'native' | 'ipc';
  enabled: boolean;
  debug: boolean;
  nativeConnected: boolean;
  nativeListenerAttached: boolean;
  ipcListenerAttached: boolean;
  activeWindowCount: number;
  source: string;
  lastError: string;
}

interface FriendLevelGuardHistoryRecord {
  id: string;
  qq: string;
  uid: string;
  nickname: string;
  avatarUrl: string;
  level: number | null;
  source: 'normal' | 'filtered';
  requestTime: string;
  handledTime: string;
  replyMessage: string;
  replyStatus: 'success' | 'failed' | 'disabled' | 'empty';
  rejectStatus: 'success';
  blockStatus: 'success' | 'disabled';
}

interface Window {
  friendLevelGuard: {
    getConfig: () => Promise<FriendLevelGuardConfig>;
    saveConfig: (update: Partial<FriendLevelGuardConfig>) => Promise<FriendLevelGuardConfig>;
    reloadConfig: () => Promise<FriendLevelGuardConfig>;
    getHistory: () => Promise<FriendLevelGuardHistoryRecord[]>;
    getStatus: () => Promise<FriendLevelGuardStatus>;
    onConfigChanged: (callback: (config: FriendLevelGuardConfig) => void) => () => void;
  };
}
