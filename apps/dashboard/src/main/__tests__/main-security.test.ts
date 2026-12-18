import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '@fish/protocol';
import { MultiNodeHub, NodeCredentialProvider, type SafeStorageAdapter } from '@fishtank/node-client';
import { DashboardConfigStore, buildWindowsIcaclsArgs } from '../config.js';
import { MainFrameChannelBridge, type MessagePortMainLike } from '../frame-channel.js';
import {
  DASHBOARD_IPC_CHANNELS,
  UnauthorizedIpcSenderError,
  assertAuthorizedGridSender,
  registerDashboardIpcHandlers,
  type IpcMainInvokeEventLike,
  type IpcMainLike,
  type WebContentsLike,
} from '../ipc-handlers.js';
import { DashboardNotificationService } from '../notifications.js';
import {
  FORBIDDEN_PROCESS_FLAGS,
  UnsafeProcessArgvError,
  assertSafeProcessArgv,
} from '../security.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishtank-dash-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('assertSafeProcessArgv', () => {
  it('allows clean Electron startup arguments', () => {
    expect(() =>
      assertSafeProcessArgv(['/usr/bin/fishtank', '--ozone-platform=x11', '--enable-features=Foo']),
    ).not.toThrow();
  });

  it.each(FORBIDDEN_PROCESS_FLAGS)('rejects bare forbidden flag %s', (flag) => {
    expect(() => assertSafeProcessArgv(['electron', flag])).toThrow(UnsafeProcessArgvError);
  });

  it('rejects =value, single-dash, and uppercase variants of forbidden flags', () => {
    expect(() =>
      assertSafeProcessArgv(['electron', '--remote-debugging-port=9222']),
    ).toThrow(UnsafeProcessArgvError);
    expect(() =>
      assertSafeProcessArgv(['electron', '--inspect-brk=127.0.0.1:9229']),
    ).toThrow(UnsafeProcessArgvError);
    expect(() =>
      assertSafeProcessArgv(['electron', '--REMOTE-ALLOW-ORIGINS=*']),
    ).toThrow(UnsafeProcessArgvError);
    expect(() => assertSafeProcessArgv(['electron', '-disable-web-security'])).toThrow(
      UnsafeProcessArgvError,
    );
    expect(() =>
      assertSafeProcessArgv(['electron', '--ignore-certificate-errors=true']),
    ).toThrow(UnsafeProcessArgvError);
  });
});

describe('assertAuthorizedGridSender', () => {
  const mainFrame = { url: 'file:///opt/fishtank/dist/renderer/index.html' };
  const webContents: WebContentsLike = {
    id: 42,
    mainFrame,
    isDestroyed: () => false,
  };

  it('accepts exact mainFrame matching expected file URL prefix', () => {
    const event: IpcMainInvokeEventLike = {
      sender: { id: 42 },
      senderFrame: mainFrame,
    };
    expect(() =>
      assertAuthorizedGridSender(event, webContents, {
        expectedFileUrlPrefix: 'file:///opt/fishtank/dist/renderer',
      }),
    ).not.toThrow();
  });

  it('accepts exact mainFrame matching expected dev server origin', () => {
    const devFrame = { url: 'http://localhost:5173/index.html' };
    const devWc: WebContentsLike = { id: 7, mainFrame: devFrame, isDestroyed: () => false };
    expect(() =>
      assertAuthorizedGridSender(
        { sender: { id: 7 }, senderFrame: devFrame },
        devWc,
        { expectedOrigin: 'http://localhost:5173' },
      ),
    ).not.toThrow();
  });

  it('rejects unauthorized origins, subframes, wrong sender id, and destroyed webContents', () => {
    // Subframe (different object reference than mainFrame)
    expect(() =>
      assertAuthorizedGridSender(
        { sender: { id: 42 }, senderFrame: { url: mainFrame.url } },
        webContents,
        { expectedFileUrlPrefix: 'file:///opt/fishtank/dist/renderer' },
      ),
    ).toThrow(UnauthorizedIpcSenderError);

    // Null senderFrame
    expect(() =>
      assertAuthorizedGridSender({ sender: { id: 42 }, senderFrame: null }, webContents),
    ).toThrow(UnauthorizedIpcSenderError);

    // Wrong sender ID
    expect(() =>
      assertAuthorizedGridSender({ sender: { id: 99 }, senderFrame: mainFrame }, webContents),
    ).toThrow(UnauthorizedIpcSenderError);

    // Unauthorized origin
    const evilFrame = { url: 'https://evil.example/payload.html' };
    const evilWc: WebContentsLike = { id: 42, mainFrame: evilFrame, isDestroyed: () => false };
    expect(() =>
      assertAuthorizedGridSender(
        { sender: { id: 42 }, senderFrame: evilFrame },
        evilWc,
        { expectedFileUrlPrefix: 'file:///opt/fishtank/dist/renderer' },
      ),
    ).toThrow(UnauthorizedIpcSenderError);

    // Destroyed webContents
    const destroyedWc: WebContentsLike = {
      id: 42,
      mainFrame,
      isDestroyed: () => true,
    };
    expect(() =>
      assertAuthorizedGridSender({ sender: { id: 42 }, senderFrame: mainFrame }, destroyedWc),
    ).toThrow(UnauthorizedIpcSenderError);
  });
});

