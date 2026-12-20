import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdblockPolicyUpdate,
  PendingTlsApproval,
  RemoteKeyEvent,
  RemoteMouseEvent,
  TakeoverFileChooserOpenedPayload,
  TakeoverSelectOpenedPayload,
  TlsPinDecision,
} from '@fish/protocol';
import type { GlobalViewSnapshot } from '@fishtank/node-client';
import type {
  AddNodeInput,
  ApproveDiscoveredNodeInput,
  DashboardConfigSummary,
  FishtankDashboardBridgeApi,
  GridDensity,
} from '../preload/types.js';
import { ActivityDrawer } from './components/ActivityDrawer.js';
import { NodeBar, type AttentionSummaryItem } from './components/NodeBar.js';
import { NodeManagerModal } from './components/NodeManagerModal.js';
import { SessionGrid, type SessionStatusFilter } from './components/SessionGrid.js';
import { TakeoverBar, type BackgroundNeedsHumanItem } from './components/TakeoverBar.js';
import { TakeoverCanvas } from './components/TakeoverCanvas.js';
import {
  TlsPinDialog,
  type MultiHostLanTlsPin,
  type MultiHostPendingTlsApproval,
} from './components/TlsPinDialog.js';
import {
  AGENT_POINTER_EXPIRE_MS,
  clearAgentPointersForEvent,
  isSessionEligibleForAgentPointer,
  pruneAgentPointersForSnapshot,
  upsertAgentPointerEntry,
  type AgentPointerStateEntry,
} from './agent-pointer-state.js';
import { makeTileKey, sharedFrameBus, type FrameBus } from './frame-bus.js';
import { evaluatePaneAttention, getCleanPaneTitle } from './pane-sorting.js';

const EMPTY_SNAPSHOT: GlobalViewSnapshot = {
  nodes: [],
  activity: [],
  activeTakeover: null,
  updatedAt: new Date(0).toISOString(),
};

const DEFAULT_WATCH_VIEWPORT = { width: 1280, height: 800 } as const;

export interface AppProps {
  bridge?: FishtankDashboardBridgeApi;
  frameBus?: FrameBus;
}

