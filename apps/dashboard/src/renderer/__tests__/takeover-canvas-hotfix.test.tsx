// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentPointerPayload, SessionSummary } from '@fish/protocol';
import type { GlobalViewSnapshot, NodeStateSnapshot } from '@fishtank/node-client';
import type {
  AgentPointerEvent,
  FishtankDashboardBridgeApi,
  InboundFramePacket,
} from '../../preload/types.js';
import { App } from '../App.js';
import { reconcileEffectiveViewport } from '../components/TakeoverCanvas.js';
import { FrameBus, type ImageBitmapLike, type MessagePortLike } from '../frame-bus.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 'sess-1',
    title: 'Docs Portal',
    url: 'https://docs.example.com/',
    origin: 'https://docs.example.com',
    state: 'working',
    needsHumanReason: null,
    needsHumanMessage: null,
    secretTainted: false,
    controlEpoch: 1,
    ariaEpoch: 1,
    parentSessionId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    adblockBlockedCount: 0,
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeStateSnapshot> = {}): NodeStateSnapshot {
  return {
    nodeId: 'node-alpha',
    name: 'Node Alpha',
    url: 'https://192.0.2.20:17421',
    layer: 'layer1_static',
    status: 'online',
    lastError: null,
    nodeInfo: {
      nodeId: 'node-alpha',
      nodeName: 'Node Alpha',
      fishVersion: '0.4.0',
      protocolMajor: 1,
      protocolMinor: 2,
      capabilities: ['binary_frames_v1', 'tabs.v1', 'pointer.v1'],
      hostname: 'node-alpha.example.local',
      platform: 'linux',
      arch: 'x64',
      keeperStatus: {
        state: 'unpaired',
        consumerId: null,
        pipePath: null,
        keychainStorage: 'ram_only',
        keeperVersion: null,
        lastCheckedAt: null,
        errorMessage: null,
      },
      trustedLanCidrs: [],
      adblock: {
        enabled: true,
        status: 'ready',
        totalBlocked: 0,
        malwareBlocked: 0,
        adsBlocked: 0,
        malwareRuleCount: 1000,
        adsRuleCount: 50000,
        lastRefreshedAt: null,
        bypassDomains: [],
        allowMalwareDomains: [],
      },
      uptimeSec: 120,
      activeSessions: 1,
      maxSessions: 12,
    },
    sessions: [makeSession()],
    pendingTls: [],
    tlsPins: [],
    lastMetrics: null,
    privacyMaskedSessions: {},
    ...overrides,
  };
}

function createFakePort(): {
  port: MessagePortLike;
  sentAcks: unknown[];
  deliver: (packet: InboundFramePacket) => void;
} {
  const sentAcks: unknown[] = [];
  const port: MessagePortLike = {
    onmessage: null,
    postMessage(msg: unknown) {
      sentAcks.push(msg);
    },
    start: vi.fn(),
    close: vi.fn(),
  };

  return {
    port,
    sentAcks,
    deliver(packet: InboundFramePacket) {
      port.onmessage?.({ data: packet } as MessageEvent);
    },
  };
}