describe('MainFrameChannelBridge', () => {
  it('calls port1.start(), transfers port2 once, posts frames with 1 argument ONLY, and forwards frameAck', () => {
    const port1Listeners: Record<string, Array<(ev: { data: unknown }) => void>> = {};
    const postMessageSpy = vi.fn();
    const startSpy = vi.fn();
    const closeSpy = vi.fn();

    const port1: MessagePortMainLike = {
      postMessage: postMessageSpy,
      start: startSpy,
      close: closeSpy,
      on(event: 'message' | 'close', listener: (ev: { data: unknown }) => void) {
        (port1Listeners[event] ??= []).push(listener);
      },
      removeAllListeners: vi.fn(),
    };
    const port2: MessagePortMainLike = {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
      on: vi.fn(),
    };

    const ackSpy = vi.fn();
    const bridge = new MainFrameChannelBridge({
      createChannel: () => ({ port1, port2 }),
      onFrameAck: ackSpy,
    });

    const wcPostMessage = vi.fn();
    const attached = bridge.attachToWebContents({
      isDestroyed: () => false,
      postMessage: wcPostMessage,
    });

    expect(attached).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(wcPostMessage).toHaveBeenCalledTimes(1);
    expect(wcPostMessage).toHaveBeenCalledWith('fishtank:frame-port', null, [port2]);

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0x01, 0x02]);
    bridge.forwardFrame({
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 7,
      timestampMs: 1234,
      viewportWidth: 1280,
      viewportHeight: 800,
      flags: 0,
      immediateCapture: false,
      takeoverTier: false,
      jpegBytes,
    });

    // Electron 35.7.5 invariant: MessagePortMain.postMessage MUST be called with 1 argument ONLY.
    expect(postMessageSpy).toHaveBeenCalledTimes(1);
    expect(postMessageSpy.mock.calls[0]?.length).toBe(1);
    expect(postMessageSpy.mock.calls[0]?.[0]).toEqual({
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 7,
      width: 1280,
      height: 800,
      flags: 0,
      jpegBytes,
    });

    // Incoming frameAck over port1 forwards directly to ackSpy.
    for (const listener of port1Listeners.message ?? []) {
      listener({ data: { type: 'frameAck', nodeId: 'node-alpha', sessionId: 'sess-1', seq: 7 } });
    }
    expect(ackSpy).toHaveBeenCalledWith('node-alpha', 'sess-1', 7);

    bridge.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('registerDashboardIpcHandlers', () => {
  it('enforces assertAuthorizedGridSender on every channel and omits retired overlay channels', async () => {
    const handlers = new Map<
      string,
      (event: IpcMainInvokeEventLike, payload?: unknown) => Promise<unknown> | unknown
    >();
    const ipcMain: IpcMainLike = {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    };

    const mainFrame = { url: 'file:///app/dist/renderer/index.html' };
    const webContents: WebContentsLike = {
      id: 10,
      mainFrame,
      isDestroyed: () => false,
    };

    const tempDir = createTempDir();
    const fakeSafeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    };

    const configStore = new DashboardConfigStore({
      homeDir: tempDir,
      safeStorage: fakeSafeStorage,
    });
    const credentialProvider = new NodeCredentialProvider({ safeStorage: fakeSafeStorage });
    const hub = new MultiNodeHub();

    const onSetFullscreenSpy = vi.fn((fs: boolean) => fs);
    const reconcileSpy = vi.spyOn(hub, 'reconcileSubscriptions');

    const disposable = registerDashboardIpcHandlers({
      ipcMain,
      webContents,
      senderOptions: { expectedFileUrlPrefix: 'file:///app/dist/renderer' },
      hub,
      configStore,
      credentialProvider,
      isWindowVisible: () => true,
      onRefreshNodes: async () => ({ warnings: [] }),
      onRequestFramePort: () => true,
      onSetFullscreen: onSetFullscreenSpy,
    });

    // Retired single-host WebContentsView overlay channels must NOT exist.
    expect(handlers.has('fishtank:takeover:modal-overlay')).toBe(false);
    expect(handlers.has('fishtank:takeover:activity-drawer')).toBe(false);

    // Every registered channel rejects unauthorized callers.
    const unauthorizedEvent: IpcMainInvokeEventLike = {
      sender: { id: 999 },
      senderFrame: { url: 'https://untrusted.example/' },
    };
    for (const [channel, fn] of handlers.entries()) {
      await expect(fn(unauthorizedEvent, {})).rejects.toThrow(UnauthorizedIpcSenderError);
      expect(Object.values(DASHBOARD_IPC_CHANNELS)).toContain(channel);
    }

    // Authorized caller succeeds on dashboard:get-snapshot and preferences.
    const authorizedEvent: IpcMainInvokeEventLike = {
      sender: { id: 10 },
      senderFrame: mainFrame,
    };
    const snapshot = await handlers.get(DASHBOARD_IPC_CHANNELS.DASHBOARD_GET_SNAPSHOT)!(
      authorizedEvent,
    );
    expect(snapshot).toMatchObject({ nodes: [], activeTakeover: null });

    const prefs = await handlers.get(DASHBOARD_IPC_CHANNELS.DASHBOARD_SET_PREFERENCES)!(
      authorizedEvent,
      { density: '3x3', pinnedTileKeys: ['node-a:sess-1'] },
    );
    expect(prefs).toEqual({ density: '3x3', pinnedTileKeys: ['node-a:sess-1'] });

    // TAKEOVER_RELEASE must forward pause atomically to hub.releaseActiveTakeover without calling client.pauseSession.
    const releaseSpy = vi.spyOn(hub, 'releaseActiveTakeover').mockResolvedValue(undefined);
    const pauseSessionSpy = vi.fn();
    const sendTabNewSpy = vi.fn().mockReturnValue(true);
    const sendTabSwitchSpy = vi.fn().mockReturnValue(true);
    const sendTabCloseSpy = vi.fn().mockReturnValue(true);
    vi.spyOn(hub, 'getActiveTakeover').mockReturnValue({
      nodeId: 'node-a',
      sessionId: 'sess-1',
      leaseId: 'lease-1',
      takeoverId: 'tk-1',
      controlEpoch: 2,
      leaseExpiresAt: '2026-01-01T00:05:00.000Z',
      viewport: { width: 1280, height: 720 },
    });
    vi.spyOn(hub, 'getClient').mockReturnValue({
      pauseSession: pauseSessionSpy,
      sendTabNew: sendTabNewSpy,
      sendTabSwitch: sendTabSwitchSpy,
      sendTabClose: sendTabCloseSpy,
    } as unknown as ReturnType<MultiNodeHub['getClient']>);

    const releaseRes = await handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_RELEASE)!(
      authorizedEvent,
      { humanNote: 'Paused atomically', keepViewport: true, pause: true },
    );
    expect(releaseRes).toEqual({ ok: true });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith({
      humanNote: 'Paused atomically',
      keepViewport: true,
      pause: true,
    });
    expect(pauseSessionSpy).not.toHaveBeenCalled();

    // Multi-tab takeover IPC channels enforce .strict() Zod validation, active takeover lease, and forward cleanly.
    expect(
      await handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_NEW)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        url: 'https://docs.example.com/',
        activate: true,
      }),
    ).toEqual({ ok: true });
    expect(sendTabNewSpy).toHaveBeenCalledWith(
      'sess-1',
      'lease-1',
      2,
      'https://docs.example.com/',
      true,
    );

    expect(
      await handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_SWITCH)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        tabId: 'tab_02',
      }),
    ).toEqual({ ok: true });
    expect(sendTabSwitchSpy).toHaveBeenCalledWith('sess-1', 'lease-1', 2, 'tab_02');

    expect(
      await handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_CLOSE)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        tabId: 'tab_02',
      }),
    ).toEqual({ ok: true });
    expect(sendTabCloseSpy).toHaveBeenCalledWith('sess-1', 'lease-1', 2, 'tab_02');

    // Reject unknown extra fields (.strict()), disallowed URL schemes, invalid tabId, and wrong session lease.
    await expect(
      handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_NEW)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        extraProp: true,
      }),
    ).rejects.toThrow();
    await expect(
      handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_NEW)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        url: 'javascript:alert(1)',
      }),
    ).rejects.toThrow();
    await expect(
      handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_SWITCH)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-1',
        tabId: 'invalid-tab-id',
      }),
    ).rejects.toThrow();
    await expect(
      handlers.get(DASHBOARD_IPC_CHANNELS.TAKEOVER_TAB_CLOSE)!(authorizedEvent, {
        nodeId: 'node-a',
        sessionId: 'sess-other',
        tabId: 'tab_02',
      }),
    ).rejects.toThrow(/No active takeover lease/);

    // STREAM_SET_VIEW_STATE forwards focusedWatchKey cleanly and rejects unknown extra keys.
    expect(
      await handlers.get(DASHBOARD_IPC_CHANNELS.STREAM_SET_VIEW_STATE)!(authorizedEvent, {
        activeTakeoverKey: null,
        focusedWatchKey: 'node-a:sess-1',
        visibleTileKeys: [],
        watchedTileKeys: [],
      }),
    ).toEqual({ ok: true });
    expect(reconcileSpy).toHaveBeenCalledWith({
      dashboardWindowVisible: true,
      activeTakeoverKey: null,
      focusedWatchKey: 'node-a:sess-1',
      visibleTileKeys: [],
      watchedTileKeys: [],
    });

    // WINDOW_SET_FULLSCREEN validates strict boolean payload and delegates to onSetFullscreen.
    expect(
      await handlers.get(DASHBOARD_IPC_CHANNELS.WINDOW_SET_FULLSCREEN)!(authorizedEvent, {
        fullscreen: true,
      }),
    ).toEqual({ fullscreen: true });
    expect(onSetFullscreenSpy).toHaveBeenCalledWith(true);
    await expect(
      handlers.get(DASHBOARD_IPC_CHANNELS.WINDOW_SET_FULLSCREEN)!(authorizedEvent, {
        fullscreen: true,
        extra: 1,
      }),
    ).rejects.toThrow();

    disposable.dispose();
    expect(handlers.size).toBe(0);
    hub.closeAll();
    credentialProvider.zeroize();
  });
});