export const App: React.FC<AppProps> = ({
  bridge: injectedBridge,
  frameBus: injectedFrameBus,
}) => {
  const bridge =
    injectedBridge ?? (typeof window !== 'undefined' ? window.fishtankDashboard : undefined);
  const frameBus = injectedFrameBus ?? sharedFrameBus;

  const [snapshot, setSnapshot] = useState<GlobalViewSnapshot>(EMPTY_SNAPSHOT);
  const [configSummary, setConfigSummary] = useState<DashboardConfigSummary | null>(null);
  const [density, setDensity] = useState<GridDensity>('3x2');
  const [pinnedKeys, setPinnedKeys] = useState<Set<string>>(() => new Set());
  const [visibleTileKeys, setVisibleTileKeys] = useState<Set<string>>(() => new Set());
  const [watchedSession, setWatchedSession] = useState<{
    nodeId: string;
    sessionId: string;
  } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const isFullscreenRef = useRef(false);
  const updateFullscreenState = useCallback((next: boolean) => {
    isFullscreenRef.current = next;
    setIsFullscreen(next);
  }, []);

  const [selectedNodeId, setSelectedNodeId] = useState<string | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);

  const [tlsModalOpen, setTlsModalOpen] = useState(false);
  const [nodeManagerOpen, setNodeManagerOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [bgSwitcherOpen, setBgSwitcherOpen] = useState(false);

  const [takeoverCursor, setTakeoverCursor] = useState('default');
  const [activeSelect, setActiveSelect] = useState<TakeoverSelectOpenedPayload | null>(null);
  const [activeFileChooser, setActiveFileChooser] =
    useState<TakeoverFileChooserOpenedPayload | null>(null);
  const [agentPointers, setAgentPointers] = useState<Record<string, AgentPointerStateEntry>>({});
  const [showAgentCursor, setShowAgentCursor] = useState(true);
  const [acquiringTakeoverKey, setAcquiringTakeoverKey] = useState<string | null>(null);
  const acquiringTakeoverKeyRef = useRef<string | null>(null);
  const snapshotRef = useRef<GlobalViewSnapshot>(EMPTY_SNAPSHOT);
  const pointerEventSeqRef = useRef(0);

  // Dialog / Auth 401 interactive modal drafts
  const [dialogPromptDraft, setDialogPromptDraft] = useState('');
  const [auth401Username, setAuth401Username] = useState('');
  const [auth401Password, setAuth401Password] = useState('');

  // Initial hydration + IPC event subscriptions
  useEffect(() => {
    if (!bridge) {
      return;
    }

    let alive = true;
    void Promise.allSettled([
      bridge.getSnapshot().then((snap) => {
        if (alive) {
          snapshotRef.current = snap;
          setSnapshot(snap);
        }
      }),
      bridge.getPreferences().then((prefs) => {
        if (alive) {
          setDensity(prefs.density);
          setPinnedKeys(new Set(prefs.pinnedTileKeys));
        }
      }),
      bridge.getConfigSummary().then((summary) => {
        if (alive) setConfigSummary(summary);
      }),
    ]);

    if (!frameBus.hasPort()) {
      void bridge.requestFramePort?.().catch(() => undefined);
    }

    const unsubs = [
      bridge.onStateChange((nextSnapshot) => {
        snapshotRef.current = nextSnapshot;
        setSnapshot(nextSnapshot);
      }),
      bridge.onTakeoverCursor((evt) => {
        setTakeoverCursor(evt.cursor.cursor);
      }),
      bridge.onAgentPointer?.((evt) => {
        if (
          !isSessionEligibleForAgentPointer(
            snapshotRef.current,
            evt.nodeId,
            evt.pointer,
            acquiringTakeoverKeyRef.current,
            snapshotRef.current !== EMPTY_SNAPSHOT,
          )
        ) {
          return;
        }
        const key = makeTileKey(evt.nodeId, evt.pointer.sessionId);
        const nextEventId = ++pointerEventSeqRef.current;
        const now = Date.now();
        setAgentPointers((prev) => ({
          ...prev,
          [key]: upsertAgentPointerEntry(prev[key], evt.nodeId, evt.pointer, nextEventId, now),
        }));
      }),
      bridge.onAgentPointerCleared?.((evt) => {
        setAgentPointers((prev) => clearAgentPointersForEvent(prev, evt.nodeId, evt.sessionId));
      }),
      bridge.onSelectOpened((evt) => {
        setActiveSelect(evt.select);
      }),
      bridge.onFileChooserOpened((evt) => {
        setActiveFileChooser(evt.fileChooser);
      }),
      bridge.onTakeoverRevoked(() => {
        setActiveSelect(null);
        setActiveFileChooser(null);
        setTakeoverCursor('default');
      }),
      bridge.onFocusSession((evt) => {
        if (evt.reason === 'tls_pin') {
          setTlsModalOpen(true);
        } else {
          setSelectedNodeId(evt.nodeId);
          setWatchedSession({ nodeId: evt.nodeId, sessionId: evt.sessionId });
        }
      }),
      bridge.onFullscreenChange?.((fullscreen) => {
        updateFullscreenState(fullscreen);
      }),
    ];

    const onDomFullscreenChange = () => {
      if (typeof document !== 'undefined') {
        updateFullscreenState(Boolean(document.fullscreenElement));
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', onDomFullscreenChange);
    }

    return () => {
      alive = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('fullscreenchange', onDomFullscreenChange);
      }
      for (const unsub of unsubs) {
        unsub?.();
      }
    };
  }, [bridge, frameBus, updateFullscreenState]);

  const activeTakeover = snapshot.activeTakeover;
  const activeTakeoverKey = activeTakeover
    ? makeTileKey(activeTakeover.nodeId, activeTakeover.sessionId)
    : null;
  const focusIntentSeqRef = useRef(0);

  const focusedTarget = useMemo(
    () =>
      activeTakeover
        ? { nodeId: activeTakeover.nodeId, sessionId: activeTakeover.sessionId }
        : watchedSession,
    [activeTakeover?.nodeId, activeTakeover?.sessionId, watchedSession],
  );

  const focusedNode = useMemo(
    () =>
      focusedTarget
        ? (snapshot.nodes.find((n) => n.nodeId === focusedTarget.nodeId) ?? null)
        : null,
    [snapshot.nodes, focusedTarget],
  );

  const focusedSession = useMemo(
    () =>
      focusedTarget && focusedNode
        ? (focusedNode.sessions.find(
            (s) => s.sessionId === focusedTarget.sessionId && s.state !== 'closed',
          ) ?? null)
        : null,
    [focusedTarget, focusedNode],
  );

  const isFocusedView = Boolean(focusedTarget && focusedSession);
  const focusedMode: 'watch' | 'takeover' = activeTakeover ? 'takeover' : 'watch';
  const focusedKey =
    focusedTarget && focusedSession
      ? makeTileKey(focusedTarget.nodeId, focusedTarget.sessionId)
      : null;
  const focusedWatchKey = !activeTakeover && focusedKey ? focusedKey : null;
  const focusedPrivacyMasked = Boolean(
    focusedSession &&
      focusedNode &&
      (focusedSession.state === 'keeper_fill' ||
        focusedNode.privacyMaskedSessions[focusedSession.sessionId]?.active === true),
  );

  // Auto-exit Watch Mode if the watched session closes or its node is removed after initial hydration.
  useEffect(() => {
    if (watchedSession && !activeTakeover && snapshot !== EMPTY_SNAPSHOT && !focusedSession) {
      setWatchedSession(null);
    }
  }, [watchedSession, activeTakeover, snapshot, focusedSession]);

  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const canvasShellRef = useRef<HTMLDivElement | null>(null);
  const releaseTakeoverInputsRef = useRef<(() => void) | null>(null);
  const pendingNewTabFocusRef = useRef<boolean>(false);
  const prepareNewTabFocusRef = useRef<(() => void) | null>(null);

  // Evict cached FrameBus thumbnails/frames on session close, Keeper fill, privacy mask,
  // or session/node disappearance even when SessionGrid is unmounted during watch/takeover.
  const knownTileKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentKeys = new Set<string>();
    for (const node of snapshot.nodes) {
      for (const session of node.sessions) {
        const key = makeTileKey(node.nodeId, session.sessionId);
        currentKeys.add(key);
        const isPrivacyMasked = node.privacyMaskedSessions[session.sessionId]?.active === true;
        if (session.state === 'closed' || session.state === 'keeper_fill' || isPrivacyMasked) {
          frameBus.clearSession(key);
        }
      }
      for (const [sessionId, mask] of Object.entries(node.privacyMaskedSessions)) {
        if (mask.active) {
          frameBus.clearSession(makeTileKey(node.nodeId, sessionId));
        }
      }
    }

    for (const prevKey of knownTileKeysRef.current) {
      if (!currentKeys.has(prevKey)) {
        frameBus.clearSession(prevKey);
      }
    }

    knownTileKeysRef.current = currentKeys;
  }, [snapshot.nodes, frameBus]);

  // Keep snapshotRef synced and prune any stored agent pointers whose session/node/tab became ineligible.
  useEffect(() => {
    snapshotRef.current = snapshot;
    setAgentPointers((prev) =>
      pruneAgentPointersForSnapshot(
        prev,
        snapshot,
        acquiringTakeoverKey,
        snapshot !== EMPTY_SNAPSHOT,
      ),
    );
  }, [snapshot, acquiringTakeoverKey]);

  // Idle TTL eviction: schedule a single timer for the earliest expiring cursor entry (zero idle polling).
  useEffect(() => {
    const entries = Object.values(agentPointers);
    if (entries.length === 0) {
      return;
    }

    let earliestExpiry = Infinity;
    for (const entry of entries) {
      const expiry = entry.receivedAt + AGENT_POINTER_EXPIRE_MS;
      if (expiry < earliestExpiry) {
        earliestExpiry = expiry;
      }
    }

    const delayMs = Math.max(0, earliestExpiry - Date.now());
    const timer = setTimeout(() => {
      const now = Math.max(Date.now(), earliestExpiry);
      setAgentPointers((prev) => {
        let changed = false;
        const next: Record<string, AgentPointerStateEntry> = {};
        for (const [key, entry] of Object.entries(prev)) {
          if (now - entry.receivedAt < AGENT_POINTER_EXPIRE_MS) {
            next[key] = entry;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, delayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [agentPointers]);

  // Declarative subscription push to Main -> MultiNodeHub
  useEffect(() => {
    if (!bridge) {
      return;
    }
    const visibleArr = [...visibleTileKeys];
    const watchedArr = visibleArr.filter((key) => pinnedKeys.has(key));
    void bridge
      .setViewState({
        activeTakeoverKey,
        focusedWatchKey,
        visibleTileKeys: focusedKey ? [] : visibleArr,
        watchedTileKeys: focusedKey ? [] : watchedArr,
      })
      .catch(() => undefined);
  }, [bridge, activeTakeoverKey, focusedWatchKey, focusedKey, visibleTileKeys, pinnedKeys]);

  const supportsTabs = Boolean(
    focusedNode?.nodeInfo?.capabilities.includes('tabs.v1') ||
      (focusedSession?.tabs && focusedSession.tabs.length > 0),
  );

  // Close search popover when transitioning into Watch / Takeover focused view.
  useEffect(() => {
    if (isFocusedView) {
      setSearchOpen(false);
    } else {
      setBgSwitcherOpen(false);
    }
  }, [isFocusedView]);

  // Clear takeover overlays when takeover ends, switches session, or switches active tab.
  const focusedActiveTabId = focusedSession?.activeTabId;
  const prevOverlayContextRef = useRef<{
    activeTakeoverKey: string | null;
    focusedKey: string | null;
    activeTabId: string | undefined;
  }>({
    activeTakeoverKey,
    focusedKey,
    activeTabId: focusedActiveTabId,
  });

  useEffect(() => {
    const prev = prevOverlayContextRef.current;
    prevOverlayContextRef.current = {
      activeTakeoverKey,
      focusedKey,
      activeTabId: focusedActiveTabId,
    };

    const takeoverChanged =
      prev.activeTakeoverKey !== null && prev.activeTakeoverKey !== activeTakeoverKey;
    const focusedChanged = prev.focusedKey !== null && prev.focusedKey !== focusedKey;
    const tabChanged =
      prev.activeTabId !== undefined && prev.activeTabId !== focusedActiveTabId;

    if (takeoverChanged || focusedChanged || tabChanged) {
      setActiveSelect(null);
      setActiveFileChooser(null);
      setTakeoverCursor('default');
    }
  }, [activeTakeoverKey, focusedKey, focusedActiveTabId]);

  const allPendingTls = useMemo<MultiHostPendingTlsApproval[]>(() => {
    const out: MultiHostPendingTlsApproval[] = [];
    for (const node of snapshot.nodes) {
      for (const approval of node.pendingTls) {
        out.push({ nodeId: node.nodeId, nodeName: node.name, approval });
      }
    }
    return out;
  }, [snapshot.nodes]);

  const focusedPendingTls = useMemo<MultiHostPendingTlsApproval[]>(() => {
    if (!focusedTarget) {
      return [];
    }
    const forSession = allPendingTls.filter(
      (item) =>
        item.nodeId === focusedTarget.nodeId && item.approval.sessionId === focusedTarget.sessionId,
    );
    if (forSession.length > 0) {
      return forSession;
    }
    return allPendingTls.filter((item) => item.nodeId === focusedTarget.nodeId);
  }, [allPendingTls, focusedTarget]);

  const orderedPendingTls = useMemo<MultiHostPendingTlsApproval[]>(() => {
    if (focusedPendingTls.length === 0) {
      return allPendingTls;
    }
    const prioritizedIds = new Set(
      focusedPendingTls.map((item) => `${item.nodeId}:${item.approval.approvalId}`),
    );
    return [
      ...focusedPendingTls,
      ...allPendingTls.filter(
        (item) => !prioritizedIds.has(`${item.nodeId}:${item.approval.approvalId}`),
      ),
    ];
  }, [allPendingTls, focusedPendingTls]);

  const allActivePins = useMemo<MultiHostLanTlsPin[]>(() => {
    const out: MultiHostLanTlsPin[] = [];
    for (const node of snapshot.nodes) {
      for (const pin of node.tlsPins) {
        out.push({ nodeId: node.nodeId, nodeName: node.name, pin });
      }
    }
    return out;
  }, [snapshot.nodes]);

  const attentionItems = useMemo<AttentionSummaryItem[]>(() => {
    const out: AttentionSummaryItem[] = [];
    const seenTlsApprovalIds = new Set<string>();

    for (const node of snapshot.nodes) {
      if (node.status === 'pending_approval') {
        out.push({
          key: `node-tofu:${node.nodeId}`,
          kind: 'node_tofu',
          title: node.name,
          subtitle: 'Discovered node awaiting TOFU approval',
          nodeId: node.nodeId,
        });
      }

      for (const session of node.sessions) {
        if (session.state === 'closed') {
          continue;
        }
        const sessionTls = node.pendingTls.filter((a) => a.sessionId === session.sessionId);
        const attention = evaluatePaneAttention(session, sessionTls);
        if (!attention.needsInput) {
          continue;
        }
        if (attention.pendingTls) {
          seenTlsApprovalIds.add(`${node.nodeId}:${attention.pendingTls.approvalId}`);
        }
        out.push({
          key: `pane:${node.nodeId}:${session.sessionId}`,
          kind: attention.kind === 'tls' ? 'tls' : 'needs_human',
          title: getCleanPaneTitle(session),
          subtitle: `${node.name} · ${attention.shortReason}`,
          nodeId: node.nodeId,
          sessionId: session.sessionId,
        });
      }

      for (const approval of node.pendingTls) {
        const key = `${node.nodeId}:${approval.approvalId}`;
        if (!seenTlsApprovalIds.has(key)) {
          out.push({
            key: `tls:${key}`,
            kind: 'tls',
            title: approval.origin,
            subtitle: `${node.name} · LAN TLS approval`,
            nodeId: node.nodeId,
            sessionId: approval.sessionId,
          });
        }
      }
    }

    return out;
  }, [snapshot.nodes]);

  const backgroundNeedsHuman = useMemo<BackgroundNeedsHumanItem[]>(() => {
    const out: BackgroundNeedsHumanItem[] = [];
    for (const node of snapshot.nodes) {
      for (const session of node.sessions) {
        if (session.state === 'closed') {
          continue;
        }
        const sessionTls = node.pendingTls.filter((a) => a.sessionId === session.sessionId);
        const attention = evaluatePaneAttention(session, sessionTls);
        if (!attention.needsInput || attention.kind === 'tls') {
          continue;
        }
        if (
          focusedTarget &&
          node.nodeId === focusedTarget.nodeId &&
          session.sessionId === focusedTarget.sessionId
        ) {
          continue;
        }
        out.push({ nodeId: node.nodeId, nodeName: node.name, session });
      }
    }
    return out;
  }, [snapshot.nodes, focusedTarget]);

  // Surface active JS dialog or HTTP 401 auth prompt on the focused session (or first pending in Grid mode).
  const activeDialogEntry = useMemo(() => {
    if (focusedTarget && focusedSession?.pendingDialog) {
      return {
        nodeId: focusedTarget.nodeId,
        nodeName: focusedNode?.name ?? focusedTarget.nodeId,
        sessionId: focusedSession.sessionId,
        dialog: focusedSession.pendingDialog,
      };
    }
    if (!isFocusedView) {
      for (const node of snapshot.nodes) {
        for (const session of node.sessions) {
          if (session.pendingDialog) {
            return {
              nodeId: node.nodeId,
              nodeName: node.name,
              sessionId: session.sessionId,
              dialog: session.pendingDialog,
            };
          }
        }
      }
    }
    return null;
  }, [focusedTarget, focusedNode, focusedSession, isFocusedView, snapshot.nodes]);

  const activeAuth401Entry = useMemo(() => {
    if (focusedTarget && focusedSession?.pendingAuth) {
      return {
        nodeId: focusedTarget.nodeId,
        nodeName: focusedNode?.name ?? focusedTarget.nodeId,
        sessionId: focusedSession.sessionId,
        auth: focusedSession.pendingAuth,
      };
    }
    if (!isFocusedView) {
      for (const node of snapshot.nodes) {
        for (const session of node.sessions) {
          if (session.pendingAuth) {
            return {
              nodeId: node.nodeId,
              nodeName: node.name,
              sessionId: session.sessionId,
              auth: session.pendingAuth,
            };
          }
        }
      }
    }
    return null;
  }, [focusedTarget, focusedNode, focusedSession, isFocusedView, snapshot.nodes]);

  const onlineNodes = useMemo(
    () => snapshot.nodes.filter((n) => n.status === 'online'),
    [snapshot.nodes],
  );

  const defaultTargetNodeId = useMemo(() => {
    if (selectedNodeId !== 'all' && onlineNodes.some((n) => n.nodeId === selectedNodeId)) {
      return selectedNodeId;
    }
    return onlineNodes[0]?.nodeId ?? null;
  }, [selectedNodeId, onlineNodes]);

  const handleChangeDensity = useCallback(
    (nextDensity: GridDensity) => {
      setDensity(nextDensity);
      if (bridge) {
        void bridge.setPreferences({ density: nextDensity }).catch(() => undefined);
      }
    },
    [bridge],
  );

  const handleTogglePin = useCallback(
    (tileKey: string) => {
      setPinnedKeys((prev) => {
        const next = new Set(prev);
        if (next.has(tileKey)) {
          next.delete(tileKey);
        } else {
          next.add(tileKey);
        }
        if (bridge) {
          void bridge.setPreferences({ pinnedTileKeys: [...next] }).catch(() => undefined);
        }
        return next;
      });
    },
    [bridge],
  );

  const handleTileVisibilityChange = useCallback((tileKey: string, visible: boolean) => {
    setVisibleTileKeys((prev) => {
      const has = prev.has(tileKey);
      if (visible === has) {
        return prev;
      }
      const next = new Set(prev);
      if (visible) {
        next.add(tileKey);
      } else {
        next.delete(tileKey);
      }
      return next;
    });
  }, []);

  const handleOpenSession = useCallback(
    async (nodeId: string) => {
      if (!bridge) return;
      await bridge.openSession(nodeId, {});
    },
    [bridge],
  );

  const handleCloseSession = useCallback(
    async (nodeId: string, sessionId: string) => {
      if (!bridge) return;
      frameBus.clearSession(makeTileKey(nodeId, sessionId));
      await bridge.closeSession(nodeId, sessionId);
    },
    [bridge, frameBus],
  );

  const handlePauseSession = useCallback(
    async (nodeId: string, sessionId: string) => {
      if (!bridge) return;
      await bridge.pauseSession(nodeId, sessionId);
    },
    [bridge],
  );

  const handleResumeSession = useCallback(
    async (nodeId: string, sessionId: string) => {
      if (!bridge) return;
      await bridge.resumeSession(nodeId, sessionId);
    },
    [bridge],
  );

  const handleWatchSession = useCallback((nodeId: string, sessionId: string) => {
    focusIntentSeqRef.current += 1;
    setWatchedSession({ nodeId, sessionId });
  }, []);

  const handleAcquireTakeover = useCallback(
    async (nodeId: string, sessionId: string) => {
      if (!bridge) return;
      const currentTakeover = snapshotRef.current.activeTakeover;
      if (
        currentTakeover &&
        (currentTakeover.nodeId !== nodeId || currentTakeover.sessionId !== sessionId)
      ) {
        releaseTakeoverInputsRef.current?.();
      }
      const seq = ++focusIntentSeqRef.current;
      const acquiringKey = makeTileKey(nodeId, sessionId);
      acquiringTakeoverKeyRef.current = acquiringKey;
      setAcquiringTakeoverKey(acquiringKey);
      setAgentPointers((prev) => clearAgentPointersForEvent(prev, nodeId, sessionId));
      try {
        await bridge.acquireTakeover(nodeId, sessionId);
        if (focusIntentSeqRef.current !== seq) {
          await bridge.releaseTakeover().catch(() => undefined);
          return;
        }
        setWatchedSession({ nodeId, sessionId });
      } finally {
        if (acquiringTakeoverKeyRef.current === acquiringKey) {
          acquiringTakeoverKeyRef.current = null;
          setAcquiringTakeoverKey(null);
        }
      }
    },
    [bridge],
  );

  const handleReleaseTakeover = useCallback(
    async (opts?: { humanNote?: string; pause?: boolean }) => {
      if (!bridge) return;
      releaseTakeoverInputsRef.current?.();
      if (activeTakeover) {
        setWatchedSession({
          nodeId: activeTakeover.nodeId,
          sessionId: activeTakeover.sessionId,
        });
      }
      await bridge.releaseTakeover(opts);
    },
    [bridge, activeTakeover],
  );

  const handleSetFullscreen = useCallback(
    async (nextFullscreen: boolean) => {
      if (bridge?.setFullscreen) {
        try {
          const res = await bridge.setFullscreen(nextFullscreen);
          updateFullscreenState(res.fullscreen);
          return;
        } catch {
          // Fall back to DOM Fullscreen API below.
        }
      }
      if (typeof document !== 'undefined') {
        try {
          if (nextFullscreen && document.documentElement.requestFullscreen) {
            await document.documentElement.requestFullscreen();
            updateFullscreenState(true);
            return;
          }
          if (!nextFullscreen && document.fullscreenElement && document.exitFullscreen) {
            await document.exitFullscreen();
            updateFullscreenState(false);
            return;
          }
        } catch {
          // Ignore DOM fullscreen rejections.
        }
      }
      updateFullscreenState(nextFullscreen);
    },
    [bridge, updateFullscreenState],
  );

  const handleToggleFullscreen = useCallback(() => {
    void handleSetFullscreen(!isFullscreenRef.current);
  }, [handleSetFullscreen]);

  const handleBackToGrid = useCallback(async () => {
    releaseTakeoverInputsRef.current?.();
    focusIntentSeqRef.current += 1;
    setWatchedSession(null);
    if (isFullscreenRef.current) {
      void handleSetFullscreen(false);
    }
    if (bridge && activeTakeover) {
      await bridge.releaseTakeover().catch(() => undefined);
    }
  }, [bridge, activeTakeover, handleSetFullscreen]);

  const activeTakeoverNodeId = activeTakeover?.nodeId ?? null;
  const activeTakeoverSessionId = activeTakeover?.sessionId ?? null;

  const handleFocusTakeoverCanvas = useCallback(() => {
    canvasShellRef.current?.focus();
  }, []);

  const handleTakeoverMouseInput = useCallback(
    (event: Omit<RemoteMouseEvent, 'kind'>) => {
      if (!activeTakeoverNodeId || !activeTakeoverSessionId) return;
      void bridge
        ?.sendInputMouse(activeTakeoverNodeId, activeTakeoverSessionId, event)
        .catch(() => undefined);
    },
    [bridge, activeTakeoverNodeId, activeTakeoverSessionId],
  );

  const handleTakeoverKeyInput = useCallback(
    (event: Omit<RemoteKeyEvent, 'kind'>) => {
      if (!activeTakeoverNodeId || !activeTakeoverSessionId) return;
      void bridge
        ?.sendInputKey(activeTakeoverNodeId, activeTakeoverSessionId, event)
        .catch(() => undefined);
    },
    [bridge, activeTakeoverNodeId, activeTakeoverSessionId],
  );

  const handleTakeoverInsertText = useCallback(
    (text: string) => {
      if (!activeTakeoverNodeId || !activeTakeoverSessionId) return;
      void bridge
        ?.sendInputInsertText(activeTakeoverNodeId, activeTakeoverSessionId, text)
        .catch(() => undefined);
    },
    [bridge, activeTakeoverNodeId, activeTakeoverSessionId],
  );

  const handleTakeoverSelectChoose = useCallback(
    (values: string[]) => {
      if (!activeTakeoverNodeId || !activeTakeoverSessionId) return;
      setActiveSelect(null);
      void bridge
        ?.selectChoose(activeTakeoverNodeId, activeTakeoverSessionId, values)
        .catch(() => undefined);
    },
    [bridge, activeTakeoverNodeId, activeTakeoverSessionId],
  );

  const handleDismissSelect = useCallback(() => {
    setActiveSelect(null);
  }, []);

  const handleDismissFileChooser = useCallback(() => {
    setActiveFileChooser(null);
  }, []);

  const handleTabNew = useCallback(() => {
    if (!bridge || !activeTakeover) return;
    pendingNewTabFocusRef.current = true;
    if (prepareNewTabFocusRef.current) {
      prepareNewTabFocusRef.current();
    } else {
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    }
    void bridge
      .tabNew(activeTakeover.nodeId, activeTakeover.sessionId, { activate: true })
      .catch(() => undefined);
  }, [bridge, activeTakeover]);

  const handleTabSwitch = useCallback(
    (tabId: string) => {
      if (!bridge || !activeTakeover) return;
      void bridge
        .tabSwitch(activeTakeover.nodeId, activeTakeover.sessionId, tabId)
        .catch(() => undefined);
    },
    [bridge, activeTakeover],
  );

  const handleTabClose = useCallback(
    (tabId: string) => {
      if (!bridge || !activeTakeover) return;
      void bridge
        .tabClose(activeTakeover.nodeId, activeTakeover.sessionId, tabId)
        .catch(() => undefined);
    },
    [bridge, activeTakeover],
  );

  const hasBlockingModal =
    tlsModalOpen ||
    nodeManagerOpen ||
    activeDialogEntry !== null ||
    activeAuth401Entry !== null;

  // Global View & Watch Mode keyboard shortcuts (Cmd/Ctrl+K search, 'i' Inspector toggle)
  useEffect(() => {
    if (hasBlockingModal) {
      return;
    }

    const onGlobalKeyDown = (e: KeyboardEvent) => {
      const lowerKey = e.key.toLowerCase();
      const primaryMod = e.ctrlKey || e.metaKey;
      const targetEl = e.target as HTMLElement | null;
      const targetTag = targetEl?.tagName?.toLowerCase();
      const isEditable =
        (targetTag === 'input' && !(targetEl as HTMLInputElement).readOnly) ||
        targetTag === 'textarea' ||
        targetTag === 'select';

      // Cmd/Ctrl + K toggles search popover in Global View
      if (!isFocusedView && primaryMod && !e.altKey && !e.shiftKey && lowerKey === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
        return;
      }

      // Escape closes Inspector in Global View when search popover is not open
      if (!isFocusedView && !searchOpen && drawerOpen && e.key === 'Escape') {
        e.preventDefault();
        setDrawerOpen(false);
        return;
      }

      // 'i' toggles collapsible Inspector Drawer in Global View & Watch Mode (never in Takeover mode!)
      if (
        !isEditable &&
        (!isFocusedView || focusedMode === 'watch') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        lowerKey === 'i'
      ) {
        e.preventDefault();
        setDrawerOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', onGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', onGlobalKeyDown);
    };
  }, [hasBlockingModal, isFocusedView, focusedMode, searchOpen, drawerOpen]);

  // Window-level capture keyboard shortcuts for focused Watch & Takeover views.
  useEffect(() => {
    if (!isFocusedView || !focusedSession || hasBlockingModal) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const lowerKey = e.key.toLowerCase();
      const primaryMod = e.ctrlKey || e.metaKey;

      // Dismiss open background Needs-Input menu on Escape first in BOTH Watch & Takeover modes.
      if (e.key === 'Escape' && bgSwitcherOpen) {
        e.preventDefault();
        e.stopPropagation();
        setBgSwitcherOpen(false);
        return;
      }

      // F11 toggles Full Screen cleanly in BOTH Watch Mode and Take Over Mode.
      if (e.key === 'F11') {
        e.preventDefault();
        e.stopPropagation();
        handleToggleFullscreen();
        return;
      }

      // Full-Screen Watch Mode (Read-Only): strictly block tab-mutating shortcuts,
      // and support Escape to return to Grid (or exit fullscreen first).
      if (focusedMode === 'watch') {
        if (
          (primaryMod && !e.altKey && !e.shiftKey && (lowerKey === 't' || lowerKey === 'w')) ||
          (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab')
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }

        if (e.key === 'Escape') {
          const targetEl = e.target as HTMLElement | null;
          const targetTag = targetEl?.tagName?.toLowerCase();
          const isEditableControl =
            (targetTag === 'input' && !(targetEl as HTMLInputElement).readOnly) ||
            targetTag === 'textarea' ||
            targetTag === 'select';
          if (isEditableControl) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (isFullscreenRef.current) {
            void handleSetFullscreen(false);
          } else {
            void handleBackToGrid();
          }
        }
        return;
      }

      // Take Over Mode: multi-tab shortcuts when tabs.v1 is supported.
      if (!activeTakeover || !supportsTabs) {
        return;
      }

      if (primaryMod && !e.altKey && !e.shiftKey && lowerKey === 't') {
        e.preventDefault();
        e.stopPropagation();
        handleTabNew();
        return;
      }

      if (primaryMod && !e.altKey && !e.shiftKey && lowerKey === 'w') {
        e.preventDefault();
        e.stopPropagation();
        const tabs = focusedSession.tabs ?? [];
        const activeTabId = focusedSession.activeTabId ?? tabs.find((t) => t.active)?.tabId;
        if (activeTabId) {
          handleTabClose(activeTabId);
        }
        return;
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
        const tabs = focusedSession.tabs ?? [];
        if (tabs.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          if (tabs.length > 1) {
            const currentIdx = Math.max(
              0,
              tabs.findIndex((t) =>
                focusedSession.activeTabId !== undefined
                  ? t.tabId === focusedSession.activeTabId
                  : t.active,
              ),
            );
            const delta = e.shiftKey ? -1 : 1;
            const nextIdx = (currentIdx + delta + tabs.length) % tabs.length;
            const targetTab = tabs[nextIdx];
            if (targetTab) {
              handleTabSwitch(targetTab.tabId);
            }
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [
    isFocusedView,
    focusedMode,
    activeTakeover,
    focusedSession,
    supportsTabs,
    hasBlockingModal,
    bgSwitcherOpen,
    handleToggleFullscreen,
    handleSetFullscreen,
    handleBackToGrid,
    handleTabNew,
    handleTabClose,
    handleTabSwitch,
  ]);

  const handleDecideTls = useCallback(
    async (nodeId: string, decision: TlsPinDecision) => {
      if (!bridge) return;
      await bridge.decideTls(nodeId, decision);
    },
    [bridge],
  );

  const handleQuickApproveTls = useCallback(
    (nodeId: string, approval: PendingTlsApproval) => {
      void handleDecideTls(nodeId, {
        approvalId: approval.approvalId,
        approved: true,
        scope: 'session',
      }).catch(() => undefined);
    },
    [handleDecideTls],
  );

  const handleRevokeTls = useCallback(
    async (nodeId: string, origin: string) => {
      if (!bridge) return;
      await bridge.revokeTlsPin(nodeId, origin);
    },
    [bridge],
  );

  const handleRefreshNodes = useCallback(async () => {
    if (!bridge) return;
    const res = await bridge.refreshNodes();
    setSnapshot(res.snapshot);
    const summary = await bridge.getConfigSummary();
    setConfigSummary(summary);
  }, [bridge]);

  const handleAddNode = useCallback(
    async (input: AddNodeInput) => {
      if (!bridge) return;
      const next = await bridge.addNode(input);
      setSnapshot(next);
      const summary = await bridge.getConfigSummary();
      setConfigSummary(summary);
    },
    [bridge],
  );

  const handleRemoveNode = useCallback(
    async (nodeId: string) => {
      if (!bridge) return;
      const next = await bridge.removeNode(nodeId);
      setSnapshot(next);
      if (selectedNodeId === nodeId) {
        setSelectedNodeId('all');
      }
      const summary = await bridge.getConfigSummary();
      setConfigSummary(summary);
    },
    [bridge, selectedNodeId],
  );

  const handleApproveDiscoveredNode = useCallback(
    async (input: ApproveDiscoveredNodeInput) => {
      if (!bridge) return;
      const next = await bridge.approveDiscoveredNode(input);
      setSnapshot(next);
      const summary = await bridge.getConfigSummary();
      setConfigSummary(summary);
    },
    [bridge],
  );

  const handleReconnectNode = useCallback(
    async (nodeId: string) => {
      if (!bridge) return;
      await bridge.reconnectNode(nodeId);
    },
    [bridge],
  );

  const handleKeeperAutoPair = useCallback(
    async (nodeId: string) => {
      if (!bridge) return;
      await bridge.keeperAutoPair(nodeId);
    },
    [bridge],
  );

  const handleKeeperClear = useCallback(
    async (nodeId: string) => {
      if (!bridge) return;
      await bridge.keeperClear(nodeId);
    },
    [bridge],
  );

  const handleUpdateAdblockPolicy = useCallback(
    async (nodeId: string, update: AdblockPolicyUpdate) => {
      if (!bridge) return;
      await bridge.updateAdblockPolicy(nodeId, update);
    },
    [bridge],
  );

  const handleJumpToAttention = useCallback(
    (item: AttentionSummaryItem) => {
      if (item.kind === 'node_tofu') {
        setNodeManagerOpen(true);
        return;
      }
      if (item.kind === 'tls') {
        setTlsModalOpen(true);
        return;
      }
      if (item.sessionId) {
        const node = snapshot.nodes.find((n) => n.nodeId === item.nodeId);
        const targetSession = node?.sessions.find((s) => s.sessionId === item.sessionId);
        const isPrivacyMasked = Boolean(
          targetSession &&
            node &&
            (targetSession.state === 'keeper_fill' ||
              node.privacyMaskedSessions[item.sessionId]?.active === true),
        );
        if (isPrivacyMasked) {
          handleWatchSession(item.nodeId, item.sessionId);
          return;
        }
        void handleAcquireTakeover(item.nodeId, item.sessionId).catch(() => undefined);
      }
    },
    [snapshot.nodes, handleWatchSession, handleAcquireTakeover],
  );

  const totalSessions = snapshot.nodes.reduce(
    (sum, node) => sum + node.sessions.filter((s) => s.state !== 'closed').length,
    0,
  );

  return (
    <div className="ft-shell">
      {isFocusedView && focusedTarget && focusedSession ? (
        <TakeoverBar
          mode={focusedMode}
          nodeId={focusedTarget.nodeId}
          nodeName={focusedNode?.name ?? focusedTarget.nodeId}
          session={focusedSession}
          supportsTabs={supportsTabs}
          privacyMasked={focusedPrivacyMasked}
          pendingTlsCount={allPendingTls.length}
          activityOpen={drawerOpen}
          isFullscreen={isFullscreen}
          showAgentCursor={showAgentCursor}
          backgroundNeedsHuman={backgroundNeedsHuman}
          switcherOpen={bgSwitcherOpen}
          onSwitcherOpenChange={setBgSwitcherOpen}
          urlInputRef={urlInputRef}
          pendingNewTabFocusRef={pendingNewTabFocusRef}
          prepareNewTabFocusRef={prepareNewTabFocusRef}
          onBackToGrid={() => void handleBackToGrid()}
          onTakeOver={() => {
            if (focusedPrivacyMasked) return;
            void handleAcquireTakeover(focusedTarget.nodeId, focusedTarget.sessionId).catch(
              () => undefined,
            );
          }}
          onToggleFullscreen={handleToggleFullscreen}
          onBack={() => {
            if (!activeTakeover) return;
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'back',
            });
          }}
          onForward={() => {
            if (!activeTakeover) return;
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'forward',
            });
          }}
          onReload={() => {
            if (!activeTakeover) return;
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'reload',
            });
          }}
          onNavigateGoto={(url) => {
            if (!activeTakeover) return;
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'goto',
              url,
            });
          }}
          onFocusCanvas={handleFocusTakeoverCanvas}
          onSelectTab={handleTabSwitch}
          onCloseTab={handleTabClose}
          onNewTab={handleTabNew}
          onSwitchToNeedsHuman={(nodeId, sessionId) => {
            if (focusedMode === 'watch') {
              handleWatchSession(nodeId, sessionId);
            } else {
              void handleAcquireTakeover(nodeId, sessionId).catch(() => undefined);
            }
          }}
          onOpenTlsPins={() => setTlsModalOpen(true)}
          onToggleActivity={() => setDrawerOpen((prev) => !prev)}
          onToggleAgentCursor={() => setShowAgentCursor((prev) => !prev)}
          onPauseAndRelease={(humanNote) =>
            void handleReleaseTakeover({ humanNote, pause: true }).catch(() => undefined)
          }
          onHandback={(humanNote) =>
            void handleReleaseTakeover({ humanNote }).catch(() => undefined)
          }
        />
      ) : (
        <NodeBar
          nodes={snapshot.nodes}
          totalSessions={totalSessions}
          selectedNodeId={selectedNodeId}
          density={density}
          statusFilter={statusFilter}
          searchQuery={searchQuery}
          searchOpen={searchOpen}
          inspectorOpen={drawerOpen}
          attentionItems={attentionItems}
          pendingTls={allPendingTls}
          canCreateSession={Boolean(defaultTargetNodeId)}
          onSelectNode={setSelectedNodeId}
          onChangeDensity={handleChangeDensity}
          onChangeStatusFilter={setStatusFilter}
          onChangeSearchQuery={setSearchQuery}
          onSetSearchOpen={setSearchOpen}
          onNewPane={() => {
            if (defaultTargetNodeId) {
              void handleOpenSession(defaultTargetNodeId);
            }
          }}
          onToggleInspector={() => setDrawerOpen((prev) => !prev)}
          onAutoPairKeeper={handleKeeperAutoPair}
          onOpenNodeManager={() => setNodeManagerOpen(true)}
          onOpenTlsPins={() => setTlsModalOpen(true)}
          onJumpToAttention={handleJumpToAttention}
        />
      )}

      <div className="ft-body">
        <main className="ft-main">
          {isFocusedView && focusedTarget && focusedSession ? (
            <>
              {focusedPendingTls.length > 0 && focusedPendingTls[0] && (
                <div
                  className="ft-focused-banner ft-focused-banner-tls"
                  role="alert"
                  data-testid="watch-tls-banner"
                >
                  <div className="ft-focused-banner-text">
                    <strong>LAN TLS Approval Needed:</strong>{' '}
                    <code>{focusedPendingTls[0].approval.origin}</code> (
                    {focusedPendingTls[0].approval.resolvedPrivateIp}) on{' '}
                    {focusedPendingTls[0].nodeName}
                    {focusedPendingTls[0].approval.sessionId !== focusedTarget.sessionId
                      ? ` (session ${focusedPendingTls[0].approval.sessionId})`
                      : ''}
                    {focusedPendingTls.length > 1
                      ? ` (+${focusedPendingTls.length - 1} more)`
                      : ''}
                  </div>
                  <div className="ft-focused-banner-actions">
                    <button
                      type="button"
                      className="ft-btn ft-btn-sm ft-btn-amber"
                      data-testid="watch-tls-approve-btn"
                      onClick={() => {
                        const first = focusedPendingTls[0];
                        if (first) {
                          void handleDecideTls(first.nodeId, {
                            approvalId: first.approval.approvalId,
                            approved: true,
                            scope: 'session',
                          }).catch(() => undefined);
                        }
                      }}
                    >
                      Approve TLS
                    </button>
                    <button
                      type="button"
                      className="ft-btn ft-btn-sm ft-btn-danger"
                      data-testid="watch-tls-deny-btn"
                      onClick={() => {
                        const first = focusedPendingTls[0];
                        if (first) {
                          void handleDecideTls(first.nodeId, {
                            approvalId: first.approval.approvalId,
                            approved: false,
                            scope: 'session',
                          }).catch(() => undefined);
                        }
                      }}
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      className="ft-btn ft-btn-sm"
                      data-testid="watch-tls-review-btn"
                      onClick={() => setTlsModalOpen(true)}
                    >
                      Review Cert…
                    </button>
                  </div>
                </div>
              )}

              {focusedMode === 'watch' &&
                evaluatePaneAttention(focusedSession, []).needsInput && (
                <div
                  className="ft-focused-banner ft-focused-banner-needs-human"
                  role="status"
                  data-testid="watch-needs-human-banner"
                >
                  <div className="ft-focused-banner-text">
                    <strong>Needs Input</strong>
                    {focusedSession.needsHumanMessage
                      ? `: ${focusedSession.needsHumanMessage}`
                      : ': Click Take Over to interact with this pane.'}
                  </div>
                  <button
                    type="button"
                    className="ft-btn ft-btn-sm ft-btn-amber"
                    disabled={focusedPrivacyMasked}
                    data-testid="watch-banner-takeover-btn"
                    onClick={() =>
                      void handleAcquireTakeover(
                        focusedTarget.nodeId,
                        focusedTarget.sessionId,
                      ).catch(() => undefined)
                    }
                  >
                    Take Over
                  </button>
                </div>
              )}

              <div className="ft-crystal-stage">
                <TakeoverCanvas
                  nodeId={focusedTarget.nodeId}
                  sessionId={focusedTarget.sessionId}
                  mode={focusedMode}
                  privacyMasked={focusedPrivacyMasked}
                  viewport={activeTakeover?.viewport ?? DEFAULT_WATCH_VIEWPORT}
                  cursor={focusedMode === 'takeover' ? takeoverCursor : 'default'}
                  supportsTabs={supportsTabs}
                  selectOpened={focusedMode === 'takeover' ? activeSelect : null}
                  fileChooserOpened={focusedMode === 'takeover' ? activeFileChooser : null}
                  agentPointer={focusedKey ? (agentPointers[focusedKey] ?? null) : null}
                  activeTabId={focusedSession.activeTabId}
                  sessionState={focusedSession.state}
                  showAgentCursor={showAgentCursor}
                  shellRef={canvasShellRef}
                  releaseInputsRef={releaseTakeoverInputsRef}
                  frameBus={frameBus}
                  onMouseInput={handleTakeoverMouseInput}
                  onKeyInput={handleTakeoverKeyInput}
                  onInsertText={handleTakeoverInsertText}
                  onSelectChoose={handleTakeoverSelectChoose}
                  onDismissSelect={handleDismissSelect}
                  onDismissFileChooser={handleDismissFileChooser}
                />

                <ActivityDrawer
                  open={drawerOpen}
                  events={snapshot.activity}
                  nodes={snapshot.nodes}
                  focusedNode={focusedNode}
                  focusedSession={focusedSession}
                  focusedMode={focusedMode}
                  pendingTls={orderedPendingTls}
                  onClose={() => setDrawerOpen(false)}
                  onOpenTlsPins={() => setTlsModalOpen(true)}
                  onOpenNodeManager={() => setNodeManagerOpen(true)}
                  onDecideTls={handleDecideTls}
                  onAutoPairKeeper={handleKeeperAutoPair}
                />
              </div>
            </>
          ) : (
            <SessionGrid
              nodes={snapshot.nodes}
              density={density}
              selectedNodeId={selectedNodeId}
              statusFilter={statusFilter}
              searchQuery={searchQuery}
              pinnedKeys={pinnedKeys}
              agentPointers={agentPointers}
              frameBus={frameBus}
              onTogglePin={handleTogglePin}
              onOpenSession={(nodeId) => void handleOpenSession(nodeId)}
              onOpenNodeManager={() => setNodeManagerOpen(true)}
              onClearFilters={() => {
                setSelectedNodeId('all');
                setStatusFilter('all');
                setSearchQuery('');
              }}
              onWatch={handleWatchSession}
              onTakeover={(nodeId, sessionId) =>
                void handleAcquireTakeover(nodeId, sessionId).catch(() => undefined)
              }
              onApproveTls={handleQuickApproveTls}
              onPause={(nodeId, sessionId) => void handlePauseSession(nodeId, sessionId)}
              onResume={(nodeId, sessionId) => void handleResumeSession(nodeId, sessionId)}
              onClose={(nodeId, sessionId) => void handleCloseSession(nodeId, sessionId)}
              onTileVisibilityChange={handleTileVisibilityChange}
            />
          )}
        </main>

        {!isFocusedView && (
          <ActivityDrawer
            open={drawerOpen}
            events={snapshot.activity}
            nodes={snapshot.nodes}
            focusedNode={null}
            focusedSession={null}
            focusedMode={null}
            pendingTls={orderedPendingTls}
            onClose={() => setDrawerOpen(false)}
            onOpenTlsPins={() => setTlsModalOpen(true)}
            onOpenNodeManager={() => setNodeManagerOpen(true)}
            onDecideTls={handleDecideTls}
            onAutoPairKeeper={handleKeeperAutoPair}
          />
        )}
      </div>

      <TlsPinDialog
        open={tlsModalOpen}
        pendingApprovals={orderedPendingTls}
        activePins={allActivePins}
        onClose={() => setTlsModalOpen(false)}
        onDecide={handleDecideTls}
        onRevokePin={handleRevokeTls}
      />

      <NodeManagerModal
        open={nodeManagerOpen}
        nodes={snapshot.nodes}
        configSummary={configSummary}
        onClose={() => setNodeManagerOpen(false)}
        onRefreshNodes={handleRefreshNodes}
        onAddNode={handleAddNode}
        onRemoveNode={handleRemoveNode}
        onApproveDiscoveredNode={handleApproveDiscoveredNode}
        onReconnectNode={handleReconnectNode}
        onKeeperAutoPair={handleKeeperAutoPair}
        onKeeperClear={handleKeeperClear}
        onUpdateAdblockPolicy={handleUpdateAdblockPolicy}
      />

      {activeDialogEntry && (
        <div
          className="ft-modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="remote-js-dialog"
        >
          <div className="ft-modal" style={{ maxWidth: '460px' }}>
            <header className="ft-modal-header">
              <h2>
                [{activeDialogEntry.nodeName}] Browser {activeDialogEntry.dialog.type}
              </h2>
            </header>
            <div className="ft-modal-body">
              <p style={{ margin: 0 }}>{activeDialogEntry.dialog.message}</p>
              {activeDialogEntry.dialog.type === 'prompt' && (
                <input
                  type="text"
                  className="ft-input"
                  value={dialogPromptDraft}
                  placeholder={activeDialogEntry.dialog.defaultPrompt ?? ''}
                  onChange={(e) => setDialogPromptDraft(e.target.value)}
                />
              )}
            </div>
            <footer className="ft-modal-footer">
              <button
                type="button"
                className="ft-btn"
                onClick={() => {
                  void bridge?.handleDialog(
                    activeDialogEntry.nodeId,
                    activeDialogEntry.sessionId,
                    false,
                  );
                  setDialogPromptDraft('');
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ft-btn ft-btn-primary"
                onClick={() => {
                  void bridge?.handleDialog(
                    activeDialogEntry.nodeId,
                    activeDialogEntry.sessionId,
                    true,
                    activeDialogEntry.dialog.type === 'prompt' ? dialogPromptDraft : undefined,
                  );
                  setDialogPromptDraft('');
                }}
              >
                Accept
              </button>
            </footer>
          </div>
        </div>
      )}

      {activeAuth401Entry && (
        <div
          className="ft-modal-backdrop"
          role="dialog"
          aria-modal="true"
          data-testid="remote-auth401-dialog"
        >
          <div className="ft-modal" style={{ maxWidth: '460px' }}>
            <header className="ft-modal-header">
              <h2>[{activeAuth401Entry.nodeName}] HTTP Authentication Required</h2>
            </header>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void bridge?.respondAuth401(
                  activeAuth401Entry.nodeId,
                  activeAuth401Entry.sessionId,
                  auth401Username,
                  auth401Password,
                );
                setAuth401Username('');
                setAuth401Password('');
              }}
            >
              <div className="ft-modal-body">
                <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                  {activeAuth401Entry.auth.host}:{activeAuth401Entry.auth.port} (
                  {activeAuth401Entry.auth.realm || activeAuth401Entry.auth.scheme})
                </p>
                <div className="ft-field">
                  <label htmlFor="auth401-username">Username</label>
                  <input
                    id="auth401-username"
                    className="ft-input"
                    required
                    value={auth401Username}
                    onChange={(e) => setAuth401Username(e.target.value)}
                  />
                </div>
                <div className="ft-field">
                  <label htmlFor="auth401-password">Password</label>
                  <input
                    id="auth401-password"
                    type="password"
                    className="ft-input"
                    required
                    value={auth401Password}
                    onChange={(e) => setAuth401Password(e.target.value)}
                  />
                </div>
              </div>
              <footer className="ft-modal-footer">
                <button
                  type="button"
                  className="ft-btn"
                  onClick={() => {
                    void bridge?.cancelAuth401(
                      activeAuth401Entry.nodeId,
                      activeAuth401Entry.sessionId,
                    );
                    setAuth401Username('');
                    setAuth401Password('');
                  }}
                >
                  Cancel
                </button>
                <button type="submit" className="ft-btn ft-btn-primary">
                  Sign In
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
