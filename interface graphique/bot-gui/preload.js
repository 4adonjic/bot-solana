const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('botDashboard', Object.freeze({
  getSnapshot: () => ipcRenderer.invoke('dashboard:get-snapshot'),
  getHealthReport: () => ipcRenderer.invoke('health:get-report'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: settings => ipcRenderer.invoke('settings:save', settings),
  importSolscan: input => ipcRenderer.invoke('wallets:import-solscan', input),
  getManualWallets: () => ipcRenderer.invoke('wallets:get-manual'),
  addManualWallet: input => ipcRenderer.invoke('wallets:add-manual', input),
  removeManualWallet: input => ipcRenderer.invoke('wallets:remove-manual', input),
  getBotStatus: () => ipcRenderer.invoke('bot:get-status'),
  getBotLogs: () => ipcRenderer.invoke('bot:get-logs'),
  getBotTelemetry: () => ipcRenderer.invoke('bot:get-telemetry'),
  startBot: () => ipcRenderer.invoke('bot:start'),
  stopBot: () => ipcRenderer.invoke('bot:stop'),
  onBotTelemetry: callback => {
    const listener = (_event, telemetry) => callback(telemetry);
    ipcRenderer.on('bot:telemetry', listener);
    return () => ipcRenderer.removeListener('bot:telemetry', listener);
  },
  onBotStatus: callback => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('bot:status', listener);
    return () => ipcRenderer.removeListener('bot:status', listener);
  },
  onBotLog: callback => {
    const listener = (_event, entry) => callback(entry);
    ipcRenderer.on('bot:log', listener);
    return () => ipcRenderer.removeListener('bot:log', listener);
  },
}));
