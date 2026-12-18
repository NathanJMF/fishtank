// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentPointerAction, AgentPointerPayload, SessionSummary, TabSummary } from '@fish/protocol';
import type { GlobalViewSnapshot, NodeStateSnapshot } from '@fishtank/node-client';
import type {
  AgentPointerClearedEvent,
  AgentPointerEvent,
  FishtankDashboardBridgeApi,
} from '../../preload/types.js';
import { App } from '../App.js';
import {
  AGENT_POINTER_BOX_DURATION_MS,
  AGENT_POINTER_EXPIRE_MS,
  AGENT_POINTER_FADE_MS,
  AGENT_POINTER_RIPPLE_DURATION_MS,
  getAgentPointerRippleDurationMs,
} from '../agent-pointer-state.js';
import {
  computeContainedRect,
  mapAgentPointerToOverlay,
} from '../components/AgentCursorOverlay.js';
import { FrameBus } from '../frame-bus.js';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

function makeTab(overrides: Partial<TabSummary> & { tabId: string }): TabSummary {
  return {
    index: 0,
    title: 'Docs Portal',
    url: 'https://docs.example.com/',
    origin: 'https://docs.example.com',
    active: true,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  const tab1 = makeTab({ tabId: 'tab_01', index: 0, active: true });
  const tab2 = makeTab({
    tabId: 'tab_02',
    index: 1,
    title: 'Settings',
    url: 'https://docs.example.com/settings',
    active: false,
  });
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
    activeTabId: 'tab_01',
    tabs: [tab1, tab2],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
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
      fishVersion: '0.3.1',
      protocolMajor: 1,
      protocolMinor: 2,
      capabilities: ['binary_frames_v1', 'select_popover_v1', 'tabs.v1', 'pointer.v1'],
      hostname: 'node-alpha.example.local',
      platform: 'linux',
      arch: 'x64',
      keeperStatus: {
        state: 'paired_ram',
        consumerId: 'fish',
        pipePath: '/run/user/1000/keeper/consumer.sock',
        keychainStorage: 'ram_only',
        keeperVersion: '0.3.1',
        lastCheckedAt: null,
        errorMessage: null,
      },
      trustedLanCidrs: [],
      adblock: {
        enabled: true,
        status: 'ready',
        totalBlocked: 10,
        malwareBlocked: 0,
        adsBlocked: 10,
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

function makePointer(overrides: Partial<AgentPointerPayload> = {}): AgentPointerPayload {
  return {
    sessionId: 'sess-1',
    tabId: 'tab_01',
    x: 640,
    y: 360,
    viewportWidth: 1280,
    viewportHeight: 720,
    action: 'click',
    box: { x: 600, y: 340, width: 120, height: 40 },
    ts: 1734540000000,
    ...overrides,
  };
}

function createPointerTestBridge(initialSnapshot: GlobalViewSnapshot) {
  let stateCb: ((snap: GlobalViewSnapshot) => void) | null = null;
  let pointerCb: ((evt: AgentPointerEvent) => void) | null = null;
  let pointerClearedCb: ((evt: AgentPointerClearedEvent) => void) | null = null;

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
    keeperAutoPair: vi.fn(async () => initialSnapshot.nodes[0]!.nodeInfo!.keeperStatus),
    keeperClear: vi.fn(async () => initialSnapshot.nodes[0]!.nodeInfo!.keeperStatus),
    updateAdblockPolicy: vi.fn(async () => initialSnapshot.nodes[0]!.nodeInfo!.adblock),
    openSession: vi.fn(async () => makeSession()),
    closeSession: vi.fn(async () => ({ ok: true })),
    pauseSession: vi.fn(async () => makeSession({ state: 'paused' })),
    resumeSession: vi.fn(async () => makeSession({ state: 'working' })),
    decideTls: vi.fn(async () => ({ approved: true, pin: null })),
    revokeTlsPin: vi.fn(async () => ({ ok: true })),
    acquireTakeover: vi.fn(async (nodeId, sessionId) => ({
      nodeId,
      sessionId,
      leaseId: 'lease-1',
      takeoverId: 'tk-1',
      controlEpoch: 2,
      leaseExpiresAt: '2026-01-01T00:05:00.000Z',
      viewport: { width: 1280, height: 720 },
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
    onTakeoverCursor: () => () => undefined,
    onAgentPointer: (cb) => {
      pointerCb = cb;
      return () => {
        pointerCb = null;
      };
    },
    onAgentPointerCleared: (cb) => {
      pointerClearedCb = cb;
      return () => {
        pointerClearedCb = null;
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
    emitPointer: (nodeId: string, pointer: AgentPointerPayload) =>
      pointerCb?.({ nodeId, pointer }),
    emitPointerCleared: (evt: AgentPointerClearedEvent) => pointerClearedCb?.(evt),
  };
}

describe('object-contain coordinate mapping math (AgentCursorOverlay)', () => {
  it('maps coordinates and bounding boxes pixel-accurately inside pillarboxed wide containers', () => {
    // Wide 1600x900 container rendering a 4:3 (1024x768) remote viewport:
    // scale = min(1600/1024, 900/768) = 900/768 = 1.171875 -> drawW = 1200, drawH = 900, offsetX = 200, offsetY = 0
    const rect = computeContainedRect(1600, 900, 1024, 768);
    expect(rect.offsetX).toBeCloseTo(200, 6);
    expect(rect.offsetY).toBeCloseTo(0, 6);
    expect(rect.width).toBeCloseTo(1200, 6);
    expect(rect.height).toBeCloseTo(900, 6);

    const mapped = mapAgentPointerToOverlay(
      makePointer({
        x: 512,
        y: 384,
        viewportWidth: 1024,
        viewportHeight: 768,
        box: { x: 256, y: 192, width: 512, height: 384 },
      }),
      1600,
      900,
      1024,
      768,
    );

    expect(mapped).not.toBeNull();
    expect(mapped!.cursorX).toBeCloseTo(800, 6);
    expect(mapped!.cursorY).toBeCloseTo(450, 6);
    expect(mapped!.box).toEqual({
      left: 500,
      top: 225,
      width: 600,
      height: 450,
    });
  });

  it('maps coordinates and bounding boxes pixel-accurately inside letterboxed tall containers and thumbnail tiles', () => {
    // Tall 600x1000 container rendering a 16:9 (1280x720) remote viewport:
    // scale = 600/1280 = 0.46875 -> drawW = 600, drawH = 337.5, offsetX = 0, offsetY = 331.25
    const mappedTall = mapAgentPointerToOverlay(
      makePointer({
        x: 1280,
        y: 0,
        viewportWidth: 1280,
        viewportHeight: 720,
        box: { x: 0, y: 360, width: 640, height: 360 },
      }),
      600,
      1000,
      1280,
      720,
    );
    expect(mappedTall).not.toBeNull();
    expect(mappedTall!.cursorX).toBeCloseTo(600, 6);
    expect(mappedTall!.cursorY).toBeCloseTo(331.25, 6);
    expect(mappedTall!.box!.left).toBeCloseTo(0, 6);
    expect(mappedTall!.box!.top).toBeCloseTo(500, 6);
    expect(mappedTall!.box!.width).toBeCloseTo(300, 6);
    expect(mappedTall!.box!.height).toBeCloseTo(168.75, 6);

    // 16:10 thumbnail tile (320x200) rendering a 16:9 frame (480x270):
    // scale = 320/480 = 2/3 -> drawW = 320, drawH = 180, offsetX = 0, offsetY = 10
    const mappedTile = mapAgentPointerToOverlay(
      makePointer({
        x: 320,
        y: 360,
        viewportWidth: 1280,
        viewportHeight: 720,
      }),
      320,
      200,
      480,
      270,
    );
    expect(mappedTile).not.toBeNull();
    expect(mappedTile!.contentRect).toEqual({
      offsetX: 0,
      offsetY: 10,
      width: 320,
      height: 180,
    });
    expect(mappedTile!.cursorX).toBeCloseTo(80, 6);
    expect(mappedTile!.cursorY).toBeCloseTo(100, 6);
  });

  it('clamps out-of-bounds coordinates/boxes cleanly and rejects non-finite points', () => {
    const clamped = mapAgentPointerToOverlay(
      makePointer({
        x: -20,
        y: 900,
        viewportWidth: 1280,
        viewportHeight: 720,
        box: { x: 1200, y: -50, width: 200, height: 100 },
      }),
      1280,
      720,
      1280,
      720,
    );
    expect(clamped).not.toBeNull();
    expect(clamped!.cursorX).toBe(0);
    expect(clamped!.cursorY).toBe(720);
    expect(clamped!.box).toEqual({ left: 1200, top: 0, width: 80, height: 50 });

    const offscreenBox = mapAgentPointerToOverlay(
      makePointer({
        x: 640,
        y: 360,
        viewportWidth: 1280,
        viewportHeight: 720,
        box: { x: 1400, y: 800, width: 100, height: 50 },
      }),
      1280,
      720,
      1280,
      720,
    );
    expect(offscreenBox).not.toBeNull();
    expect(offscreenBox!.box).toBeNull();

    const nanPoint = mapAgentPointerToOverlay(
      makePointer({ x: Number.NaN, y: 100 }),
      1280,
      720,
      1280,
      720,
    );
    expect(nanPoint).toBeNull();
  });
});

describe('AgentCursorOverlay UI integration in Global View and Full-Screen Watch Mode', () => {
  it('renders cursor + click ripple on Global View tiles (without pill/box) and full pill + box + ripple + toggle in Watch Mode', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [makeNode()],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-12-18T12:00:00.000Z',
    };

    const { bridge, emitPointer } = createPointerTestBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Emit click pointer in Global View -> tile renders cursor + ripple, NO action pill and NO bounding box.
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'click', x: 640, y: 360 }));
    });

    expect(screen.getByTestId('tile-agent-cursor-node-alpha:sess-1')).not.toBeNull();
    expect(screen.getByTestId('tile-agent-cursor-node-alpha:sess-1-ripple')).not.toBeNull();
    expect(screen.queryByTestId('tile-agent-cursor-node-alpha:sess-1-pill')).toBeNull();
    expect(screen.queryByTestId('tile-agent-cursor-node-alpha:sess-1-box')).toBeNull();

    // 2. Click tile to enter Full-Screen Watch Mode -> full Watch Mode overlay with action pill + box + ripple!
    fireEvent.click(screen.getByTestId('tile-viewport-node-alpha:sess-1'));
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();
    expect(screen.getByTestId('watch-agent-cursor-pill').textContent).toBe('Click');
    expect(screen.getByTestId('watch-agent-cursor-box')).not.toBeNull();
    const firstRippleId = screen
      .getByTestId('watch-agent-cursor-ripple')
      .getAttribute('data-ripple-id');

    // 3. Rapid consecutive click at identical coordinates triggers a fresh ripple key!
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'click', x: 640, y: 360 }));
    });
    const secondRippleId = screen
      .getByTestId('watch-agent-cursor-ripple')
      .getAttribute('data-ripple-id');
    expect(secondRippleId).not.toBe(firstRippleId);

    // 4. Test all action pills including 🔒 Fill Secret and dblclick double ring; move omits pill.
    const expectedLabels: Array<[AgentPointerAction, string | null]> = [
      ['dblclick', 'Double Click'],
      ['fill', 'Fill'],
      ['fill_secret', '🔒 Fill Secret'],
      ['type', 'Type'],
      ['select', 'Select'],
      ['scroll', 'Scroll'],
      ['hover', 'Hover'],
      ['move', null],
    ];
    for (const [action, label] of expectedLabels) {
      act(() => {
        emitPointer('node-alpha', makePointer({ action, box: { x: 100, y: 100, width: 80, height: 32 } }));
      });
      if (label === null) {
        expect(screen.queryByTestId('watch-agent-cursor-pill')).toBeNull();
      } else {
        expect(screen.getByTestId('watch-agent-cursor-pill').textContent).toBe(label);
      }
      if (action === 'dblclick') {
        const rings = screen
          .getByTestId('watch-agent-cursor-ripple')
          .querySelectorAll('.ft-agent-cursor-ripple-ring');
        expect(rings.length).toBe(2);
      }
      if (action === 'fill_secret') {
        expect(screen.getByTestId('watch-agent-cursor-pill').className).toContain('is-secret');
        expect(screen.getByTestId('watch-agent-cursor-ripple').className).toContain('is-secret');
      }
    }

    // 5. Highlight box fades out cleanly after 600ms while cursor stays visible until idle TTL.
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'click', box: { x: 200, y: 200, width: 100, height: 40 } }));
    });
    expect(screen.getByTestId('watch-agent-cursor-box')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(AGENT_POINTER_BOX_DURATION_MS + 10);
    });
    expect(screen.queryByTestId('watch-agent-cursor-box')).toBeNull();
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    // 5b. dblclick second ripple ring stays mounted past 550ms and unmounts cleanly at 660ms.
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'dblclick', box: undefined }));
    });
    expect(screen.getByTestId('watch-agent-cursor-ripple')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(AGENT_POINTER_RIPPLE_DURATION_MS + 10);
    });
    expect(screen.getByTestId('watch-agent-cursor-ripple')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(
        getAgentPointerRippleDurationMs('dblclick') - AGENT_POINTER_RIPPLE_DURATION_MS,
      );
    });
    expect(screen.queryByTestId('watch-agent-cursor-ripple')).toBeNull();

    // 6. Watch Mode toolbar "Cursor" toggle defaults ON, hides/restores overlay cleanly,
    //    and never replays/pins already-expired ripples or highlight boxes after toggle OFF -> >600ms -> ON!
    const toggleBtn = screen.getByTestId('toggle-agent-cursor-btn');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'click', box: { x: 220, y: 220, width: 90, height: 32 } }));
    });
    expect(screen.getByTestId('watch-agent-cursor-ripple')).not.toBeNull();
    expect(screen.getByTestId('watch-agent-cursor-box')).not.toBeNull();

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(AGENT_POINTER_BOX_DURATION_MS + 100);
    });

    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();
    expect(screen.queryByTestId('watch-agent-cursor-ripple')).toBeNull();
    expect(screen.queryByTestId('watch-agent-cursor-box')).toBeNull();

    // 7. Idle TTL: smoothly fades at 3000ms and evicts cleanly at 3600ms!
    act(() => {
      emitPointer('node-alpha', makePointer({ action: 'hover' }));
    });
    expect(screen.getByTestId('watch-agent-cursor').getAttribute('data-fading')).toBe('false');

    act(() => {
      vi.advanceTimersByTime(AGENT_POINTER_FADE_MS + 10);
    });
    expect(screen.getByTestId('watch-agent-cursor').getAttribute('data-fading')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(AGENT_POINTER_EXPIRE_MS - AGENT_POINTER_FADE_MS + 20);
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    frameBus.dispose();
  });

  it('suppresses and clears cursor on tab mismatch, privacy.mask/keeper_fill, human_control, paused, and node disconnect; stays compatible with legacy v0.2.2/v0.3.0 nodes', async () => {
    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode(),
        makeNode({
          nodeId: 'node-legacy',
          name: 'Legacy Node v0.2.2',
          nodeInfo: {
            ...makeNode().nodeInfo!,
            nodeId: 'node-legacy',
            nodeName: 'Legacy Node v0.2.2',
            fishVersion: '0.2.2',
            protocolMinor: 0,
            capabilities: ['binary_frames_v1'],
          },
          sessions: [
            makeSession({
              sessionId: 'sess-legacy',
              activeTabId: undefined,
              tabs: undefined,
            }),
          ],
        }),
      ],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-12-18T12:00:00.000Z',
    };

    const { bridge, emitState, emitPointer, emitPointerCleared } =
      createPointerTestBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Legacy v0.2.2 node without pointer.v1 renders cleanly with zero cursor overlay and zero errors.
    expect(screen.getByTestId('session-tile-node-legacy:sess-legacy')).not.toBeNull();
    expect(screen.queryByTestId('tile-agent-cursor-node-legacy:sess-legacy')).toBeNull();

    // Enter Watch Mode on node-alpha:sess-1.
    fireEvent.click(screen.getByTestId('tile-viewport-node-alpha:sess-1'));

    // 1. Tab mismatch (pointer for tab_02 while activeTabId is tab_01) is strictly suppressed.
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'click' }));
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // Matching activeTabId renders cleanly.
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_01', action: 'click' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    // Active tab switch immediately clears stored pointer.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02' })],
          }),
        ],
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // 2. Privacy Shield (privacy.mask / keeper_fill) immediately clears & suppresses cursor.
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'fill' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'keeper_fill' })],
            privacyMaskedSessions: { 'sess-1': { active: true, reason: 'keeper_fill' } },
          }),
        ],
      });
    });
    expect(screen.getByTestId('focused-privacy-shield')).not.toBeNull();
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // Attempting to emit fill_secret while Privacy Shield is active is ignored.
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'fill_secret' }));
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // 3. Unmask -> restore working -> cursor renders -> Take Over (human_control) suppresses cursor!
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'working' })],
            privacyMaskedSessions: {},
          }),
        ],
      });
    });
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'click' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'human_control' })],
          }),
        ],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          leaseId: 'lease-1',
          takeoverId: 'tk-1',
          controlEpoch: 2,
          leaseExpiresAt: '2026-12-18T12:10:00.000Z',
          viewport: { width: 1280, height: 720 },
        },
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();
    // Watch-only Cursor toggle button is hidden during interactive Take Over mode.
    expect(screen.queryByTestId('toggle-agent-cursor-btn')).toBeNull();

    // 4. Hand Back to Watch Mode -> paused & explicit clear event clear cursor cleanly.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'working' })],
          }),
        ],
        activeTakeover: null,
      });
    });
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'scroll' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitPointerCleared({
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        reason: 'takeover_acquiring',
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'type' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'paused' })],
          }),
        ],
        activeTakeover: null,
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // 5. Node disconnect clears all stored pointers for that node.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            status: 'online',
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'working' })],
          }),
        ],
        activeTakeover: null,
      });
    });
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'click' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            status: 'offline',
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'working' })],
          }),
        ],
        activeTakeover: null,
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    // 6. Hydrated empty snapshot (all nodes removed) also prunes stored pointers cleanly.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            status: 'online',
            sessions: [makeSession({ activeTabId: 'tab_02', state: 'working' })],
          }),
        ],
        activeTakeover: null,
      });
    });
    act(() => {
      emitPointer('node-alpha', makePointer({ tabId: 'tab_02', action: 'click' }));
    });
    expect(screen.getByTestId('watch-agent-cursor')).not.toBeNull();

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [],
        activeTakeover: null,
      });
    });
    expect(screen.queryByTestId('watch-agent-cursor')).toBeNull();

    frameBus.dispose();
  });
});
