// Copyright (c) 2026 MoAccelerator

import { contextBridge, ipcRenderer } from 'electron';

const PLUGIN_ID = 'qwqnt-level-guard';

contextBridge.exposeInMainWorld('friendLevelGuard', {
  getConfig: () => ipcRenderer.invoke(`${PLUGIN_ID}:get-config`),
  saveConfig: (update: unknown) => ipcRenderer.invoke(`${PLUGIN_ID}:save-config`, update),
  reloadConfig: () => ipcRenderer.invoke(`${PLUGIN_ID}:reload-config`),
  getHistory: () => ipcRenderer.invoke(`${PLUGIN_ID}:get-history`),
  getStatus: () => ipcRenderer.invoke(`${PLUGIN_ID}:get-status`),
  onConfigChanged: (callback: (config: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, config: unknown) => callback(config);
    ipcRenderer.on(`${PLUGIN_ID}:config-changed`, listener);
    return () => {
      ipcRenderer.removeListener(`${PLUGIN_ID}:config-changed`, listener);
    };
  },
});