function createTestBridge(initialSnapshot: GlobalViewSnapshot) {
  let stateCb: ((snap: GlobalViewSnapshot) => void) | null = null;
  let cursorCb:
    | ((evt: { nodeId: string; cursor: { sessionId: string; cursor: string } }) => void)
    | null = null;
  let pointerCb: ((evt: AgentPointerEvent) => void) | null = null;

  const bridge: FishtankDashboardBridgeApi = {
    getSnapshot: vi.fn(async () => initialSnapshot),
    refreshNodes: vi.fn(async () => ({ snapshot: initialSnapshot, warnings: [] })),
    getPreferences: vi.fn(async () => ({ density: '3x2' as const, pinnedTileKeys: [] })),
    setPreferences: vi.fn(async (patch) => ({
      density: patch.density ?? '3x2',
      pinnedTileKeys: patch.pinnedTileKeys ?? [],
    })),
    getConfigSummary: vi.fn(async () => ({
      allowedNodeCidrs: ['192.0.2.0/24'],
      discoveryEnabled: false,
      staticNodeIds: ['node-alpha'],
      safeStorageAvailable: true,
    })),
    addNode: vi.fn(async () => initialSnapshot),
    removeNode: vi.fn(async () => initialSnapshot),
    approveDiscoveredNode: vi.fn(async () => initialSnapshot),
    reconnectNode: vi.fn(async () => ({ ok: true })),
    keeperAutoPair: vi.fn(async () => ({
      state: 'unpaired' as const,
      consumerId: null,
      pipePath: null,
      keychainStorage: 'ram_only' as const,
      keeperVersion: null,
      lastCheckedAt: null,
      errorMessage: null,
    })),
    keeperClear: vi.fn(async () => ({
      state: 'unpaired' as const,
      consumerId: null,
      pipePath: null,
      keychainStorage: 'ram_only' as const,
      keeperVersion: null,
      lastCheckedAt: null,
      errorMessage: null,
    })),
    updateAdblockPolicy: vi.fn(async () => initialSnapshot.nodes[0]!.nodeInfo!.adblock),
    openSession: vi.fn(async () => makeSession({ sessionId: 'sess-new' })),
    closeSession: vi.fn(async () => ({ ok: true })),
    pauseSession: vi.fn(async () => makeSession({ state: 'paused' })),
    resumeSession: vi.fn(async () => makeSession({ state: 'idle' })),
    decideTls: vi.fn(async () => ({ approved: true, pin: null })),
    revokeTlsPin: vi.fn(async () => ({ ok: true })),
    acquireTakeover: vi.fn(async (nodeId, sessionId) => ({
      nodeId,
      sessionId,
      leaseId: 'lease-1',
      takeoverId: 'tk-1',
      controlEpoch: 2,
      leaseExpiresAt: '2026-01-01T00:05:00.000Z',
      viewport: { width: 1280, height: 800 },
    })),
    releaseTakeover: vi.fn(async () => ({ ok: true })),
    sendInputMouse: vi.fn(async () => ({ ok: true })),
    sendInputKey: vi.fn(async () => ({ ok: true })),
    sendInputInsertText: vi.fn(async () => ({ ok: true })),
    sendInputNavigate: vi.fn(async () => ({ ok: true })),
    sendInputViewport: vi.fn(async () => ({ ok: true })),
    selectChoose: vi.fn(async () => ({ ok: true })),
    tabNew: vi.fn(async () => ({ ok: true })),
    tabSwitch: vi.fn(async () => ({ ok: true })),
    tabClose: vi.fn(async () => ({ ok: true })),
    handleDialog: vi.fn(async () => ({ ok: true })),
    respondAuth401: vi.fn(async () => ({ ok: true })),
    cancelAuth401: vi.fn(async () => ({ ok: true })),
    setViewState: vi.fn(async () => ({ ok: true })),
    requestFramePort: vi.fn(async () => ({ ok: true })),
    setFullscreen: vi.fn(async (fullscreen: boolean) => ({ fullscreen })),
    onStateChange: (cb) => {
      stateCb = cb;
      return () => {
        stateCb = null;
      };
    },
    onTakeoverCursor: (cb) => {
      cursorCb = cb;
      return () => {
        cursorCb = null;
      };
    },
    onAgentPointer: (cb) => {
      pointerCb = cb;
      return () => {
        pointerCb = null;
      };
    },
    onSelectOpened: () => () => undefined,
    onFileChooserOpened: () => () => undefined,
    onTakeoverRevoked: () => () => undefined,
    onFocusSession: () => () => undefined,
  };

  return {
    bridge,
    emitState: (snap: GlobalViewSnapshot) => stateCb?.(snap),
    emitCursor: (nodeId: string, sessionId: string, cursor: string) =>
      cursorCb?.({ nodeId, cursor: { sessionId, cursor } }),
    emitPointer: (nodeId: string, pointer: AgentPointerPayload) =>
      pointerCb?.({ nodeId, pointer }),
  };
}

