// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingTlsApproval, SessionSummary } from '@fish/protocol';
import type { GlobalViewSnapshot, NodeStateSnapshot } from '@fishtank/node-client';
import type { FishtankDashboardBridgeApi } from '../../preload/types.js';
import { App } from '../App.js';
import { FrameBus } from '../frame-bus.js';
import {
  comparePaneTiles,
  evaluatePaneAttention,
  formatActivityKindLabel,
  type SortablePaneTile,
} from '../pane-sorting.js';

afterEach(() => {
  cleanup();
});

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 'sess-1',
    title: 'GitHub PR #412',
    url: 'https://github.com/example/fishtank/pull/412',
    origin: 'https://github.com',
    state: 'working',
    needsHumanReason: null,
    needsHumanMessage: null,
    secretTainted: false,
    controlEpoch: 1,
    ariaEpoch: 1,
    parentSessionId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    adblockBlockedCount: 8,
    ...overrides,
  };
}

function makeTlsApproval(overrides: Partial<PendingTlsApproval> = {}): PendingTlsApproval {
  return {
    approvalId: 'appr-1',
    sessionId: 'sess-tls',
    origin: 'https://192.0.2.10:8006',
    url: 'https://192.0.2.10:8006/',
    resolvedPrivateIp: '192.0.2.10',
    leafSha256: 'a'.repeat(64),
    subject: 'CN=pve.example.local',
    issuer: 'CN=pve.example.local',
    validFrom: '2026-01-01T00:00:00Z',
    validTo: '2027-01-01T00:00:00Z',
    errorCode: -202,
    errorDescription: 'ERR_CERT_AUTHORITY_INVALID',
    isSelfSigned: true,
    sanList: ['IP:192.0.2.10'],
    requestedAt: '2026-01-01T00:00:00Z',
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
      fishVersion: '0.3.2',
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
        keeperVersion: '0.4.0',
        lastCheckedAt: null,
        errorMessage: null,
      },
      trustedLanCidrs: [],
      adblock: {
        enabled: true,
        status: 'ready',
        totalBlocked: 14,
        malwareBlocked: 1,
        adsBlocked: 13,
        malwareRuleCount: 1000,
        adsRuleCount: 50000,
        lastRefreshedAt: null,
        bypassDomains: [],
        allowMalwareDomains: [],
      },
      uptimeSec: 600,
      activeSessions: 1,
      maxSessions: 12,
    },
    sessions: [],
    pendingTls: [],
    tlsPins: [],
    lastMetrics: null,
    privacyMaskedSessions: {},
    ...overrides,
  };
}

