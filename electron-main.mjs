import { app, BrowserWindow, Tray, Menu, screen, ipcMain, nativeImage, globalShortcut, shell, Notification, dialog } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from './server.mjs';
import { getStats, getAgyQuota, isAntigravityRunning } from './stats-service.mjs';
import { startAutoResumeScheduler } from './auto-resume-service.mjs';
import { checkLeftoverQuotaAlert } from './quota-history-service.mjs';
import { setConfiguredProxy, writeJsonAtomic, readJsonSafe } from './utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICON_PATH = path.join(__dirname, 'assets', 'icon.png');
const ICON_ICO_PATH = path.join(__dirname, 'assets', 'icon.ico');
const CONFIG_PATH = path.join(app.getPath('userData'), 'monitor-settings.json');

const APP_USER_MODEL_ID = 'com.antigravity.token.monitor.v2';

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

function getAppIconPath() {
  return process.platform === 'win32' && fs.existsSync(ICON_ICO_PATH) ? ICON_ICO_PATH : ICON_PATH;
}

function ensureWindowsStartMenuShortcut() {
  if (process.platform !== 'win32') return;
  try {
    const startMenuDir = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    fs.mkdirSync(startMenuDir, { recursive: true });
    const shortcutPath = path.join(startMenuDir, 'Antigravity Token Monitor.lnk');
    shell.writeShortcutLink(shortcutPath, fs.existsSync(shortcutPath) ? 'update' : 'create', {
      target: process.execPath,
      args: `"${__dirname}"`,
      cwd: __dirname,
      description: 'Antigravity Token Monitor & Auto-Resume',
      icon: getAppIconPath(),
      iconIndex: 0,
      appUserModelId: APP_USER_MODEL_ID,
    });
  } catch {
    // non-fatal
  }
}

let mainWindow = null;
let widgetWindow = null;
let tray = null;
let serverUrl = 'http://127.0.0.1:3456';
let isQuitting = false;
let lastAgyRunning = false;
let lastAlertDate = '';

let userSettings = {
  autoPopupOnAntigravity: true,
  autoLaunch: false,
  dailyBudgetUsd: 10,
  dailyTokenLimitM: 80,
  customPricing: {},
  lang: 'en',
  currency: 'USD',
  exchangeRate: 7.2,
  widgetOpacity: 0.96,
  widgetBounds: null,
  leftoverAlertEnabled: true,
  leftoverAlertMinutes: 30,
  leftoverAlertMinPct: 40,
  subscriptionMonthlyUsd: 20,
  projectBudgets: {},
  proxyUrl: '',
};

function clampOpacity(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0.96;
  return Math.max(0.35, Math.min(1, n));
}

function loadSettings() {
  const parsed = readJsonSafe(CONFIG_PATH, null);
  if (parsed && typeof parsed === 'object') {
    userSettings = { ...userSettings, ...parsed };
  }
  userSettings.widgetOpacity = clampOpacity(userSettings.widgetOpacity);
  if (!userSettings.currency) userSettings.currency = 'USD';
  if (!Number.isFinite(Number(userSettings.exchangeRate)) || Number(userSettings.exchangeRate) <= 0) {
    userSettings.exchangeRate = 7.2;
  }
  setConfiguredProxy(userSettings.proxyUrl || '');
  const login = app.getLoginItemSettings();
  userSettings.autoLaunch = Boolean(login.openAtLogin);
}

function saveSettings() {
  try {
    writeJsonAtomic(CONFIG_PATH, userSettings, { pretty: true });
  } catch {
    // ignore write error
  }
}

function isBoundsVisibleOnAnyDisplay(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return false;
  const w = Number(bounds.width) || 336;
  const h = Number(bounds.height) || 268;
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    return (
      bounds.x + w > wa.x + 40 &&
      bounds.x < wa.x + wa.width - 40 &&
      bounds.y + h > wa.y + 40 &&
      bounds.y < wa.y + wa.height - 40
    );
  });
}

function getWidgetPosition(width, height) {
  if (userSettings.widgetBounds && isBoundsVisibleOnAnyDisplay(userSettings.widgetBounds)) {
    return {
      x: Math.round(userSettings.widgetBounds.x),
      y: Math.round(userSettings.widgetBounds.y),
    };
  }
  return getTopRightPosition(width, height);
}