describe('Fishtank v0.4.1 Takeover Blank-Canvas & Input-Control Hotfix', () => {
  it('never resets or wipes <canvas> backing dimensions across Watch -> Takeover transitions or repeated cloned stateChange viewports', async () => {
    const drawImageSpy = vi.fn();
    const clearRectSpy = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: drawImageSpy,
      clearRect: clearRectSpy,
    } as unknown as CanvasRenderingContext2D);

    const frameBus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: async () =>
        ({
          width: 1280,
          height: 800,
          close: vi.fn(),
        }) satisfies ImageBitmapLike,
    });
    const { port, deliver } = createFakePort();
    frameBus.attachPort(port);

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [makeNode()],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:00:01.000Z',
    };
    const { bridge, emitState } = createTestBridge(initialSnapshot);

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Enter Watch mode on sess-1.
    fireEvent.click(await screen.findByTestId('tile-viewport-node-alpha:sess-1'));
    const canvas = (await screen.findByTestId('takeover-canvas')) as HTMLCanvasElement;

    // React must NOT bind dynamic width/height attributes to <canvas>.
    expect(canvas.hasAttribute('width')).toBe(false);
    expect(canvas.hasAttribute('height')).toBe(false);

    // Deliver a live 1280x800 frame from FrameBus.
    await act(async () => {
      deliver({
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        seq: 1,
        width: 1280,
        height: 800,
        flags: 0,
        jpegBytes: new Uint8Array([0xff, 0xd8, 0x01]),
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('focused-awaiting-frame')).toBeNull();
    });
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(800);
    expect(drawImageSpy).toHaveBeenCalledTimes(1);

    // Spy on setAttribute('width'/'height') and direct backing dimension resets.
    const setAttrSpy = vi.spyOn(canvas, 'setAttribute');

    // Transition Watch -> Takeover with a freshly cloned viewport object (even 1280x720)
    // and then push multiple repeated dashboard:state-change snapshots with cloned viewports.
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        emitState({
          nodes: [
            makeNode({
              sessions: [makeSession({ state: 'human_control', title: `Docs Portal ${i}` })],
              lastMetrics: {
                timestamp: `2026-01-01T00:00:1${i}.000Z`,
                nodeId: 'node-alpha',
                rssBytes: 100_000_000 + i * 1024,
                activeSessions: 1,
                connectedOwners: 1,
                uptimeSec: 120 + i * 10,
              },
            }),
          ],
          activity: [
            {
              id: `evt-${i}`,
              nodeId: 'node-alpha',
              sessionId: 'sess-1',
              timestamp: `2026-01-01T00:00:1${i}.000Z`,
              kind: 'session_updated',
              summary: `Tick ${i}`,
            },
          ],
          activeTakeover: {
            nodeId: 'node-alpha',
            sessionId: 'sess-1',
            leaseId: 'lease-1',
            takeoverId: 'tk-1',
            controlEpoch: 2,
            leaseExpiresAt: '2026-01-01T00:05:00.000Z',
            // Freshly cloned viewport object on every IPC state-change!
            viewport: { width: 1280, height: 800 },
          },
          updatedAt: `2026-01-01T00:00:1${i}.000Z`,
        });
      });
    }

    // Even if activeTakeover.viewport reports different dimensions, React must STILL never
    // mutate <canvas width/height> backing attributes (only CSS style letterboxing may update).
    act(() => {
      emitState({
        nodes: [makeNode({ sessions: [makeSession({ state: 'human_control' })] })],
        activity: [],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          leaseId: 'lease-1',
          takeoverId: 'tk-1',
          controlEpoch: 2,
          leaseExpiresAt: '2026-01-01T00:05:00.000Z',
          viewport: { width: 1440, height: 900 },
        },
        updatedAt: '2026-01-01T00:00:25.000Z',
      });
    });

    const widthHeightAttrCalls = setAttrSpy.mock.calls.filter(
      ([name]) => name === 'width' || name === 'height',
    );
    expect(widthHeightAttrCalls).toHaveLength(0);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(800);
    expect(screen.queryByTestId('focused-awaiting-frame')).toBeNull();

    frameBus.dispose();
  });

  it('does not dispatch spurious mouseReleased/keyUp on App re-renders mid-hold, while still releasing cleanly on Hand Back, session switch, and unmount', async () => {
    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          sessions: [
            makeSession({ sessionId: 'sess-1', state: 'human_control' }),
            makeSession({ sessionId: 'sess-2', title: 'Second Tab', state: 'working' }),
          ],
        }),
      ],
      activity: [],
      activeTakeover: {
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        leaseId: 'lease-1',
        takeoverId: 'tk-1',
        controlEpoch: 2,
        leaseExpiresAt: '2026-01-01T00:05:00.000Z',
        viewport: { width: 1280, height: 800 },
      },
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const { bridge, emitState, emitCursor } = createTestBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    const { unmount } = render(<App bridge={bridge} frameBus={frameBus} />);

    const shell = await screen.findByTestId('takeover-canvas-shell');
    const canvas = screen.getByTestId('takeover-canvas');

    // Hold left mouse button and 'KeyA' mid-drag / mid-hold.
    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, clientX: 100, clientY: 120 });
    fireEvent.keyDown(shell, { key: 'a', code: 'KeyA', keyCode: 65 });

    expect(bridge.sendInputMouse).toHaveBeenCalledTimes(1);
    expect(bridge.sendInputMouse).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mousePressed', button: 'left' }),
    );
    expect(bridge.sendInputKey).toHaveBeenCalledTimes(1);
    expect(bridge.sendInputKey).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'keyDown', code: 'KeyA' }),
    );

    vi.mocked(bridge.sendInputMouse).mockClear();
    vi.mocked(bridge.sendInputKey).mockClear();

    // Trigger rapid App re-renders (takeover.cursor, session.updated, activity.event, node.metrics).
    act(() => {
      emitCursor('node-alpha', 'sess-1', 'pointer');
      emitCursor('node-alpha', 'sess-1', 'text');
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', state: 'human_control', title: 'Updated' }),
              makeSession({ sessionId: 'sess-2', title: 'Second Tab', state: 'working' }),
            ],
            lastMetrics: {
              timestamp: '2026-01-01T00:00:11.000Z',
              nodeId: 'node-alpha',
              rssBytes: 200_000_000,
              activeSessions: 2,
              connectedOwners: 1,
              uptimeSec: 130,
            },
          }),
        ],
        activity: [
          {
            id: 'evt-metrics',
            nodeId: 'node-alpha',
            sessionId: 'sess-1',
            timestamp: '2026-01-01T00:00:11.000Z',
            kind: 'session_updated',
            summary: 'Metrics tick',
          },
        ],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          leaseId: 'lease-1',
          takeoverId: 'tk-1',
          controlEpoch: 2,
          leaseExpiresAt: '2026-01-01T00:05:00.000Z',
          viewport: { width: 1280, height: 800 },
        },
        updatedAt: '2026-01-01T00:00:11.000Z',
      });
    });

    // ZERO spurious mouseReleased or keyUp during routine re-renders!
    expect(bridge.sendInputMouse).not.toHaveBeenCalled();
    expect(bridge.sendInputKey).not.toHaveBeenCalled();

    // 1. Genuine session switch (sess-1 -> sess-2) MUST release held inputs on sess-1 (NOT sess-2)!
    act(() => {
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', state: 'working' }),
              makeSession({ sessionId: 'sess-2', title: 'Second Tab', state: 'human_control' }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-2',
          leaseId: 'lease-2',
          takeoverId: 'tk-2',
          controlEpoch: 3,
          leaseExpiresAt: '2026-01-01T00:06:00.000Z',
          viewport: { width: 1280, height: 800 },
        },
        updatedAt: '2026-01-01T00:00:12.000Z',
      });
    });

    expect(bridge.sendInputMouse).toHaveBeenCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mouseReleased', button: 'left' }),
    );
    expect(bridge.sendInputKey).toHaveBeenCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'keyUp', code: 'KeyA' }),
    );

    // 2. Hold inputs on sess-2, then Hand Back (In Control -> Watch) -> MUST release on sess-2!
    vi.mocked(bridge.sendInputMouse).mockClear();
    vi.mocked(bridge.sendInputKey).mockClear();

    fireEvent.mouseDown(canvas, { button: 2, buttons: 2, clientX: 200, clientY: 220 });
    fireEvent.keyDown(shell, { key: 'Shift', code: 'ShiftLeft', keyCode: 16 });
    vi.mocked(bridge.sendInputMouse).mockClear();
    vi.mocked(bridge.sendInputKey).mockClear();

    act(() => {
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', state: 'working' }),
              makeSession({ sessionId: 'sess-2', title: 'Second Tab', state: 'working' }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: null,
        updatedAt: '2026-01-01T00:00:15.000Z',
      });
    });

    // Note: App returns to grid when watchedSession was null, unmounting TakeoverCanvas -> releases held inputs!
    expect(bridge.sendInputMouse).toHaveBeenCalledWith(
      'node-alpha',
      'sess-2',
      expect.objectContaining({ action: 'mouseReleased', button: 'right' }),
    );
    expect(bridge.sendInputKey).toHaveBeenCalledWith(
      'node-alpha',
      'sess-2',
      expect.objectContaining({ action: 'keyUp', code: 'ShiftLeft' }),
    );

    // 3. Watch -> Takeover -> Hand Back (staying mounted in Watch mode) -> MUST also release cleanly!
    fireEvent.click(await screen.findByTestId('tile-viewport-node-alpha:sess-1'));
    act(() => {
      emitState({
        nodes: [makeNode({ sessions: [makeSession({ sessionId: 'sess-1', state: 'human_control' })] })],
        activity: [],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          leaseId: 'lease-3',
          takeoverId: 'tk-3',
          controlEpoch: 4,
          leaseExpiresAt: '2026-01-01T00:08:00.000Z',
          viewport: { width: 1280, height: 800 },
        },
        updatedAt: '2026-01-01T00:00:20.000Z',
      });
    });

    const shell2 = await screen.findByTestId('takeover-canvas-shell');
    const canvas2 = screen.getByTestId('takeover-canvas');
    fireEvent.mouseDown(canvas2, { button: 0, buttons: 1, clientX: 50, clientY: 60 });
    fireEvent.keyDown(shell2, { key: 'b', code: 'KeyB', keyCode: 66 });
    vi.mocked(bridge.sendInputMouse).mockClear();
    vi.mocked(bridge.sendInputKey).mockClear();

    // Transition In Control -> Watch while TakeoverCanvas stays mounted!
    act(() => {
      emitState({
        nodes: [makeNode({ sessions: [makeSession({ sessionId: 'sess-1', state: 'working' })] })],
        activity: [],
        activeTakeover: null,
        updatedAt: '2026-01-01T00:00:21.000Z',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('takeover-canvas-shell').getAttribute('data-mode')).toBe('watch');
    });
    expect(bridge.sendInputMouse).toHaveBeenCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mouseReleased', button: 'left' }),
    );
    expect(bridge.sendInputKey).toHaveBeenCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'keyUp', code: 'KeyB' }),
    );

    unmount();
    frameBus.dispose();
  });

  it('maps pointer coordinates relative to canvas rect (zero border offset), registers non-passive wheel listener, and returns focus to canvas after URL Enter', async () => {
    const addListenerSpy = vi.spyOn(HTMLCanvasElement.prototype, 'addEventListener');

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [makeNode({ sessions: [makeSession({ state: 'human_control' })] })],
      activity: [],
      activeTakeover: {
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        leaseId: 'lease-1',
        takeoverId: 'tk-1',
        controlEpoch: 2,
        leaseExpiresAt: '2026-01-01T00:05:00.000Z',
        viewport: { width: 1280, height: 800 },
      },
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const { bridge } = createTestBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    const shell = await screen.findByTestId('takeover-canvas-shell');
    const canvas = screen.getByTestId('takeover-canvas');

    // Verify wheel listener was attached with { passive: false } after passive effects flush.
    await waitFor(() => {
      expect(
        addListenerSpy.mock.calls.some(
          ([type, , opts]) =>
            type === 'wheel' &&
            typeof opts === 'object' &&
            opts !== null &&
            (opts as AddEventListenerOptions).passive === false,
        ),
      ).toBe(true);
    });

    // Mock 1px shell border (outer left=10, top=20, width=1282, height=802) vs canvas rect (left=11, top=21, width=1280, height=800).
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 20,
      right: 1292,
      bottom: 822,
      width: 1282,
      height: 802,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    });
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 11,
      top: 21,
      right: 1291,
      bottom: 821,
      width: 1280,
      height: 800,
      x: 11,
      y: 21,
      toJSON: () => ({}),
    });

    // Clicking canvas top-left (11, 21) maps to exact (0, 0) — zero 1px border offset!
    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, clientX: 11, clientY: 21 });
    expect(bridge.sendInputMouse).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mousePressed', x: 0, y: 0 }),
    );

    // Clicking canvas center (651, 421) maps to exact (640, 400).
    fireEvent.mouseUp(canvas, { button: 0, buttons: 0, clientX: 651, clientY: 421 });
    expect(bridge.sendInputMouse).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mouseReleased', x: 640, y: 400 }),
    );

    // Native wheel event is preventDefault()-ed and forwarded cleanly.
    const wheelEvt = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: 651,
      clientY: 421,
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
    });
    act(() => {
      canvas.dispatchEvent(wheelEvt);
    });
    expect(wheelEvt.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(bridge.sendInputMouse).toHaveBeenCalledWith(
        'node-alpha',
        'sess-1',
        expect.objectContaining({
          action: 'mouseWheel',
          x: 640,
          y: 400,
          deltaX: 0,
          deltaY: 120,
        }),
      );
    });

    // Submitting a URL via Enter in TakeoverBar returns focus directly to TakeoverCanvas shell.
    const urlInput = screen.getByTestId('takeover-url-input') as HTMLInputElement;
    urlInput.focus();
    expect(document.activeElement).toBe(urlInput);

    fireEvent.change(urlInput, { target: { value: 'example.com/dashboard' } });
    fireEvent.submit(urlInput.closest('form')!);

    expect(bridge.sendInputNavigate).toHaveBeenCalledWith('node-alpha', 'sess-1', {
      action: 'goto',
      url: 'https://example.com/dashboard',
    });
    expect(document.activeElement).toBe(shell);

    frameBus.dispose();
  });

  it('releases held inputs BEFORE releaseTakeover runs and swallows post-revoke IPC rejections without unhandled rejections', async () => {
    const callOrder: string[] = [];
    let leaseActive = true;

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [makeNode({ sessions: [makeSession({ state: 'human_control' })] })],
      activity: [],
      activeTakeover: {
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        leaseId: 'lease-1',
        takeoverId: 'tk-1',
        controlEpoch: 2,
        leaseExpiresAt: '2026-01-01T00:05:00.000Z',
        viewport: { width: 1280, height: 800 },
      },
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const { bridge, emitState } = createTestBridge(initialSnapshot);
    bridge.sendInputMouse = vi.fn(async (_nodeId, _sessionId, event) => {
      callOrder.push(`mouse:${event.action}`);
      if (!leaseActive) {
        throw new Error('No active takeover lease');
      }
      return { ok: true };
    });
    bridge.sendInputKey = vi.fn(async (_nodeId, _sessionId, event) => {
      callOrder.push(`key:${event.action}`);
      if (!leaseActive) {
        throw new Error('No active takeover lease');
      }
      return { ok: true };
    });
    bridge.releaseTakeover = vi.fn(async () => {
      callOrder.push('releaseTakeover');
      leaseActive = false;
      return { ok: true };
    });

    const frameBus = new FrameBus({ autoListenWindow: false });
    render(<App bridge={bridge} frameBus={frameBus} />);

    const shell = await screen.findByTestId('takeover-canvas-shell');
    const canvas = screen.getByTestId('takeover-canvas');

    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, clientX: 50, clientY: 50 });
    fireEvent.keyDown(shell, { key: 'a', code: 'KeyA', keyCode: 65 });
    callOrder.length = 0;

    // Click Hand Back directly (without manually blurring shell first) -> held inputs must
    // flush BEFORE releaseTakeover invalidates the lease!
    fireEvent.click(screen.getByTestId('takeover-handback-btn'));
    await waitFor(() => {
      expect(bridge.releaseTakeover).toHaveBeenCalledTimes(1);
    });
    expect(callOrder.indexOf('mouse:mouseReleased')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('key:keyUp')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('mouse:mouseReleased')).toBeLessThan(
      callOrder.indexOf('releaseTakeover'),
    );
    expect(callOrder.indexOf('key:keyUp')).toBeLessThan(callOrder.indexOf('releaseTakeover'));

    // Now test asynchronous server-side revoke where leaseActive is already false:
    // cleanup's release calls reject on main, and App must catch them cleanly with zero unhandled rejections.
    leaseActive = true;
    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, clientX: 60, clientY: 60 });
    leaseActive = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      act(() => {
        emitState({
          nodes: [makeNode({ sessions: [makeSession({ state: 'working' })] })],
          activity: [],
          activeTakeover: null,
          updatedAt: '2026-01-01T00:00:30.000Z',
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    frameBus.dispose();
  });
});

