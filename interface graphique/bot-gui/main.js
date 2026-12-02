const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { loadDashboardSnapshot, auditDataDirectory } = require('./dashboard-data.cjs');
const { readSettings, saveSettings, addObservedWallet, removeObservedWallet } = require('./settings-store.cjs');
const { readManualWallets, addManualWallet, removeManualWallet } = require('./manual-wallet-store.cjs');
const { discoverOwners } = require('./solscan.cjs');
const { writeManualWallets } = require('./manual-wallet-store.cjs');
const { readTelemetry } = require('./run-monitor.cjs');

const packagedBackendRoot = path.join(process.resourcesPath, 'backend');
const projectRoot = process.env.BOT_PROJECT_ROOT || (app.isPackaged
  ? packagedBackendRoot
  : path.resolve(__dirname, '..', '..'));
const runtimeDataDirectory = path.resolve(process.env.BOT_RUNTIME_DIR || (app.isPackaged ? app.getPath('userData') : projectRoot));
const dataDirectory = process.env.BOT_DATA_DIR || path.join(runtimeDataDirectory, 'data');
const backendEntry = path.join(projectRoot, 'dist', 'index.js');
const backendWorkingDirectory = runtimeDataDirectory;
const backendEnvFile = path.resolve(process.env.BOT_ENV_FILE || path.join(backendWorkingDirectory, '.env'));
const manualPaperWalletFile = path.join(dataDirectory, 'manual-paper-wallets.json');
const windows = new Set();
const MAX_LOG_LINES = 300;
let botProcess = null;
let botStatus = { state: 'stopped', pid: null, startedAt: null, exitCode: null, message: 'Bot arrêté' };
let botLogs = [];
let nextLogId = 0;
let telemetry = null;
let stopDeadline;
let quitRequested = false;
let settingsWrite = Promise.resolve();

function updateSettings(operation) {
  const pending = settingsWrite.then(operation);
  settingsWrite = pending.then(() => undefined, () => undefined);
  return pending;
}

