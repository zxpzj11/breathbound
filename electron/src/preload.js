'use strict';
// SmartSpectra bridge (exposes window.__smartspectraBridge for the
// renderer SDK), then our own narrow settings bridge.
try {
  require('@smartspectra/node-sdk/preload');
} catch (err) {
  console.error('[breathbound] SmartSpectra preload unavailable:', err.message);
}
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('breathbound', {
  getConfig: () => ipcRenderer.invoke('breathbound:get-config'),
  saveSettings: (patch) => ipcRenderer.invoke('breathbound:save-settings', patch),
  deleteLocalData: () => ipcRenderer.invoke('breathbound:delete-local-data'),
  openExternal: (url) => ipcRenderer.invoke('breathbound:open-external', url),
});
