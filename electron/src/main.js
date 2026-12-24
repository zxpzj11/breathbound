'use strict';
/**
 * Breathbound main process.
 * Wiring pattern (bindSmartSpectraIpc + SDK preload + camera-only
 * permission grant + packaged native-runtime path) follows Presage's
 * official electron-quickstart sample:
 * https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart
 */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, session, ipcMain, shell } = require('electron');

if (app.isPackaged && !process.env.SMARTSPECTRA_CAPI_PATH) {
  const LIB = {
    darwin: 'libsmartspectra_capi.dylib',
    win32: 'smartspectra_capi.dll',
    linux: 'libsmartspectra_capi.so',
  }[process.platform];
  if (LIB) {
    process.env.SMARTSPECTRA_CAPI_PATH = path.join(process.resourcesPath, 'smartspectra', LIB);
  }
}

let bindSmartSpectraIpc = null;
try {
  ({ bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main'));
} catch (err) {
  console.error('[breathbound] SmartSpectra main binding unavailable:', err.message);
}

const DEMO = process.argv.includes('--demo');

function settingsPath() {
  return path.join(app.getPath('userData'), 'breathbound-settings.json');
}
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); }
  catch { return {}; }
}
function writeSettings(settings) {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

ipcMain.handle('breathbound:get-config', () => {
  const settings = readSettings();
  const envKey = process.env.SMARTSPECTRA_API_KEY || '';
  return {
    demo: DEMO,
    // Env key wins and is never persisted by us. A key typed into the app
    // is stored only in the OS user-data folder (mode 0600), never in the
    // repo, and can be erased with "Delete my local data".
    apiKey: envKey || settings.apiKey || '',
    apiKeySource: envKey ? 'environment' : (settings.apiKey ? 'saved' : 'none'),
    telemetryOptIn: settings.telemetryOptIn === true,
    blinkPause: settings.blinkPause === true,
    largeText: settings.largeText === true,
    sdkAvailable: Boolean(bindSmartSpectraIpc),
  };
});

ipcMain.handle('breathbound:save-settings', (_event, patch) => {
  const settings = { ...readSettings(), ...(patch || {}) };
  if (patch && patch.apiKey === '') delete settings.apiKey;
  writeSettings(settings);
  return { ok: true };
});

ipcMain.handle('breathbound:delete-local-data', () => {
  try { fs.unlinkSync(settingsPath()); } catch { /* already gone */ }
  return { ok: true };
});

ipcMain.handle('breathbound:open-external', (_event, url) => {
  const allowed = [
    'https://physiology.presagetech.com/',
    'https://presagetech.com/docs/smartspectra-sdk/nodejs',
  ];
  if (allowed.includes(url)) shell.openExternal(url);
  return { ok: allowed.includes(url) };
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 800,
    backgroundColor: '#0b1020',
    title: 'Breathbound',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (bindSmartSpectraIpc) bindSmartSpectraIpc(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, '..', 'index.html'));
}

app.whenReady().then(() => {
  // Camera only, video only, bundled page only. The OS prompt/indicator
  // still fire. Consent is collected in-app before Start is enabled.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
    const mediaTypes = (details && details.mediaTypes) || [];
    const cameraOnly = mediaTypes.length === 1 && mediaTypes[0] === 'video';
    callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
  });
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