function createBridge(
  initialSnapshot: GlobalViewSnapshot,
  initialPinned: string[] = [],
) {
  let stateCb: ((snap: GlobalViewSnapshot) => void) | null = null;
  const bridge: FishtankDashboardBridgeApi = {
    getSnapshot: vi.fn(async () => initialSnapshot),
    refreshNodes: vi.fn(async () => ({ snapshot: initialSnapshot, warnings: [] })),
    getPreferences: vi.fn(async () => ({
      density: '3x2' as const,
      pinnedTileKeys: initialPinned,
    })),
    setPreferences: vi.fn(async (patch) => ({
      density: patch.density ?? '3x2',
      pinnedTileKeys: patch.pinnedTileKeys ?? initialPinned,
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
    openSession: vi.fn(async () => makeSession({ sessionId: 'sess-created' })),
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
      leaseExpiresAt: '2026-01-01T00:10:00.000Z',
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
    onSelectOpened: () => () => undefined,
    onFileChooserOpened: () => () => undefined,
    onTakeoverRevoked: () => () => undefined,
    onFocusSession: () => () => undefined,
  };
  return {
    bridge,
    emitState: (snap: GlobalViewSnapshot) => stateCb?.(snap),
  };
}

describe('Fishtank v0.4.0 Window Panes — Slot #1 Auto-Jump, 3-Col Grid, Inspector & Flows', () => {
  it('auto-jumps pending TLS and needs_human panes to Slot #1 ahead of pinned & active panes, then returns them cleanly on resolution', async () => {
    const pinnedWorking = makeSession({
      sessionId: 'sess-a-pinned',
      title: 'Pinned Active Work',
      state: 'working',
    });
    const normalWorking = makeSession({
      sessionId: 'sess-b-normal',
      title: 'Normal Working Pane',
      state: 'working',
    });
    const captchaPane = makeSession({
      sessionId: 'sess-c-captcha',
      title: 'Docs Verify',
      url: 'https://docs.example.com/verify',
      state: 'needs_human',
      needsHumanReason: 'captcha',
      needsHumanMessage: 'Verify you are human',
    });
    const tlsPane = makeSession({
      sessionId: 'sess-d-tls',
      title: 'LAN Router',
      url: 'https://192.0.2.10:8006/',
      state: 'working',
    });
    const tlsApproval = makeTlsApproval({ sessionId: 'sess-d-tls' });

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [
        makeNode({
          sessions: [pinnedWorking, normalWorking, captchaPane, tlsPane],
          pendingTls: [tlsApproval],
        }),
      ],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge, emitState } = createBridge(initialSnapshot, ['node-alpha:sess-a-pinned']);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Default 3-column grid
    expect((await screen.findByTestId('session-grid')).getAttribute('data-density')).toBe('3x2');

    // Attention pill appears in header with count 2 (TLS + CAPTCHA)
    expect(screen.getByTestId('attention-pill').textContent).toContain('2 need attention');

    // Slot #1 is pending TLS, Slot #2 is needs_human, Slot #3 is pinned working, Slot #4 is normal working!
    await waitFor(() => {
      const order = screen
        .getAllByRole('article')
        .map((el) => el.getAttribute('data-tile-key'));
      expect(order).toEqual([
        'node-alpha:sess-d-tls',
        'node-alpha:sess-c-captcha',
        'node-alpha:sess-a-pinned',
        'node-alpha:sess-b-normal',
      ]);
    });

    // Both urgent panes display unmistakable Needs Input badges & 1-click primary amber CTAs!
    expect(screen.getByTestId('needs-input-badge-node-alpha:sess-d-tls').textContent).toContain(
      'Needs Input · TLS',
    );
    expect(screen.getByTestId('needs-input-badge-node-alpha:sess-c-captcha').textContent).toContain(
      'Needs Input · Verify human',
    );

    // Clicking 1-click "Approve TLS" on Slot #1 pane calls bridge.decideTls cleanly!
    fireEvent.click(screen.getByTestId('tile-approve-tls-node-alpha:sess-d-tls'));
    expect(bridge.decideTls).toHaveBeenCalledWith('node-alpha', {
      approvalId: 'appr-1',
      approved: true,
      scope: 'session',
    });

    // Once TLS is approved, sess-d-tls immediately drops out of Slot #1 and sess-c-captcha moves to Slot #1!
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [pinnedWorking, normalWorking, captchaPane, tlsPane],
            pendingTls: [],
          }),
        ],
        updatedAt: '2026-01-01T00:01:05.000Z',
      });
    });

    await waitFor(() => {
      const order = screen
        .getAllByRole('article')
        .map((el) => el.getAttribute('data-tile-key'));
      expect(order).toEqual([
        'node-alpha:sess-c-captcha',
        'node-alpha:sess-a-pinned',
        'node-alpha:sess-b-normal',
        'node-alpha:sess-d-tls',
      ]);
    });
    expect(screen.getByTestId('attention-pill').textContent).toContain('1 needs attention');

    // Resolve needs_human -> pinned pane returns cleanly to Slot #1 and attention pill disappears completely!
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [
          makeNode({
            sessions: [
              pinnedWorking,
              normalWorking,
              makeSession({
                ...captchaPane,
                state: 'working',
                needsHumanReason: null,
                needsHumanMessage: null,
              }),
              tlsPane,
            ],
            pendingTls: [],
          }),
        ],
        updatedAt: '2026-01-01T00:01:10.000Z',
      });
    });

    await waitFor(() => {
      const order = screen
        .getAllByRole('article')
        .map((el) => el.getAttribute('data-tile-key'));
      expect(order).toEqual([
        'node-alpha:sess-a-pinned',
        'node-alpha:sess-b-normal',
        'node-alpha:sess-c-captcha',
        'node-alpha:sess-d-tls',
      ]);
    });
    expect(screen.queryByTestId('attention-pill')).toBeNull();

    frameBus.dispose();
  });

  it('recognizes paused_for_human and human_attention_needed states in Slot #1 comparator and formats all activity kinds without snake_case', () => {
    const pausedHumanSession = makeSession({
      sessionId: 'sess-z',
      state: 'paused_for_human' as SessionSummary['state'],
    });
    const attentionSession = makeSession({
      sessionId: 'sess-y',
      state: 'human_attention_needed' as SessionSummary['state'],
    });
    const pinnedActive = makeSession({
      sessionId: 'sess-a',
      state: 'working',
    });

    const tiles: SortablePaneTile[] = [pinnedActive, pausedHumanSession, attentionSession].map(
      (session) => ({
        tileKey: `node-alpha:${session.sessionId}`,
        nodeId: 'node-alpha',
        nodeName: 'Node Alpha',
        session,
        privacyMasked: false,
        pendingTls: [],
        attention: evaluatePaneAttention(session, []),
      }),
    );

    const pinned = new Set(['node-alpha:sess-a']);
    tiles.sort((a, b) => comparePaneTiles(a, b, pinned));
    expect(tiles.map((t) => t.session.sessionId)).toEqual(['sess-y', 'sess-z', 'sess-a']);

    // Human-readable activity kind formatter never returns raw snake_case.
    const rawKinds = [
      'adblock_blocked',
      'needs_human',
      'security_block',
      'session_paused',
      'takeover_acquired',
      'custom_unknown_event_kind',
    ];
    for (const kind of rawKinds) {
      const formatted = formatActivityKindLabel(kind);
      expect(formatted.label).not.toContain('_');
      expect(formatted.label.length).toBeGreaterThan(2);
    }
  });

  it('keeps Inspector hidden by default, toggles cleanly via i button & keyboard shortcut, and shows serene empty state & Keeper privacy shield', async () => {
    const emptySnapshot: GlobalViewSnapshot = {
      nodes: [makeNode({ sessions: [] })],
      activity: [
        {
          id: 'evt-1',
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          timestamp: new Date().toISOString(),
          kind: 'takeover_acquired',
          summary: 'Owner took control of pane',
        },
        {
          id: 'evt-2',
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          timestamp: new Date().toISOString(),
          kind: 'security_block',
          summary: 'Blocked suspicious redirect',
        },
      ],
      activeTakeover: null,
      updatedAt: new Date().toISOString(),
    };

    const { bridge, emitState } = createBridge(emptySnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Serene empty state renders with connected node pill and New Browser Pane button.
    const emptyEl = await screen.findByTestId('empty-session-grid');
    expect(emptyEl.textContent).toContain('Standing by');
    expect(emptyEl.textContent).toContain('Node Alpha');
    fireEvent.click(screen.getByTestId('empty-new-pane-btn'));
    expect(bridge.openSession).toHaveBeenCalledWith('node-alpha', {});

    // Inspector is hidden by default -> pressing 'i' toggles it open, then 'i' closes it.
    expect(screen.queryByTestId('activity-drawer')).toBeNull();
    fireEvent.keyDown(window, { key: 'i' });
    const drawer = await screen.findByTestId('activity-drawer');
    expect(drawer.textContent).toContain('Takeover Started');
    expect(drawer.textContent).toContain('Security Check');
    expect(drawer.textContent).not.toContain('takeover_acquired');
    expect(drawer.textContent).not.toContain('security_block');

    // Switching to Details tab displays LAN TLS & Fish Nodes management.
    fireEvent.click(screen.getByTestId('inspector-tab-details'));
    expect(screen.getByTestId('inspector-details').textContent).toContain('LAN TLS Approvals');
    expect(screen.getByTestId('inspector-telemetry').textContent).toContain('1 / 1 online');

    // Pressing 'i' again closes Inspector.
    fireEvent.keyDown(window, { key: 'i' });
    expect(screen.queryByTestId('activity-drawer')).toBeNull();

    // Cmd/Ctrl+K opens Search Popover cleanly; typing 'i' inside search input does NOT toggle Inspector!
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const searchInput = await screen.findByLabelText('Search sessions');
    fireEvent.keyDown(searchInput, { key: 'i' });
    expect(screen.queryByTestId('activity-drawer')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('search-popover')).toBeNull();

    // Keeper Privacy Shield renders serene "Private Sign-In · Keeper" veil and disables Take Over.
    act(() => {
      emitState({
        ...emptySnapshot,
        nodes: [
          makeNode({
            sessions: [
              makeSession({
                sessionId: 'sess-keeper',
                title: 'SSO Login',
                state: 'keeper_fill',
              }),
            ],
            privacyMaskedSessions: {
              'sess-keeper': { active: true, reason: 'keeper_fill' },
            },
          }),
        ],
      });
    });

    const shield = await screen.findByTestId('privacy-shield-node-alpha:sess-keeper');
    expect(shield.textContent).toContain('Private Sign-In · Keeper');
    expect(
      (screen.getByTestId('tile-takeover-node-alpha:sess-keeper') as HTMLButtonElement).disabled,
    ).toBe(true);

    // Hover action buttons (Watch / Pause / Close) work cleanly without double-triggering.
    fireEvent.click(screen.getByTestId('tile-close-node-alpha:sess-keeper'));
    expect(bridge.closeSession).toHaveBeenCalledWith('node-alpha', 'sess-keeper');

    frameBus.dispose();
  });

  it('dismisses background Needs-Input switcher on Escape/outside-click without exiting Watch Mode and clears humanNote across session switches', async () => {
    const s1 = makeSession({ sessionId: 'sess-1', title: 'Primary Pane', state: 'working' });
    const s2 = makeSession({
      sessionId: 'sess-2',
      title: 'Attention A',
      state: 'needs_human',
      needsHumanReason: 'captcha',
    });
    const s3 = makeSession({
      sessionId: 'sess-3',
      title: 'Attention B',
      state: 'needs_human',
      needsHumanReason: 'mfa',
    });

    const initialSnapshot: GlobalViewSnapshot = {
      nodes: [makeNode({ sessions: [s1, s2, s3] })],
      activity: [],
      activeTakeover: null,
      updatedAt: '2026-01-01T00:01:00.000Z',
    };

    const { bridge, emitState } = createBridge(initialSnapshot);
    const frameBus = new FrameBus({ autoListenWindow: false });

    render(<App bridge={bridge} frameBus={frameBus} />);

    // Enter Watch Mode on sess-1 -> 2 background needs-human items -> open switcher menu
    fireEvent.click(await screen.findByTestId('tile-viewport-node-alpha:sess-1'));
    fireEvent.click(await screen.findByTestId('bg-needs-human-btn'));
    expect(screen.getByTestId('bg-needs-human-menu')).not.toBeNull();

    // Pressing Escape closes the dropdown WITHOUT exiting Watch Mode!
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByTestId('bg-needs-human-menu')).toBeNull();
    expect(screen.getByTestId('takeover-bar').getAttribute('data-mode')).toBe('watch');

    // Re-open switcher and click outside -> closes cleanly.
    fireEvent.click(screen.getByTestId('bg-needs-human-btn'));
    expect(screen.getByTestId('bg-needs-human-menu')).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('bg-needs-human-menu')).toBeNull();

    // Enter Takeover on sess-1, type a handback note, then switch to sess-2 -> note resets cleanly!
    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [makeNode({ sessions: [{ ...s1, state: 'human_control' }, s2, s3] })],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-1',
          leaseId: 'lease-1',
          takeoverId: 'tk-1',
          controlEpoch: 2,
          leaseExpiresAt: '2026-01-01T00:10:00.000Z',
          viewport: { width: 1280, height: 720 },
        },
      });
    });

    const noteInput = (await screen.findByTestId('takeover-human-note')) as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: 'Draft note for sess-1' } });
    expect(noteInput.value).toBe('Draft note for sess-1');

    act(() => {
      emitState({
        ...initialSnapshot,
        nodes: [makeNode({ sessions: [s1, { ...s2, state: 'human_control' }, s3] })],
        activeTakeover: {
          nodeId: 'node-alpha',
          sessionId: 'sess-2',
          leaseId: 'lease-2',
          takeoverId: 'tk-2',
          controlEpoch: 2,
          leaseExpiresAt: '2026-01-01T00:10:00.000Z',
          viewport: { width: 1280, height: 720 },
        },
      });
    });

    await waitFor(() => {
      expect((screen.getByTestId('takeover-human-note') as HTMLInputElement).value).toBe('');
    });

    frameBus.dispose();
  });
});
