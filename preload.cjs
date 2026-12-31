const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopApi', {
  isDesktop: true,
  openMain: () => ipcRenderer.invoke('app:open-main'),
  minimizeToTray: () => ipcRenderer.invoke('app:minimize-to-tray'),
  showWidget: () => ipcRenderer.invoke('app:show-widget'),
  hideWidget: () => ipcRenderer.invoke('app:hide-widget'),
  toggleWidget: () => ipcRenderer.invoke('app:toggle-widget'),
  launchAntigravity: () => ipcRenderer.invoke('app:launch-antigravity'),
  openConversationsDir: () => ipcRenderer.invoke('app:open-conversations-dir'),
  pickFolder: (defaultPath) => ipcRenderer.invoke('app:pick-folder', defaultPath),
  getSettings: () => ipcRenderer.invoke('app:get-settings'),
  updateSettings: (patch) => ipcRenderer.invoke('app:update-settings', patch),
  onSettingsUpdated: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_ev, s) => cb(s);
    ipcRenderer.on('app:settings-updated', handler);
    return () => ipcRenderer.removeListener('app:settings-updated', handler);
  },
});