describe('Windows icacls inheritance & sandboxed preload bundle invariants', () => {
  it('grants (OI)(CI)F inheritance on directories and plain :F on files', () => {
    expect(buildWindowsIcaclsArgs('C:\\Users\\demo\\.fishtank', true, 'demo')).toEqual([
      'C:\\Users\\demo\\.fishtank',
      '/inheritance:r',
      '/grant:r',
      'demo:(OI)(CI)F',
    ]);
    expect(buildWindowsIcaclsArgs('C:\\Users\\demo\\.fishtank\\nodes.json', false, 'demo')).toEqual([
      'C:\\Users\\demo\\.fishtank\\nodes.json',
      '/inheritance:r',
      '/grant:r',
      'demo:F',
    ]);
  });

  it('bundles dist/preload/index.js with zero relative require() calls for sandbox: true', () => {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const preloadBundlePath = path.resolve(thisDir, '../../../dist/preload/index.js');
    expect(fs.existsSync(preloadBundlePath)).toBe(true);

    const bundleSource = fs.readFileSync(preloadBundlePath, 'utf8');
    // Sandboxed Electron preload scripts may ONLY require("electron"), never relative local modules.
    expect(bundleSource).not.toMatch(/require\s*\(\s*['"]\.\.?\//);
    expect(bundleSource).toMatch(/require\s*\(\s*['"]electron['"]\s*\)/);
  });
});

describe('DashboardNotificationService', () => {
  it('fires native notification for background needs_human and focuses session on click', () => {
    const clickHandlers: Array<() => void> = [];
    const showSpy = vi.fn();
    const focusSpy = vi.fn();

    const service = new DashboardNotificationService({
      factory: {
        isSupported: () => true,
        create: () => ({
          on: (_event, cb) => {
            clickHandlers.push(cb);
          },
          show: showSpy,
        }),
      },
      isWindowFocusedAndVisible: () => false,
      getActiveTakeoverKey: () => null,
      getNodeDisplayName: (id) => (id === 'node-alpha' ? 'Node Alpha' : id),
      onFocusSession: focusSpy,
    });

    const session: SessionSummary = {
      sessionId: 'sess-9',
      title: 'Router Admin',
      url: 'https://10.10.0.1/',
      origin: 'https://10.10.0.1',
      state: 'needs_human',
      needsHumanReason: 'captcha',
      needsHumanMessage: 'Solve verification challenge',
      secretTainted: false,
      controlEpoch: 1,
      ariaEpoch: 1,
      parentSessionId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    expect(service.notifyNeedsHuman('node-alpha', session)).toBe(true);
    expect(showSpy).toHaveBeenCalledTimes(1);

    // Duplicate burst within dedup window is suppressed.
    expect(service.notifyNeedsHuman('node-alpha', session)).toBe(false);

    expect(clickHandlers).toHaveLength(1);
    clickHandlers[0]!();
    expect(focusSpy).toHaveBeenCalledWith({
      nodeId: 'node-alpha',
      sessionId: 'sess-9',
      reason: 'captcha',
    });
  });
});