function publish(channel, payload) {
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function setBotStatus(next) {
  botStatus = { ...botStatus, ...next };
  publish('bot:status', botStatus);
}

function appendLog(source, line) {
  if (!line) return;
  const message = line.replace(/\b(?:https?|wss?):\/\/[^\s"'<>\\]+/gi, (url) => {
    try { return new URL(url).origin; } catch { return '[URL masquée]'; }
  });
  const entry = { id: nextLogId++, at: new Date().toISOString(), source, message };
  const sample = readTelemetry(line);
  if (sample && sample.pid === botProcess?.pid && (!telemetry || sample.at > telemetry.at)) {
    telemetry = sample;
    publish('bot:telemetry', telemetry);
  }
  botLogs.push(entry);
  if (botLogs.length > MAX_LOG_LINES) botLogs.shift();
  publish('bot:log', entry);
}

function startBot() {
  if (botProcess && botStatus.state !== 'stopped') return botStatus;
  if (!fs.existsSync(backendEntry)) {
    throw new Error('Moteur introuvable. Réinstallez l’application ou reconstruisez le paquet Windows.');
  }
  if (!fs.existsSync(backendEnvFile)) {
    throw new Error('Configuration absente. Le fichier .env doit être placé dans le dossier de données de Solana Bot.');
  }

  botLogs = [];
  telemetry = null;
  publish('bot:telemetry', telemetry);
  setBotStatus({ state: 'starting', pid: null, startedAt: null, exitCode: null, message: 'Démarrage du moteur…' });
  const child = spawn(process.execPath, [backendEntry], {
    cwd: backendWorkingDirectory,
    windowsHide: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['RPC_HTTP_URL', 'RPC_WS_URL', 'LOG_LEVEL', 'TARGET_WALLETS', 'ENABLE_DEX_DISCOVERY', 'ENABLE_PAPER_TRADING', 'JUPITER_API_KEY'].includes(key))),
      ELECTRON_RUN_AS_NODE: '1',
      DOTENV_CONFIG_PATH: backendEnvFile,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  botProcess = child;
  readline.createInterface({ input: child.stdout }).on('line', line => appendLog('info', line));
  readline.createInterface({ input: child.stderr }).on('line', line => appendLog('error', line));
  child.on('message', message => {
    if (message !== 'ready' || botStatus.state !== 'starting') return;
    setBotStatus({ state: 'running', pid: child.pid ?? null, startedAt: new Date().toISOString(), message: 'Moteur démarré' });
  });
  child.once('error', error => {
    appendLog('error', error.message);
  });
  child.once('close', (code, signal) => {
    clearTimeout(stopDeadline);
    botProcess = null;
    setBotStatus({
      state: 'stopped', pid: null, exitCode: code,
      message: signal ? 'Bot arrêté (' + signal + ')' : 'Bot arrêté (code ' + code + ')',
    });
    if (quitRequested) app.quit();
  });
  return botStatus;
}

function stopBot() {
  if (!botProcess) {
    setBotStatus({ state: 'stopped', pid: null, message: 'Bot déjà arrêté' });
    return botStatus;
  }
  if (botStatus.state === 'stopping') return botStatus;
  const child = botProcess;
  setBotStatus({ state: 'stopping', message: 'Arrêt du moteur…' });
  stopDeadline = setTimeout(() => {
    appendLog('error', 'Le moteur n’a pas terminé son arrêt dans le délai imparti.');
    child.kill();
  }, 60_000);
  stopDeadline.unref();
  if (child.connected) child.send('shutdown', error => {
    if (error) appendLog('error', error.message);
  });
  return botStatus;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 850, minHeight: 620,
    title: 'Solana Bot — Console', backgroundColor: '#090d18', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  windows.add(win);
  win.on('closed', () => windows.delete(win));
  win.loadFile(path.join(__dirname, 'dist', 'index.html'));
  win.webContents.once('did-finish-load', () => {
    win.webContents.send('bot:status', botStatus);
    for (const entry of botLogs) win.webContents.send('bot:log', entry);
  });
}

let importing = false;
ipcMain.handle('wallets:import-solscan', async (_event, input) => {
  if (importing) throw new Error('Un import est déjà en cours.');
  importing = true;
  try {
    const owners = await discoverOwners(input, process.env.SOLSCAN_API_KEY);
    const file = path.join(dataDirectory, 'imported-wallets.json');
    return await updateSettings(async () => {
      const current = await readManualWallets(file);
      const merged = [...new Set([...current, ...owners])];
      if (merged.length > 100) throw new Error('La liste est limitée à 100 candidats importés.');
      if (merged.length !== current.length) await writeManualWallets(file, merged);
      return { found: owners.length, added: merged.length - current.length };
    });
  } finally { importing = false; }
});
ipcMain.handle('dashboard:get-snapshot', async () => loadDashboardSnapshot(dataDirectory));
ipcMain.handle('health:get-report', async () => auditDataDirectory(dataDirectory));
ipcMain.handle('settings:get', async () => readSettings(backendEnvFile));
ipcMain.handle('settings:save', async (_event, input) => ({
  settings: await updateSettings(() => saveSettings(backendEnvFile, input)),
  restartRequired: true,
  botRunning: botStatus.state !== 'stopped',
}));
ipcMain.handle('wallets:get-manual', async () => ({
  observed: (await readSettings(backendEnvFile)).targetWallets.split(/[\s,;]+/).filter(Boolean),
  paper: await readManualWallets(manualPaperWalletFile),
}));
ipcMain.handle('wallets:add-manual', async (_event, input) => {
  const wallet = String(input?.wallet || '').trim();
  if (input?.mode === 'observe') {
    const settings = await updateSettings(() => addObservedWallet(backendEnvFile, wallet));
    return { mode: 'observe', wallets: settings.targetWallets.split(/[\s,;]+/).filter(Boolean), restartRequired: true };
  }
  if (input?.mode === 'paper') {
    const wallets = await updateSettings(() => addManualWallet(manualPaperWalletFile, wallet));
    return { mode: 'paper', wallets, restartRequired: false };
  }
  throw new Error('Mode de wallet invalide.');
});
ipcMain.handle('wallets:remove-manual', async (_event, input) => {
  const wallet = String(input?.wallet || '').trim();
  if (input?.mode === 'observe') {
    const settings = await updateSettings(() => removeObservedWallet(backendEnvFile, wallet));
    return { mode: 'observe', wallets: settings.targetWallets.split(/[\s,;]+/).filter(Boolean), restartRequired: true };
  }
  if (input?.mode === 'paper') {
    const wallets = await updateSettings(() => removeManualWallet(manualPaperWalletFile, wallet));
    return { mode: 'paper', wallets, restartRequired: false };
  }
  throw new Error('Mode de wallet invalide.');
});
ipcMain.handle('bot:get-status', () => botStatus);
ipcMain.handle('bot:get-logs', () => botLogs);
ipcMain.handle('bot:get-telemetry', () => telemetry);
ipcMain.handle('bot:start', () => startBot());
ipcMain.handle('bot:stop', () => stopBot());

if (app.requestSingleInstanceLock()) {
  app.whenReady().then(createWindow);
  app.on('second-instance', () => {
    const [window] = windows;
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
} else {
  app.quit();
}
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on('before-quit', event => {
  if (!botProcess) return;
  event.preventDefault();
  quitRequested = true;
  stopBot();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
