import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrowserWindow,
  Menu,
  MessageChannelMain,
  Notification,
  app,
  ipcMain,
  safeStorage,
  session as electronSessionModule,
} from 'electron';
import {
  MultiNodeHub,
  NodeCredentialProvider,
  discoverNodes,
  makeNodeSessionKey,
  type DiscoveredNode,
  type ResolvedNodeCredentials,
  type SafeStorageAdapter,
} from '@fishtank/node-client';
import { DashboardConfigStore } from './config.js';
import { MainFrameChannelBridge } from './frame-channel.js';
import {
  registerDashboardIpcHandlers,
  type AuthorizedSenderOptions,
  type IpcMainLike,
  type WebContentsLike,
} from './ipc-handlers.js';
import { DashboardNotificationService } from './notifications.js';
import { assertSafeProcessArgv } from './security.js';

// ============================================================================
// 1. Pre-ready Startup Security Guard (MUST run BEFORE app.whenReady())
// ============================================================================

try {
  assertSafeProcessArgv(process.argv);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[fishtank:security] ${message}\n`);
  process.exit(1);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

// ============================================================================
// Constants & Runtime State
// ============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DASHBOARD_PARTITION = 'fishtank-dashboard-ui';
const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'none'";
const DEFAULT_DISCOVERY_POLL_MS = 30_000;

const safeStorageAdapter: SafeStorageAdapter = {
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (plainText: string) => safeStorage.encryptString(plainText),
  decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
};

const configStore = new DashboardConfigStore({ safeStorage: safeStorageAdapter });
const credentialProvider = new NodeCredentialProvider({ safeStorage: safeStorageAdapter });
const hub = new MultiNodeHub({ maxActivityEvents: 500 });

let mainWindow: BrowserWindow | null = null;
let ipcDisposable: { dispose(): void } | null = null;
let discoveryPollTimer: ReturnType<typeof setInterval> | null = null;
let dashboardWindowVisible = true;
let lastFocusedWatchKey: string | null = null;
let lastVisibleTileKeys: string[] = [];
let lastWatchedTileKeys: string[] = [];

const frameChannel = new MainFrameChannelBridge({
  createChannel: () => new MessageChannelMain(),
  onFrameAck: (nodeId, sessionId, seq) => {
    hub.getClient(nodeId)?.ackFrame(sessionId, seq);
  },
});

const notificationService = new DashboardNotificationService({
  factory: {
    isSupported: () => Notification.isSupported(),
    create: (opts) => new Notification(opts),
  },
  isWindowFocusedAndVisible: () =>
    Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()),
  getActiveTakeoverKey: () => {
    const active = hub.getActiveTakeover();
    return active ? makeNodeSessionKey(active.nodeId, active.sessionId) : lastFocusedWatchKey;
  },
  getNodeDisplayName: (nodeId) => {
    const found = hub.getSnapshot().nodes.find((n) => n.nodeId === nodeId);
    return found?.name ?? nodeId;
  },
  onFocusSession: (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('dashboard:focus-session', event);
    }
  },
});

function syncWindowVisibility(visible: boolean): void {
  dashboardWindowVisible = visible;
  const active = hub.getActiveTakeover();
  hub.reconcileSubscriptions({
    dashboardWindowVisible: visible,
    activeTakeoverKey: active ? makeNodeSessionKey(active.nodeId, active.sessionId) : null,
    focusedWatchKey: lastFocusedWatchKey,
    visibleTileKeys: lastVisibleTileKeys,
    watchedTileKeys: lastWatchedTileKeys,
  });
}

function connectDiscoveredNode(node: DiscoveredNode): void {
  if (node.trustMode === 'pending_approval' || !node.tls) {
    hub.addPendingApprovalNode({
      nodeId: node.nodeId,
      name: node.name,
      url: node.url,
      layer: node.layer,
      certSha256: node.certSha256,
      announcedHost: node.announcedHost,
      discoveredAt: node.discoveredAt,
    });
    return;
  }

  // Skip re-adding if an identical connected/connecting client already exists for this nodeId.
  const existingClient = hub.getClient(node.nodeId);
  if (existingClient && existingClient.baseUrl.origin === node.url) {
    return;
  }

  let credentials: ResolvedNodeCredentials | undefined;
  if (node.auth.mode !== 'none') {
    credentials = credentialProvider.resolveCredentials(node.nodeId, node.auth, {
      layer: node.layer,
    });
  }

  hub.addNode({
    name: node.name,
    autoConnect: true,
    clientOptions: {
      nodeId: node.nodeId,
      url: node.url,
      layer: node.layer,
      tls: node.tls,
      credentials,
      clientName: 'Fishtank Global View',
      clientVersion: '0.3.2',
    },
  });
}

async function refreshDiscoveredNodes(): Promise<{ warnings: string[] }> {
  const result = await discoverNodes({
    staticNodesPath: configStore.nodesPath,
    enableLocalAutoDetect: true,
  });

  const activeDiscoveredIds = new Set(result.nodes.map((n) => n.nodeId));
  const warnings = [...result.warnings];

  // Remove stale nodes that are no longer discovered or configured.
  for (const existingId of hub.getNodeIds()) {
    if (!activeDiscoveredIds.has(existingId)) {
      hub.removeNode(existingId);
      credentialProvider.zeroizeNode(existingId);
    }
  }

  for (const node of result.nodes) {
    try {
      connectDiscoveredNode(node);
    } catch (err) {
      warnings.push(
        `Failed to initialize node "${node.nodeId}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { warnings };
}