function broadcastSettingsUpdated() {
  for (const win of [mainWindow, widgetWindow]) {
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('app:settings-updated', userSettings);
      } catch {
        // ignore
      }
    }
  }
}

function getTopRightPosition(width, height) {
  const { workArea } = screen.getPrimaryDisplay();
  return {
    x: Math.round(workArea.x + workArea.width - width - 18),
    y: Math.round(workArea.y + 18),
  };
}

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  const winIcon = nativeImage.createFromPath(process.platform === 'win32' && fs.existsSync(ICON_ICO_PATH) ? ICON_ICO_PATH : ICON_PATH);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 920,
    minHeight: 620,
    title: 'Antigravity Token Analytics',
    icon: winIcon,
    autoHideMenuBar: true,
    backgroundColor: '#f6f8fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setIcon(winIcon);
  if (process.platform === 'win32' && typeof mainWindow.setAppDetails === 'function') {
    mainWindow.setAppDetails({
      appId: APP_USER_MODEL_ID,
      appIconPath: getAppIconPath(),
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}" "${__dirname}"`,
      relaunchDisplayName: 'Antigravity Token Monitor',
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(serverUrl)) return { action: 'allow' };
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(serverUrl)) {
      event.preventDefault();
      shell.openExternal(url).catch(() => {});
    }
  });

  mainWindow.loadURL(serverUrl);

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

let widgetMoveTimer = null;

function createWidgetWindow({ show = true } = {}) {
  const width = 336;
  const height = 278;
  const pos = getWidgetPosition(width, height);

  if (widgetWindow && !widgetWindow.isDestroyed()) {
    widgetWindow.setOpacity(clampOpacity(userSettings.widgetOpacity));
    if (show) {
      widgetWindow.setPosition(pos.x, pos.y);
      widgetWindow.showInactive();
    }
    return;
  }

  widgetWindow = new BrowserWindow({
    width,
    height,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    show: false,
    opacity: clampOpacity(userSettings.widgetOpacity),
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  widgetWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  widgetWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(serverUrl)) event.preventDefault();
  });

  widgetWindow.on('moved', () => {
    if (widgetMoveTimer) clearTimeout(widgetMoveTimer);
    widgetMoveTimer = setTimeout(() => {
      if (!widgetWindow || widgetWindow.isDestroyed()) return;
      const b = widgetWindow.getBounds();
      userSettings.widgetBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      saveSettings();
    }, 350);
  });

  widgetWindow.loadURL(`${serverUrl}/widget.html`);
  widgetWindow.once('ready-to-show', () => {
    widgetWindow.setOpacity(clampOpacity(userSettings.widgetOpacity));
    if (show) widgetWindow.showInactive();
  });

  widgetWindow.on('closed', () => {
    widgetWindow = null;
  });
}

function toggleWidget() {
  if (widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible()) {
    widgetWindow.hide();
  } else {
    createWidgetWindow({ show: true });
  }
  refreshTrayMenu();
}