describe('Fishtank v0.4.2 Decoded-Bitmap Aspect Reconciliation & Anti-Stretch Click Guard', () => {
  it('reconcileEffectiveViewport preserves header within 1% tolerance and reconciles wider/narrower clamped bitmaps proportionally', () => {
    const header = { width: 1280, height: 800 };

    // Exact match and proportional downscale (<= 1% divergence) -> unchanged header viewport.
    expect(reconcileEffectiveViewport(header, { width: 1280, height: 800 })).toEqual({
      width: 1280,
      height: 800,
    });
    expect(reconcileEffectiveViewport(header, { width: 960, height: 600 })).toEqual({
      width: 1280,
      height: 800,
    });
    expect(reconcileEffectiveViewport(header, { width: 640, height: 401 })).toEqual({
      width: 1280,
      height: 800,
    });

    // Windows 48px-clamped frames (wider/shorter bitmap tagged 1280x800) -> 1280x752!
    expect(reconcileEffectiveViewport(header, { width: 1280, height: 752 })).toEqual({
      width: 1280,
      height: 752,
    });
    expect(reconcileEffectiveViewport(header, { width: 960, height: 564 })).toEqual({
      width: 1280,
      height: 752,
    });

    // Narrower/taller clamped frames -> proportionally narrowed width within header height!
    expect(reconcileEffectiveViewport(header, { width: 1000, height: 800 })).toEqual({
      width: 1000,
      height: 800,
    });
    expect(reconcileEffectiveViewport(header, { width: 750, height: 600 })).toEqual({
      width: 1000,
      height: 800,
    });

    // Null/undefined/invalid inputs safely fall back to header viewport.
    expect(reconcileEffectiveViewport(header, null)).toEqual(header);
    expect(reconcileEffectiveViewport(header, undefined)).toEqual(header);
    expect(reconcileEffectiveViewport(header, { width: 0, height: 752 })).toEqual(header);
    expect(reconcileEffectiveViewport(header, { width: 1280, height: Number.NaN })).toEqual(header);
  });

  it('renders a 1280x752 bitmap with 1280x800 header at 1280:752 CSS aspect, maps bottom-edge clicks to y=752, aligns AgentCursorOverlay, preserves canvas pixels, and resets on session switch', async () => {
    const drawImageSpy = vi.fn();
    const clearRectSpy = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: drawImageSpy,
      clearRect: clearRectSpy,
    } as unknown as CanvasRenderingContext2D);

    let nextBitmapSize = { width: 1280, height: 752 };
    const frameBus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: async () =>
        ({
          width: nextBitmapSize.width,
          height: nextBitmapSize.height,
          close: vi.fn(),
        }) satisfies ImageBitmapLike,
    });
    const { port, deliver } = createFakePort();
    frameBus.attachPort(port);

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          sessions: [
            makeSession({ sessionId: 'sess-1', state: 'human_control', activeTabId: 'tab_01' }),
            makeSession({ sessionId: 'sess-2', title: 'Fresh Session', state: 'working' }),
          ],
        }),
      ],
      activity: [],
      activeTakeover: {
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        leaseId: 'lease-1',
        takeoverId: 'tk-1',
        controlEpoch: 2,
        leaseExpiresAt: '2026-01-01T00:05:00.000Z',
        viewport: { width: 1280, height: 800 },
      },
      updatedAt: '2026-01-01T00:00:01.000Z',
    };

    const { bridge, emitState, emitPointer } = createTestBridge(initialSnapshot);
    render(<App bridge={bridge} frameBus={frameBus} />);

    const shell = await screen.findByTestId('takeover-canvas-shell');
    const canvas = screen.getByTestId('takeover-canvas') as HTMLCanvasElement;

    // Mock 1280x800 container dimensions on shell.
    Object.defineProperty(shell, 'clientWidth', { configurable: true, value: 1280 });
    Object.defineProperty(shell, 'clientHeight', { configurable: true, value: 800 });
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 800,
      width: 1280,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    // React must still never bind HTML width/height attributes on <canvas>.
    expect(canvas.hasAttribute('width')).toBe(false);
    expect(canvas.hasAttribute('height')).toBe(false);

    // Deliver clamped 1280x752 bitmap with 1280x800 binary header.
    await act(async () => {
      deliver({
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        seq: 1,
        width: 1280,
        height: 800,
        flags: 0,
        jpegBytes: new Uint8Array([0xff, 0xd8, 0x01]),
      });
    });

    // Canvas CSS letterbox MUST match 1280:752 (zero vertical stretch: 1280x752 centered with top=24px).
    await waitFor(() => {
      expect(canvas.style.width).toBe('1280px');
      expect(canvas.style.height).toBe('752px');
      expect(canvas.style.left).toBe('0px');
      expect(canvas.style.top).toBe('24px');
    });
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(752);

    // Mock canvas bounding rect matching the reconciled CSS letterbox (left=0, top=24, width=1280, height=752).
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 24,
      right: 1280,
      bottom: 776,
      width: 1280,
      height: 752,
      x: 0,
      y: 24,
      toJSON: () => ({}),
    });

    // Bottom edge click (clientY = 24 + 752 = 776) MUST map to y = 752 (NOT y = 800)!
    fireEvent.mouseDown(canvas, { button: 0, buttons: 1, clientX: 640, clientY: 776 });
    expect(bridge.sendInputMouse).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mousePressed', x: 640, y: 752 }),
    );

    // Center click (clientY = 24 + 376 = 400) maps cleanly to y = 376.
    fireEvent.mouseUp(canvas, { button: 0, buttons: 0, clientX: 640, clientY: 400 });
    expect(bridge.sendInputMouse).toHaveBeenLastCalledWith(
      'node-alpha',
      'sess-1',
      expect.objectContaining({ action: 'mouseReleased', x: 640, y: 376 }),
    );

    // Routine re-renders must still never wipe <canvas> backing pixels or bind width/height attributes.
    const setAttrSpy = vi.spyOn(canvas, 'setAttribute');
    act(() => {
      emitState({
        ...initialSnapshot,
        updatedAt: '2026-01-01T00:00:05.000Z',
      });
    });
    expect(
      setAttrSpy.mock.calls.filter(([name]) => name === 'width' || name === 'height'),
    ).toHaveLength(0);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(752);

    // Switch to Watch mode on sess-1 and verify AgentCursorOverlay aligns 1:1 with reconciled 1280x752 canvas.
    fireEvent.click(screen.getByTestId('takeover-handback-btn'));
    act(() => {
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', state: 'working', activeTabId: 'tab_01' }),
              makeSession({ sessionId: 'sess-2', title: 'Fresh Session', state: 'working' }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: null,
        updatedAt: '2026-01-01T00:00:06.000Z',
      });
    });

    // Re-enter Watch on sess-1 if App returned to grid (App returns to grid when watchedSession was null).
    if (!screen.queryByTestId('takeover-canvas-shell')) {
      fireEvent.click(await screen.findByTestId('tile-viewport-node-alpha:sess-1'));
    }
    const watchShell = await screen.findByTestId('takeover-canvas-shell');
    const watchCanvas = screen.getByTestId('takeover-canvas') as HTMLCanvasElement;
    Object.defineProperty(watchShell, 'clientWidth', { configurable: true, value: 1280 });
    Object.defineProperty(watchShell, 'clientHeight', { configurable: true, value: 800 });
    vi.spyOn(watchShell, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 1280,
      bottom: 800,
      width: 1280,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => {
      expect(watchCanvas.style.height).toBe('752px');
      expect(watchCanvas.style.top).toBe('24px');
    });

    act(() => {
      emitPointer('node-alpha', {
        sessionId: 'sess-1',
        tabId: 'tab_01',
        x: 640,
        y: 752,
        viewportWidth: 1280,
        viewportHeight: 752,
        action: 'click',
        ts: Date.now(),
      });
    });

    const cursorActor = await screen.findByTestId('watch-agent-cursor-actor');
    // Bottom edge (y=752 of 752) aligns to top=24 + height=752 = 776px!
    expect(cursorActor.style.transform).toBe('translate3d(640px, 776px, 0)');

    // Session switch (sess-1 -> sess-2) MUST reset decodedFrameSize so sess-2 starts cleanly at 1280x800!
    nextBitmapSize = { width: 1280, height: 800 };
    act(() => {
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', state: 'working' }),
              makeSession({ sessionId: 'sess-2', title: 'Fresh Session', state: 'human_control' }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-2',
          leaseId: 'lease-2',
          takeoverId: 'tk-2',
          controlEpoch: 3,
          leaseExpiresAt: '2026-01-01T00:10:00.000Z',
          viewport: { width: 1280, height: 800 },
        },
        updatedAt: '2026-01-01T00:00:10.000Z',
      });
    });

    await waitFor(() => {
      expect(watchCanvas.style.width).toBe('1280px');
      expect(watchCanvas.style.height).toBe('800px');
      expect(watchCanvas.style.top).toBe('0px');
    });

    frameBus.dispose();
  });
});