function wireHubEvents(): void {
  hub.on('stateChange', (snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:state-change', snapshot);
    }
  });

  hub.on('frame', (frame) => {
    frameChannel.forwardFrame(frame);
  });

  hub.on('needsHuman', ({ nodeId, session }) => {
    notificationService.notifyNeedsHuman(nodeId, session);
  });

  hub.on('tlsPending', ({ nodeId, approval }) => {
    notificationService.notifyTlsPending(nodeId, approval);
  });

  hub.on('takeoverCursor', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:takeover-cursor', event);
    }
  });

  hub.on('agentPointer', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:agent-pointer', event);
    }
  });

  hub.on('agentPointerCleared', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:agent-pointer-cleared', event);
    }
  });

  hub.on('selectOpened', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:select-opened', event);
    }
  });

  hub.on('fileChooserOpened', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:file-chooser-opened', event);
    }
  });

  hub.on('takeoverRevoked', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:takeover-revoked', event);
    }
  });
}

async function bootstrapDashboard(): Promise<void> {
  // Disable Electron's default Ctrl+W / Cmd+W close-window menu accelerator so
  // Ctrl+W / Cmd+W closes the remote browser tab during Takeover instead of closing Fishtank.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
        {
          label: 'Edit',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
      ]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }

  const dashboardSession = electronSessionModule.fromPartition(DASHBOARD_PARTITION, {
    cache: false,
  });

  // Fail-closed permission & CSP policies for the Owner Dashboard UI partition.
  dashboardSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  dashboardSession.setPermissionCheckHandler(() => false);
  dashboardSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string | string[]> = {
      ...(details.responseHeaders ?? {}),
      'Content-Security-Policy': [DASHBOARD_CSP],
      'X-Content-Type-Options': ['nosniff'],
    };
    callback({ responseHeaders });
  });

  const preloadPath = path.join(__dirname, '../preload/index.js');
  const win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 960,
    minHeight: 640,
    title: 'Fishtank — Multi-Host Browser Global View',
    backgroundColor: '#050c14',
    show: true,
    webPreferences: {
      session: dashboardSession,
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = win;

  // Strict zero remote navigation / zero popups in the dashboard window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  // Window visibility hooks immediately drop background streams to tier: 'none'.
  win.on('minimize', () => syncWindowVisibility(false));
  win.on('hide', () => syncWindowVisibility(false));
  win.on('restore', () => syncWindowVisibility(true));
  win.on('show', () => syncWindowVisibility(true));
  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('dashboard:fullscreen-change', true);
    }
  });
  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('dashboard:fullscreen-change', false);
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  const rendererDir = path.resolve(__dirname, '../renderer');
  const rendererIndexHtml = path.join(rendererDir, 'index.html');

  let senderOptions: AuthorizedSenderOptions;
  if (devServerUrl && !app.isPackaged) {
    const parsedDev = new URL(devServerUrl);
    senderOptions = { expectedOrigin: parsedDev.origin };
  } else {
    senderOptions = { expectedFileUrlPrefix: pathToFileURL(rendererDir).href };
  }

  // Intercept view-state updates so visibility hooks preserve latest focus/visible/watched sets.
  const originalReconcile = hub.reconcileSubscriptions.bind(hub);
  hub.reconcileSubscriptions = ((view, forceNodeId) => {
    if (view) {
      lastFocusedWatchKey = view.focusedWatchKey ?? null;
      lastVisibleTileKeys = [...view.visibleTileKeys];
      lastWatchedTileKeys = [...view.watchedTileKeys];
    }
    return originalReconcile(view, forceNodeId);
  }) as typeof hub.reconcileSubscriptions;

  ipcDisposable = registerDashboardIpcHandlers({
    ipcMain: ipcMain as unknown as IpcMainLike,
    webContents: win.webContents as unknown as WebContentsLike,
    senderOptions,
    hub,
    configStore,
    credentialProvider,
    isWindowVisible: () => dashboardWindowVisible,
    onRefreshNodes: refreshDiscoveredNodes,
    onRequestFramePort: () => frameChannel.attachToWebContents(win.webContents),
    onSetFullscreen: (fullscreen) => {
      if (win.isDestroyed()) {
        return false;
      }
      win.setFullScreen(fullscreen);
      return win.isFullScreen();
    },
  });

  wireHubEvents();

  win.webContents.on('did-finish-load', () => {
    frameChannel.attachToWebContents(win.webContents);
    win.webContents.send('dashboard:state-change', hub.getSnapshot());
  });

  if (devServerUrl && !app.isPackaged) {
    await win.loadURL(devServerUrl);
  } else {
    await win.loadFile(rendererIndexHtml);
  }

  await refreshDiscoveredNodes().catch((err) => {
    process.stderr.write(
      `[fishtank:discovery] Initial discovery error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  });

  const nodesFile = configStore.loadNodesFile();
  const pollIntervalMs = nodesFile.discovery?.pollIntervalMs ?? DEFAULT_DISCOVERY_POLL_MS;
  discoveryPollTimer = setInterval(() => {
    void refreshDiscoveredNodes().catch(() => {
      // Errors are surfaced via node state and warnings.
    });
  }, pollIntervalMs);
  discoveryPollTimer.unref?.();

  win.on('closed', () => {
    mainWindow = null;
    frameChannel.close();
  });
}

let shutdownState: 'idle' | 'releasing' | 'done' = 'idle';
const SHUTDOWN_RELEASE_TIMEOUT_MS = 1_500;

function teardownAndZeroize(): void {
  if (discoveryPollTimer) {
    clearInterval(discoveryPollTimer);
    discoveryPollTimer = null;
  }
  frameChannel.close();
  ipcDisposable?.dispose();
  ipcDisposable = null;
  hub.closeAll();
  credentialProvider.zeroize();
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', (event) => {
  if (shutdownState === 'done') {
    return;
  }
  if (shutdownState === 'releasing') {
    event.preventDefault();
    return;
  }

  if (hub.getActiveTakeover()) {
    event.preventDefault();
    shutdownState = 'releasing';
    let releaseTimer: ReturnType<typeof setTimeout> | null = null;
    void Promise.race([
      hub.releaseActiveTakeover().catch(() => undefined),
      new Promise<void>((resolve) => {
        releaseTimer = setTimeout(resolve, SHUTDOWN_RELEASE_TIMEOUT_MS);
        releaseTimer.unref?.();
      }),
    ]).finally(() => {
      if (releaseTimer !== null) {
        clearTimeout(releaseTimer);
      }
      teardownAndZeroize();
      shutdownState = 'done';
      app.quit();
    });
    return;
  }

  teardownAndZeroize();
  shutdownState = 'done';
});

app.on('window-all-closed', () => {
  app.quit();
});

void app.whenReady().then(() => bootstrapDashboard());