function launchAntigravityApp() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'Antigravity.exe'),
  ];
  const exe = candidates.find((p) => p && fs.existsSync(p));
  if (exe) {
    execFile(exe, [], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
  return false;
}

function refreshTrayMenu() {
  if (!tray) return;
  const isZh = userSettings.lang === 'zh';
  const widgetVisible = Boolean(widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible());
  const menu = Menu.buildFromTemplate([
    {
      label: isZh ? '打开主面板' : 'Open Dashboard',
      click: () => createMainWindow(),
    },
    {
      label: widgetVisible
        ? (isZh ? '隐藏悬浮窗 (Ctrl+Shift+A)' : 'Hide Widget (Ctrl+Shift+A)')
        : (isZh ? '显示悬浮窗 (Ctrl+Shift+A)' : 'Show Widget (Ctrl+Shift+A)'),
      click: () => toggleWidget(),
    },
    { type: 'separator' },
    {
      label: isZh ? '启动 Antigravity' : 'Launch Antigravity',
      click: () => launchAntigravityApp(),
    },
    {
      label: isZh ? '打开对话数据目录' : 'Open Conversations Folder',
      click: () => {
        const dir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
        shell.openPath(dir);
      },
    },
    { type: 'separator' },
    {
      label: isZh ? '打开 Antigravity 时自动弹出悬浮窗' : 'Auto-show widget when Antigravity launches',
      type: 'checkbox',
      checked: userSettings.autoPopupOnAntigravity,
      click: (item) => {
        userSettings.autoPopupOnAntigravity = item.checked;
        saveSettings();
      },
    },
    {
      label: isZh ? '开机自启' : 'Launch at Login',
      type: 'checkbox',
      checked: userSettings.autoLaunch,
      click: (item) => {
        userSettings.autoLaunch = item.checked;
        app.setLoginItemSettings({ openAtLogin: item.checked });
        saveSettings();
      },
    },
    { type: 'separator' },
    {
      label: isZh ? '刷新数据与 API 价格' : 'Refresh Stats & API Pricing',
      click: async () => {
        await getStats({ force: true, refreshPricing: true }).catch(() => {});
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
        if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.webContents.reload();
      },
    },
    { type: 'separator' },
    {
      label: isZh ? '退出' : 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function setupTray() {
  const icon = nativeImage.createFromPath(getAppIconPath());
  tray = new Tray(icon);
  tray.setToolTip('Antigravity Token Monitor');
  tray.on('double-click', () => createMainWindow());
  tray.on('click', () => refreshTrayMenu());
  refreshTrayMenu();
}

function getLocalDateStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function checkBudgetAlert() {
  const today = getLocalDateStr();
  try {
    const data = await getStats({ force: false });
    const row = (data.daily || []).find((d) => d.date === today);
    const isZh = userSettings.lang === 'zh';

    if (row && lastAlertDate !== today) {
      const overUsd = userSettings.dailyBudgetUsd > 0 && row.totalCost >= userSettings.dailyBudgetUsd;
      const overTok = userSettings.dailyTokenLimitM > 0 && row.totalTokens >= userSettings.dailyTokenLimitM * 1e6;
      if (overUsd || overTok) {
        lastAlertDate = today;
        const curr = userSettings.currency === 'CNY' ? '¥' : '$';
        const rate = userSettings.currency === 'CNY' ? Number(userSettings.exchangeRate || 7.2) : 1;
        new Notification({
          title: isZh ? 'Antigravity 用量提醒' : 'Antigravity Usage Alert',
          body: isZh
            ? `今日已消耗 ${(row.totalTokens / 1e6).toFixed(2)}M tokens（${curr}${(row.totalCost * rate).toFixed(2)}），已达到设定阈值。`
            : `Today's usage reached ${(row.totalTokens / 1e6).toFixed(2)}M tokens (${curr}${(row.totalCost * rate).toFixed(2)}), exceeding your alert threshold.`,
          icon: getAppIconPath(),
        }).show();
      }
    }

    // Leftover quota alert before reset (won't waste unused quota!)
    const agyQuota = data.agyQuota || await getAgyQuota();
    const leftover = checkLeftoverQuotaAlert(agyQuota, userSettings);
    if (leftover) {
      const bLabel = leftover.bucket === 'weekly'
        ? (isZh ? '本周' : 'Weekly')
        : (isZh ? '5小时' : '5h');
      new Notification({
        title: isZh ? `Antigravity ${bLabel}额度余量提醒` : `Antigravity ${bLabel} Leftover Quota`,
        body: isZh
          ? `距离重置仅剩 ${leftover.minutesToReset} 分钟，当前仍余 ${leftover.remainingPct}% 额度，可抓紧安排后台任务或复盘。`
          : `${leftover.minutesToReset}m until reset with ${leftover.remainingPct}% remaining. Good time to run queued tasks or reflections.`,
        icon: getAppIconPath(),
      }).show();
    }
  } catch {
    // ignore
  }
}

let watcherTimer = null;
let budgetTimer = null;
let watcherBusy = false;
let budgetBusy = false;

function startAntigravityWatcher() {
  const check = async () => {
    if (watcherBusy) return;
    watcherBusy = true;
    try {
      const running = await isAntigravityRunning();
      if (running && !lastAgyRunning && userSettings.autoPopupOnAntigravity) {
        createWidgetWindow({ show: true });
        refreshTrayMenu();
      }
      lastAgyRunning = running;
    } finally {
      watcherBusy = false;
    }
  };
  const runBudget = async () => {
    if (budgetBusy) return;
    budgetBusy = true;
    try {
      await checkBudgetAlert();
    } finally {
      budgetBusy = false;
    }
  };
  check();
  watcherTimer = setInterval(check, 10000);
  budgetTimer = setInterval(runBudget, 45000);
}

ipcMain.handle('app:open-main', () => createMainWindow());
ipcMain.handle('app:minimize-to-tray', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
});
ipcMain.handle('app:show-widget', () => {
  createWidgetWindow({ show: true });
  refreshTrayMenu();
});
ipcMain.handle('app:hide-widget', () => {
  if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.hide();
  refreshTrayMenu();
});
ipcMain.handle('app:toggle-widget', () => toggleWidget());
ipcMain.handle('app:launch-antigravity', () => launchAntigravityApp());
ipcMain.handle('app:open-conversations-dir', () => {
  const dir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  return shell.openPath(dir);
});
ipcMain.handle('app:pick-folder', async (_ev, defaultPath) => {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const opts = {
    properties: ['openDirectory'],
    title: userSettings.lang === 'zh' ? '选择工作区目录' : 'Select Workspace Folder',
  };
  if (defaultPath && typeof defaultPath === 'string' && fs.existsSync(defaultPath)) {
    opts.defaultPath = defaultPath;
  }
  const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
  return res.filePaths[0];
});

const ALLOWED_SETTING_KEYS = new Set([
  'autoLaunch',
  'autoPopupOnAntigravity',
  'dailyBudgetUsd',
  'dailyTokenLimitM',
  'customPricing',
  'widgetOpacity',
  'widgetBounds',
  'lang',
  'currency',
  'exchangeRate',
  'leftoverAlertEnabled',
  'leftoverAlertMinutes',
  'leftoverAlertMinPct',
  'subscriptionMonthlyUsd',
  'projectBudgets',
  'proxyUrl',
]);

ipcMain.handle('app:get-settings', () => userSettings);
ipcMain.handle('app:update-settings', (_ev, patch) => {
  if (patch && typeof patch === 'object') {
    for (const [key, value] of Object.entries(patch)) {
      if (ALLOWED_SETTING_KEYS.has(key)) {
        userSettings[key] = value;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'widgetOpacity')) {
      userSettings.widgetOpacity = clampOpacity(userSettings.widgetOpacity);
      if (widgetWindow && !widgetWindow.isDestroyed()) {
        widgetWindow.setOpacity(userSettings.widgetOpacity);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'proxyUrl')) {
      setConfiguredProxy(userSettings.proxyUrl || '');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'autoLaunch')) {
      app.setLoginItemSettings({ openAtLogin: Boolean(patch.autoLaunch) });
    }
    saveSettings();
    refreshTrayMenu();
    broadcastSettingsUpdated();
  }
  return userSettings;
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => createMainWindow());

  app.whenReady().then(async () => {
    loadSettings();
    const port = 3456;
    try {
      await createDashboardServer({ port, host: '127.0.0.1', getSettings: () => userSettings });
      serverUrl = `http://127.0.0.1:${port}`;
    } catch (err) {
      if (err && err.code !== 'EADDRINUSE') throw err;
      const srv = await createDashboardServer({ port: 0, host: '127.0.0.1', getSettings: () => userSettings });
      serverUrl = `http://127.0.0.1:${srv.address().port}`;
    }

    setupTray();
    ensureWindowsStartMenuShortcut();
    createMainWindow();
    createWidgetWindow({ show: true });
    startAntigravityWatcher();
    startAutoResumeScheduler({
      onNotify: (title, body, meta) => {
        const isZh = userSettings.lang === 'zh';
        let nTitle = title;
        let nBody = body;
        if (meta && !isZh) {
          const tName = meta.taskTitle || 'task';
          if (meta.type === 'started') {
            nTitle = 'Auto-Resume Started';
            nBody = `Resuming: ${tName}`;
          } else if (meta.type === 'handoff') {
            nTitle = 'Switched to Handoff Mode';
            nBody = `Desktop session not in CLI store. Resuming from local transcript & brain artifacts: ${tName}`;
          } else if (meta.type === 'completed') {
            nTitle = 'Auto-Resume Completed';
            nBody = `Finished: ${tName}`;
          } else if (meta.type === 'failed') {
            nTitle = 'Auto-Resume Failed';
            nBody = `${tName}: ${meta.error || 'See logs'}`;
          }
        }
        new Notification({
          title: nTitle,
          body: nBody,
          icon: getAppIconPath(),
        }).show();
      },
    });

    globalShortcut.register('CommandOrControl+Shift+A', () => {
      toggleWidget();
    });
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('window-all-closed', (e) => {
    e.preventDefault();
  });
}
