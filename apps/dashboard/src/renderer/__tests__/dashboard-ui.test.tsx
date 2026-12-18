// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LanTlsPin,
  PendingTlsApproval,
  SessionSummary,
  TabSummary,
  TakeoverSelectOpenedPayload,
} from '@fish/protocol';
import type { GlobalViewSnapshot, NodeStateSnapshot } from '@fishtank/node-client';
import type { FishtankDashboardBridgeApi } from '../../preload/types.js';
import { App } from '../App.js';
import {
  computeLetterboxMetrics,
  mapClientPointToRemoteViewport,
  normalizeWheelDelta,
} from '../components/TakeoverCanvas.js';
import { FrameBus } from '../frame-bus.js';

afterEach(() => {
  cleanup();
});

function makeTab(overrides: Partial<TabSummary> & { tabId: string }): TabSummary {
  const url = overrides.url ?? 'https://docs.example.com/';
  let origin: string | null = null;
  if (url !== 'about:blank') {
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
  }
  return {
    index: 0,
    title: 'Docs Portal',
    url,
    origin,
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
  return {
    sessionId: 'sess-1',
    title: 'Docs Portal',
    url: 'https://docs.example.com/',
    origin: 'https://docs.example.com',
    state: 'idle',
    needsHumanReason: null,
    needsHumanMessage: null,
    secretTainted: false,
    controlEpoch: 1,
    ariaEpoch: 1,
    parentSessionId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    adblockBlockedCount: 12,
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeStateSnapshot> = {}): NodeStateSnapshot {
  return {
    nodeId: 'node-alpha',
    name: 'Node Alpha',
    url: 'https://10.10.0.20:17421',
    layer: 'layer1_static',
    status: 'online',
    lastError: null,
    nodeInfo: {
      nodeId: 'node-alpha',
      nodeName: 'Node Alpha',
      fishVersion: '0.2.0',
      protocolMajor: 1,
      protocolMinor: 0,
      capabilities: ['binary_frames_v1'],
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
        totalBlocked: 42,
        malwareBlocked: 2,
        adsBlocked: 40,
        malwareRuleCount: 1000,
        adsRuleCount: 50000,
        lastRefreshedAt: null,
        bypassDomains: ['trusted.example.com'],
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

function createMockBridge(initialSnapshot: GlobalViewSnapshot) {
  let stateCb: ((snap: GlobalViewSnapshot) => void) | null = null;
  let selectCb: ((evt: { nodeId: string; select: TakeoverSelectOpenedPayload }) => void) | null =
    null;
  let fileChooserCb:
    | ((evt: {
        nodeId: string;
        fileChooser: { sessionId: string; mode: 'selectSingle' | 'selectMultiple' };
      }) => void)
    | null = null;

  const bridge: FishtankDashboardBridgeApi = {
    getSnapshot: vi.fn(async () => initialSnapshot),
    refreshNodes: vi.fn(async () => ({ snapshot: initialSnapshot, warnings: [] })),
    getPreferences: vi.fn(async () => ({ density: '3x2' as const, pinnedTileKeys: [] })),
    setPreferences: vi.fn(async (patch) => ({
      density: patch.density ?? '3x2',
      pinnedTileKeys: patch.pinnedTileKeys ?? [],
    })),
    getConfigSummary: vi.fn(async () => ({
      allowedNodeCidrs: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
      discoveryEnabled: false,
      staticNodeIds: ['node-alpha'],
      safeStorageAvailable: true,
    })),
    addNode: vi.fn(async () => initialSnapshot),
    removeNode: vi.fn(async () => initialSnapshot),
    approveDiscoveredNode: vi.fn(async () => initialSnapshot),
    reconnectNode: vi.fn(async () => ({ ok: true })),
    keeperAutoPair: vi.fn(async () => ({
      state: 'paired_ram' as const,
      consumerId: 'fish',
      pipePath: '/run/user/1000/keeper/consumer.sock',
      keychainStorage: 'ram_only' as const,
      keeperVersion: '0.3.1',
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
    onStateChange: (cb) => {
      stateCb = cb;
      return () => {
        stateCb = null;
      };
    },
    onTakeoverCursor: () => () => undefined,
    onSelectOpened: (cb) => {
      selectCb = cb;
      return () => {
        selectCb = null;
      };
    },
    onFileChooserOpened: (cb) => {
      fileChooserCb = cb;
      return () => {
        fileChooserCb = null;
      };
    },
    onTakeoverRevoked: () => () => undefined,
    onFocusSession: () => () => undefined,
  };

  return {
    bridge,
    emitState: (snap: GlobalViewSnapshot) => stateCb?.(snap),
    emitSelectOpened: (nodeId: string, select: TakeoverSelectOpenedPayload) =>
      selectCb?.({ nodeId, select }),
    emitFileChooser: (nodeId: string, sessionId: string) =>
      fileChooserCb?.({ nodeId, fileChooser: { sessionId, mode: 'selectSingle' } }),
  };
}

describe('TakeoverCanvas geometry & wheel normalization helpers', () => {
  it('computes exact letterboxed coordinate clamping and deltaMode scaling', () => {
    const metrics = computeLetterboxMetrics(1000, 1000, 1280, 640);
    expect(metrics.drawWidth).toBe(1000);
    expect(metrics.drawHeight).toBe(500);
    expect(metrics.offsetX).toBe(0);
    expect(metrics.offsetY).toBe(250);

    const mappedCenter = mapClientPointToRemoteViewport(
      500,
      500,
      { left: 0, top: 0, width: 1000, height: 1000 },
      { width: 1280, height: 640 },
    );
    expect(mappedCenter).toEqual({ x: 640, y: 320 });

    const clampedOut = mapClientPointToRemoteViewport(
      -50,
      9999,
      { left: 0, top: 0, width: 1000, height: 1000 },
      { width: 1280, height: 640 },
    );
    expect(clampedOut).toEqual({ x: 0, y: 640 });

    expect(normalizeWheelDelta(0, 3, 1, 800)).toEqual({ deltaX: 0, deltaY: 120 });
    expect(normalizeWheelDelta(0, 1, 2, 1000)).toEqual({ deltaX: 0, deltaY: 850 });
  });
});

describe('Dashboard UI Components (SessionGrid, SessionTile, NodeBar, TakeoverCanvas, TakeoverBar, TlsPinDialog, NodeManagerModal)', () => {
  it('supports 3x2/3x3 toggle, adblock counters, pin-to-top watch promotion, and remote Keeper auto-pair', async () => {
    const snapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          sessions: [
            makeSession({ sessionId: 'sess-1', title: 'Alpha Page', adblockBlockedCount: 15 }),
            makeSession({ sessionId: 'sess-2', title: 'Beta Page', state: 'paused' }),
          ],
        }),
      ],
      activity: [
        {
          id: 'evt-1',
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          timestamp: '2026-01-01T00:01:00.000Z',
          kind: 'adblock_blocked',
          summary: 'Blocked tracker script',
        },
      ],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge } = createMockBridge(snapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Verify NodeBar adblock badge and tile adblock counter.
    expect((await screen.findByTestId('node-adblock-node-alpha')).textContent).toContain(
      'Shield 42',
    );
    expect(screen.getByTestId('tile-adblock-node-alpha:sess-1').textContent).toContain(
      'Blocked: 15',
    );

    // Toggle 3x2 -> 3x3 density.
    fireEvent.click(screen.getByTestId('density-btn-3x3'));
    expect(screen.getByTestId('session-grid').getAttribute('data-density')).toBe('3x3');
    expect(bridge.setPreferences).toHaveBeenCalledWith({ density: '3x3' });

    // Trigger remote Keeper auto-pair from NodeBar.
    fireEvent.click(screen.getByTestId('node-autopair-node-alpha'));
    expect(bridge.keeperAutoPair).toHaveBeenCalledWith('node-alpha');

    // Pin sess-2 to top -> promotes to watchedTileKeys in setViewState and sorts first.
    fireEvent.click(screen.getByTestId('tile-pin-node-alpha:sess-2'));
    await waitFor(() => {
      expect(bridge.setViewState).toHaveBeenLastCalledWith(
        expect.objectContaining({
          watchedTileKeys: expect.arrayContaining(['node-alpha:sess-2']),
        }),
      );
    });

    const tiles = screen.getAllByRole('article');
    expect(tiles[0]?.getAttribute('data-tile-key')).toBe('node-alpha:sess-2');

    // Open Activity Drawer and verify multi-host event rendering.
    fireEvent.click(screen.getByTestId('toggle-activity-btn'));
    const drawerText = screen.getByTestId('activity-drawer').textContent ?? '';
    expect(drawerText).toContain('adblock_blocked');
    expect(drawerText).toContain('Blocked tracker script');

    frameBus.dispose();
  });

  it('handles TakeoverCanvas <select> popover, local paste -> insertText, editable URL bar, and background Needs Human switcher', async () => {
    const snapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          nodeId: 'node-alpha',
          name: 'Node Alpha',
          sessions: [
            makeSession({
              sessionId: 'sess-1',
              title: 'Primary Session',
              url: 'https://app.example.com/home',
              state: 'human_control',
              adblockBlockedCount: 7,
            }),
          ],
        }),
        makeNode({
          nodeId: 'node-beta',
          name: 'Node Beta',
          sessions: [
            makeSession({
              sessionId: 'sess-9',
              title: 'Login Gate',
              state: 'needs_human',
              needsHumanReason: 'mfa',
              needsHumanMessage: 'Enter hardware token',
            }),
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
        leaseExpiresAt: '2026-01-01T00:10:00.000Z',
        viewport: { width: 1280, height: 720 },
      },
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge, emitSelectOpened, emitFileChooser } = createMockBridge(snapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Verify TakeoverBar renders editable URL input and adblock count.
    const urlInput = (await screen.findByTestId('takeover-url-input')) as HTMLInputElement;
    expect(urlInput.value).toBe('https://app.example.com/home');
    expect(screen.getByTestId('takeover-adblock-count').textContent).toContain('Blocked: 7');

    // Submit edited URL -> sends input.navigate goto.
    fireEvent.focus(urlInput);
    fireEvent.change(urlInput, { target: { value: 'https://next.example.com/dashboard' } });
    fireEvent.submit(urlInput.closest('form')!);
    expect(bridge.sendInputNavigate).toHaveBeenCalledWith('node-alpha', 'sess-1', {
      action: 'goto',
      url: 'https://next.example.com/dashboard',
    });

    // Local paste interception -> sends input.insertText.
    const canvasShell = screen.getByTestId('takeover-canvas-shell');
    fireEvent.paste(canvasShell, {
      clipboardData: { getData: () => 'pasted-token-value' },
    });
    expect(bridge.sendInputInsertText).toHaveBeenCalledWith(
      'node-alpha',
      'sess-1',
      'pasted-token-value',
    );

    // Emit remote <select> opened -> popover appears and selection sends selectChoose.
    emitSelectOpened('node-alpha', {
      sessionId: 'sess-1',
      rect: { x: 100, y: 120, width: 200, height: 32 },
      options: [
        { value: 'opt-a', label: 'Option A', disabled: false, selected: true },
        { value: 'opt-b', label: 'Option B', disabled: false, selected: false },
      ],
      selectedValues: ['opt-a'],
      multiple: false,
    });

    const selectControl = await screen.findByTestId('takeover-select-control');
    fireEvent.change(selectControl, { target: { value: 'opt-b' } });
    expect(bridge.selectChoose).toHaveBeenCalledWith('node-alpha', 'sess-1', ['opt-b']);

    // Emit file chooser banner.
    emitFileChooser('node-alpha', 'sess-1');
    expect((await screen.findByTestId('takeover-file-chooser-banner')).textContent).toContain(
      'browser_upload_file',
    );

    // Background Needs Human alert -> one-click switch to node-beta:sess-9!
    fireEvent.click(screen.getByTestId('bg-needs-human-btn'));
    expect(bridge.acquireTakeover).toHaveBeenCalledWith('node-beta', 'sess-9');

    // Pause & Release with human note.
    const noteInput = screen.getByTestId('takeover-human-note');
    fireEvent.change(noteInput, { target: { value: 'Completed MFA' } });
    fireEvent.click(screen.getByTestId('takeover-pause-release-btn'));
    expect(bridge.releaseTakeover).toHaveBeenCalledWith({
      humanNote: 'Completed MFA',
      pause: true,
    });

    frameBus.dispose();
  });

  it('renders multi-host TlsPinDialog and NodeManagerModal (TOFU approval, adblock policy, static add)', async () => {
    const pendingApproval: PendingTlsApproval = {
      approvalId: 'appr-1',
      sessionId: 'sess-1',
      origin: 'https://10.10.0.1:8443',
      url: 'https://10.10.0.1:8443/login',
      resolvedPrivateIp: '10.10.0.1',
      leafSha256: 'a'.repeat(64),
      subject: 'CN=router.example.local',
      issuer: 'CN=router.example.local',
      validFrom: '2026-01-01T00:00:00Z',
      validTo: '2027-01-01T00:00:00Z',
      errorCode: -202,
      errorDescription: 'ERR_CERT_AUTHORITY_INVALID',
      isSelfSigned: true,
      sanList: ['DNS:router.example.local', 'IP:10.10.0.1'],
      requestedAt: '2026-01-01T00:00:00Z',
    };

    const existingPin: LanTlsPin = {
      origin: 'https://10.10.0.2',
      leafSha256: 'b'.repeat(64),
      scope: 'session',
      resolvedPrivateIp: '10.10.0.2',
      createdAt: '2026-01-01T00:00:00Z',
      expiresAt: null,
    };

    const pendingDiscoveredNode: NodeStateSnapshot = {
      nodeId: 'ephemeral-vm-01',
      name: 'Ephemeral Worker 01',
      url: 'https://10.10.0.55:17421',
      layer: 'layer3_discovered',
      status: 'pending_approval',
      lastError: null,
      nodeInfo: null,
      sessions: [],
      pendingTls: [],
      tlsPins: [],
      lastMetrics: null,
      privacyMaskedSessions: {},
      pendingApproval: {
        certSha256: 'c'.repeat(64),
        announcedHost: '10.10.0.55',
        discoveredAt: '2026-01-01T00:00:00Z',
      },
    };

    const snapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          pendingTls: [pendingApproval],
          tlsPins: [existingPin],
        }),
        pendingDiscoveredNode,
      ],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge } = createMockBridge(snapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Open TLS Pin Dialog and approve with session scope.
    fireEvent.click(await screen.findByTestId('open-tls-btn'));
    const tlsDialogText = screen.getByTestId('tls-pin-dialog').textContent ?? '';
    expect(tlsDialogText).toContain('Node Alpha');
    expect(tlsDialogText).toContain('https://10.10.0.1:8443');
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Pin' }));
    expect(bridge.decideTls).toHaveBeenCalledWith('node-alpha', {
      approvalId: 'appr-1',
      approved: true,
      scope: 'session',
    });

    // Close TLS modal and open NodeManagerModal.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByTestId('open-node-manager-btn'));
    expect(screen.getByTestId('node-manager-modal').textContent).toContain('Ephemeral Worker 01');

    // Approve pending Layer 3 TOFU node.
    const tokenInput = screen.getByLabelText('Owner Token (fown_...)');
    fireEvent.change(tokenInput, { target: { value: `fown_${'d'.repeat(64)}` } });
    fireEvent.click(screen.getByTestId('approve-node-btn-ephemeral-vm-01'));
    expect(bridge.approveDiscoveredNode).toHaveBeenCalledWith({
      nodeId: 'ephemeral-vm-01',
      name: 'Ephemeral Worker 01',
      leafSha256: 'c'.repeat(64),
      auth: { mode: 'bearer', token: `fown_${'d'.repeat(64)}` },
    });

    // Toggle per-node adblock policy.
    fireEvent.click(screen.getByTestId('adblock-toggle-node-alpha'));
    expect(bridge.updateAdblockPolicy).toHaveBeenCalledWith('node-alpha', { enabled: false });

    frameBus.dispose();
  });

  it('clears FrameBus cached frames on agent-initiated session disappearance and privacy.mask, and surfaces pending dialog/auth401 outside takeover', async () => {
    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          sessions: [
            makeSession({ sessionId: 'sess-1', title: 'Active Tab' }),
            makeSession({ sessionId: 'sess-2', title: 'Login Tab' }),
          ],
        }),
      ],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge, emitState } = createMockBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });
    const clearSpy = vi.spyOn(frameBus, 'clearSession');

    render(<App bridge={bridge} frameBus={frameBus} />);
    await screen.findByTestId('tile-status-node-alpha:sess-1');

    // 1. privacy.mask active on sess-2 triggers frameBus.clearSession immediately.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [
              makeSession({ sessionId: 'sess-1', title: 'Active Tab' }),
              makeSession({ sessionId: 'sess-2', title: 'Login Tab', state: 'keeper_fill' }),
            ],
            privacyMaskedSessions: {
              'sess-2': { active: true, reason: 'keeper_fill' },
            },
          }),
        ],
        updatedAt: '2026-01-01T00:01:05.000Z',
      });
    });

    await waitFor(() => {
      expect(clearSpy).toHaveBeenCalledWith('node-alpha:sess-2');
    });

    // 2. Agent-initiated session close removes sess-1 from snapshot -> clears cached frame even while in takeover of sess-2.
    clearSpy.mockClear();
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [makeSession({ sessionId: 'sess-2', title: 'Login Tab', state: 'human_control' })],
            privacyMaskedSessions: {},
          }),
        ],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-2',
          leaseId: 'lease-2',
          takeoverId: 'tk-2',
          controlEpoch: 3,
          leaseExpiresAt: '2026-01-01T00:10:00.000Z',
          viewport: { width: 1280, height: 720 },
        },
        updatedAt: '2026-01-01T00:01:10.000Z',
      });
    });

    await waitFor(() => {
      expect(clearSpy).toHaveBeenCalledWith('node-alpha:sess-1');
    });

    // 3. Outside takeover, pendingDialog and pendingAuth fall back to the first pending session.
    act(() => {
      emitState({
        nodes: [
          makeNode({
            sessions: [
              makeSession({
                sessionId: 'sess-2',
                title: 'Dialog Tab',
                pendingDialog: {
                  type: 'confirm',
                  message: 'Proceed with update?',
                  defaultPrompt: '',
                },
                pendingAuth: {
                  host: '10.10.0.1',
                  port: 443,
                  scheme: 'basic',
                  realm: 'Admin',
                  url: 'https://10.10.0.1/admin',
                },
              }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: null,
        updatedAt: '2026-01-01T00:01:15.000Z',
      });
    });

    const jsDialog = await screen.findByTestId('remote-js-dialog');
    expect(jsDialog.textContent).toContain('Proceed with update?');
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(bridge.handleDialog).toHaveBeenCalledWith('node-alpha', 'sess-2', true, undefined);

    const authDialog = await screen.findByTestId('remote-auth401-dialog');
    expect(authDialog.textContent).toContain('10.10.0.1:443');

    frameBus.dispose();
  });

  it('shows tile tab count badge only for >1 tabs and searches background tab titles/URLs in SessionGrid', async () => {
    const multiTabSession = makeSession({
      sessionId: 'sess-multi',
      title: 'Dashboard Home',
      url: 'https://portal.example.com/home',
      activeTabId: 'tab_1',
      tabs: [
        makeTab({
          tabId: 'tab_1',
          index: 0,
          title: 'Dashboard Home',
          url: 'https://portal.example.com/home',
          active: true,
        }),
        makeTab({
          tabId: 'tab_2',
          index: 1,
          title: 'Billing Invoices',
          url: 'https://billing.example.com/invoices',
          active: false,
        }),
        makeTab({
          tabId: 'tab_3',
          index: 2,
          title: 'Release Notes',
          url: 'https://releases.example.com/v030',
          active: false,
        }),
      ],
    });
    const singleTabSession = makeSession({
      sessionId: 'sess-single',
      title: 'Solo Tab',
      url: 'https://solo.example.com/',
      activeTabId: 'tab_solo',
      tabs: [
        makeTab({
          tabId: 'tab_solo',
          index: 0,
          title: 'Solo Tab',
          url: 'https://solo.example.com/',
          active: true,
        }),
      ],
    });

    const snapshot: GlobalViewSnapshot = {
      nodes: [makeNode({ sessions: [multiTabSession, singleTabSession] })],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge } = createMockBridge(snapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Only the 3-tab session displays the tab count badge; the 1-tab session hides it.
    const badges = await screen.findAllByTestId('tile-tab-count');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.textContent).toBe('3 tabs');
    expect(badges[0]!.getAttribute('title')).toContain('Billing Invoices');
    expect(badges[0]!.getAttribute('title')).toContain('https://releases.example.com/v030');

    // Searching a background tab's title filters to the multi-tab session.
    const searchInput = screen.getByLabelText('Search sessions');
    fireEvent.change(searchInput, { target: { value: 'Billing Invoices' } });
    expect(screen.queryByTestId('session-tile-node-alpha:sess-multi')).not.toBeNull();
    expect(screen.queryByTestId('session-tile-node-alpha:sess-single')).toBeNull();

    // Searching a background tab's URL also matches.
    fireEvent.change(searchInput, { target: { value: 'releases.example.com' } });
    expect(screen.queryByTestId('session-tile-node-alpha:sess-multi')).not.toBeNull();

    frameBus.dispose();
  });

  it('supports TakeoverTabStrip, URL bar sync & LAN focus race preservation, shortcuts, overlay reset, and v0.2.2 degradation', async () => {
    const tab1 = makeTab({
      tabId: 'tab_1',
      index: 0,
      title: 'App Home',
      url: 'https://app.example.com/home',
      active: true,
      loading: false,
      canGoBack: false,
      canGoForward: true,
    });
    const tab2 = makeTab({
      tabId: 'tab_2',
      index: 1,
      title: '',
      url: 'https://metrics.example.com/cpu',
      active: false,
      loading: true,
      canGoBack: true,
      canGoForward: false,
    });

    const v030Node = makeNode({
      nodeId: 'node-v030',
      name: 'Node v0.3.0',
      nodeInfo: {
        ...makeNode().nodeInfo!,
        nodeId: 'node-v030',
        fishVersion: '0.3.0',
        protocolMinor: 1,
        capabilities: ['binary_frames_v1', 'select_popover_v1', 'tabs.v1'],
      },
      sessions: [
        makeSession({
          sessionId: 'sess-1',
          title: tab1.title,
          url: tab1.url,
          state: 'human_control',
          activeTabId: 'tab_1',
          tabs: [tab1, tab2],
        }),
      ],
    });

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [v030Node],
      activity: [],
      activeTakeover: {
        nodeId: 'node-v030',
        sessionId: 'sess-1',
        leaseId: 'lease-1',
        takeoverId: 'tk-1',
        controlEpoch: 2,
        leaseExpiresAt: '2026-01-01T00:10:00.000Z',
        viewport: { width: 1280, height: 720 },
      },
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge, emitState, emitSelectOpened, emitFileChooser } =
      createMockBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // 1. Tab strip renders with active highlight, hostname fallback, and loading indicator.
    const strip = await screen.findByTestId('takeover-tab-strip');
    expect(strip).not.toBeNull();
    const tab1El = screen.getByTestId('takeover-tab-tab_1');
    const tab2El = screen.getByTestId('takeover-tab-tab_2');
    expect(tab1El.getAttribute('aria-selected')).toBe('true');
    expect(tab1El.className).toContain('is-active');
    expect(tab2El.getAttribute('aria-selected')).toBe('false');
    expect(tab2El.textContent).toContain('metrics.example.com');
    expect(screen.getByTestId('takeover-tab-loading-tab_2')).not.toBeNull();

    // Strict Back/Forward disabled states from active tab
    expect((screen.getByLabelText('Back') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('Forward') as HTMLButtonElement).disabled).toBe(false);

    // 2. Click background tab -> bridge.tabSwitch
    fireEvent.click(tab2El);
    expect(bridge.tabSwitch).toHaveBeenCalledWith('node-v030', 'sess-1', 'tab_2');

    // 3. Click close button '×' -> calls bridge.tabClose WITHOUT bubbling to tabSwitch!
    vi.mocked(bridge.tabSwitch).mockClear();
    fireEvent.click(screen.getByTestId('takeover-tab-close-tab_2'));
    expect(bridge.tabClose).toHaveBeenCalledWith('node-v030', 'sess-1', 'tab_2');
    expect(bridge.tabSwitch).not.toHaveBeenCalled();

    // 4. Open overlays (<select> & file chooser), then switch activeTabId -> overlays clear immediately!
    act(() => {
      emitSelectOpened('node-v030', {
        sessionId: 'sess-1',
        rect: { x: 10, y: 10, width: 120, height: 28 },
        options: [{ value: 'a', label: 'A', disabled: false, selected: true }],
        selectedValues: ['a'],
        multiple: false,
      });
      emitFileChooser('node-v030', 'sess-1');
    });
    expect(await screen.findByTestId('takeover-select-popover')).not.toBeNull();
    expect(screen.getByTestId('takeover-file-chooser-banner')).not.toBeNull();

    // 5. '+' new tab button clears & focuses URL bar immediately and preserves user typing across LAN session.updated!
    const urlInput = screen.getByTestId('takeover-url-input') as HTMLInputElement;
    fireEvent.click(screen.getByTestId('takeover-tab-new'));
    expect(bridge.tabNew).toHaveBeenCalledWith('node-v030', 'sess-1', { activate: true });
    expect(document.activeElement).toBe(urlInput);
    expect(urlInput.value).toBe('');

    // User begins typing BEFORE Fish node emits session.updated with new about:blank tab
    fireEvent.change(urlInput, { target: { value: 'https://typed-during-lan.example.com' } });
    expect(urlInput.value).toBe('https://typed-during-lan.example.com');

    const tab3Blank = makeTab({
      tabId: 'tab_3',
      index: 2,
      title: '',
      url: 'about:blank',
      origin: null,
      active: true,
    });
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          {
            ...v030Node,
            sessions: [
              makeSession({
                sessionId: 'sess-1',
                title: '',
                url: 'about:blank',
                origin: null,
                state: 'human_control',
                activeTabId: 'tab_3',
                tabs: [
                  { ...tab1, active: false },
                  { ...tab2, active: false },
                  tab3Blank,
                ],
              }),
            ],
          },
        ],
      });
    });

    // Overlays cleared on activeTabId change; in-progress typing preserved without blur!
    await waitFor(() => {
      expect(screen.queryByTestId('takeover-select-popover')).toBeNull();
      expect(screen.queryByTestId('takeover-file-chooser-banner')).toBeNull();
    });
    expect(urlInput.value).toBe('https://typed-during-lan.example.com');
    expect(document.activeElement).toBe(urlInput);
    expect(screen.getByTestId('takeover-tab-tab_3').textContent).toContain('New Tab');

    // Switching back to tab_2 syncs URL bar to tab_2's URL and blurs stale edit.
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          {
            ...v030Node,
            sessions: [
              makeSession({
                sessionId: 'sess-1',
                title: tab2.title,
                url: tab2.url,
                state: 'human_control',
                activeTabId: 'tab_2',
                tabs: [
                  { ...tab1, active: false },
                  { ...tab2, active: true },
                  { ...tab3Blank, active: false },
                ],
              }),
            ],
          },
        ],
      });
    });
    await waitFor(() => {
      expect(urlInput.value).toBe('https://metrics.example.com/cpu');
    });
    expect(document.activeElement).not.toBe(urlInput);

    // 6. Keyboard shortcuts: Ctrl+T, Ctrl+W, Ctrl+Tab, Ctrl+Shift+Tab work and do NOT forward to remote key input!
    vi.mocked(bridge.tabNew).mockClear();
    vi.mocked(bridge.tabClose).mockClear();
    vi.mocked(bridge.tabSwitch).mockClear();
    vi.mocked(bridge.sendInputKey).mockClear();

    const canvasShell = screen.getByTestId('takeover-canvas-shell');
    fireEvent.keyDown(canvasShell, { key: 't', code: 'KeyT', ctrlKey: true });
    fireEvent.keyUp(canvasShell, { key: 't', code: 'KeyT', ctrlKey: true });
    expect(bridge.tabNew).toHaveBeenCalledWith('node-v030', 'sess-1', { activate: true });

    fireEvent.keyDown(canvasShell, { key: 'w', code: 'KeyW', ctrlKey: true });
    fireEvent.keyUp(canvasShell, { key: 'w', code: 'KeyW', ctrlKey: true });
    expect(bridge.tabClose).toHaveBeenCalledWith('node-v030', 'sess-1', 'tab_2');

    // From tab_2 (index 1 of 3): Ctrl+Tab -> tab_3, Ctrl+Shift+Tab -> tab_1
    fireEvent.keyDown(canvasShell, { key: 'Tab', code: 'Tab', ctrlKey: true });
    fireEvent.keyUp(canvasShell, { key: 'Tab', code: 'Tab', ctrlKey: true });
    expect(bridge.tabSwitch).toHaveBeenCalledWith('node-v030', 'sess-1', 'tab_3');

    fireEvent.keyDown(canvasShell, { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true });
    fireEvent.keyUp(canvasShell, { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true });
    expect(bridge.tabSwitch).toHaveBeenCalledWith('node-v030', 'sess-1', 'tab_1');

    // None of the tab shortcut keyDown/keyUp events were forwarded to the remote page!
    expect(bridge.sendInputKey).not.toHaveBeenCalled();

    // 7. Graceful degradation on Fish v0.2.2 node (no 'tabs.v1' capability, no tabs array)
    act(() => {
      emitState({
        nodes: [
          makeNode({
            nodeId: 'node-v022',
            name: 'Legacy Node',
            sessions: [
              makeSession({
                sessionId: 'sess-legacy',
                title: 'Legacy Page',
                url: 'https://legacy.example.com/',
                state: 'human_control',
              }),
            ],
          }),
        ],
        activity: [],
        activeTakeover: {
          nodeId: 'node-v022',
          sessionId: 'sess-legacy',
          leaseId: 'lease-old',
          takeoverId: 'tk-old',
          controlEpoch: 1,
          leaseExpiresAt: '2026-01-01T00:10:00.000Z',
          viewport: { width: 1280, height: 720 },
        },
        updatedAt: '2026-01-01T00:02:00.000Z',
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('takeover-tab-strip')).toBeNull();
    });
    // Back/Forward remain enabled when activeTab is undefined on legacy nodes!
    expect((screen.getByLabelText('Back') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText('Forward') as HTMLButtonElement).disabled).toBe(false);

    frameBus.dispose();
  });
});
