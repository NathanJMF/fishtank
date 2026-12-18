import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdblockPolicyUpdate,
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
import { NodeBar } from './components/NodeBar.js';
import { NodeManagerModal } from './components/NodeManagerModal.js';
import { SessionGrid, type SessionStatusFilter } from './components/SessionGrid.js';
import { TakeoverBar, type BackgroundNeedsHumanItem } from './components/TakeoverBar.js';
import { TakeoverCanvas } from './components/TakeoverCanvas.js';
import { TakeoverTabStrip } from './components/TakeoverTabStrip.js';
import {
  TlsPinDialog,
  type MultiHostLanTlsPin,
  type MultiHostPendingTlsApproval,
} from './components/TlsPinDialog.js';
import { makeTileKey, sharedFrameBus, type FrameBus } from './frame-bus.js';

const EMPTY_SNAPSHOT: GlobalViewSnapshot = {
  nodes: [],
  activity: [],
  activeTakeover: null,
  updatedAt: new Date(0).toISOString(),
};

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

  const [selectedNodeId, setSelectedNodeId] = useState<string | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatusFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [tlsModalOpen, setTlsModalOpen] = useState(false);
  const [nodeManagerOpen, setNodeManagerOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [takeoverCursor, setTakeoverCursor] = useState('default');
  const [activeSelect, setActiveSelect] = useState<TakeoverSelectOpenedPayload | null>(null);
  const [activeFileChooser, setActiveFileChooser] =
    useState<TakeoverFileChooserOpenedPayload | null>(null);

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
        if (alive) setSnapshot(snap);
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
        setSnapshot(nextSnapshot);
      }),
      bridge.onTakeoverCursor((evt) => {
        setTakeoverCursor(evt.cursor.cursor);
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
          void bridge.acquireTakeover(evt.nodeId, evt.sessionId).catch(() => undefined);
        }
      }),
    ];

    return () => {
      alive = false;
      for (const unsub of unsubs) {
        unsub?.();
      }
    };
  }, [bridge, frameBus]);

  const activeTakeover = snapshot.activeTakeover;
  const activeTakeoverKey = activeTakeover
    ? makeTileKey(activeTakeover.nodeId, activeTakeover.sessionId)
    : null;

  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const pendingNewTabFocusRef = useRef<boolean>(false);
  const prepareNewTabFocusRef = useRef<(() => void) | null>(null);

  // Evict cached FrameBus thumbnails/frames on session close, Keeper fill, privacy mask,
  // or session/node disappearance even when SessionGrid is unmounted during takeover.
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
        visibleTileKeys: visibleArr,
        watchedTileKeys: watchedArr,
      })
      .catch(() => undefined);
  }, [bridge, activeTakeoverKey, visibleTileKeys, pinnedKeys]);

  const activeTakeoverNode = useMemo(
    () =>
      activeTakeover
        ? (snapshot.nodes.find((n) => n.nodeId === activeTakeover.nodeId) ?? null)
        : null,
    [snapshot.nodes, activeTakeover],
  );

  const activeTakeoverSession = useMemo(
    () =>
      activeTakeover && activeTakeoverNode
        ? (activeTakeoverNode.sessions.find((s) => s.sessionId === activeTakeover.sessionId) ??
          null)
        : null,
    [activeTakeover, activeTakeoverNode],
  );

  const supportsTabs = Boolean(
    activeTakeoverNode?.nodeInfo?.capabilities.includes('tabs.v1') ||
      (activeTakeoverSession?.tabs && activeTakeoverSession.tabs.length > 0),
  );

  // Clear takeover overlays when takeover ends, switches session, or switches active tab.
  useEffect(() => {
    setActiveSelect(null);
    setActiveFileChooser(null);
    setTakeoverCursor('default');
  }, [activeTakeoverKey, activeTakeoverSession?.activeTabId]);

  const allPendingTls = useMemo<MultiHostPendingTlsApproval[]>(() => {
    const out: MultiHostPendingTlsApproval[] = [];
    for (const node of snapshot.nodes) {
      for (const approval of node.pendingTls) {
        out.push({ nodeId: node.nodeId, nodeName: node.name, approval });
      }
    }
    return out;
  }, [snapshot.nodes]);

  const allActivePins = useMemo<MultiHostLanTlsPin[]>(() => {
    const out: MultiHostLanTlsPin[] = [];
    for (const node of snapshot.nodes) {
      for (const pin of node.tlsPins) {
        out.push({ nodeId: node.nodeId, nodeName: node.name, pin });
      }
    }
    return out;
  }, [snapshot.nodes]);

  const backgroundNeedsHuman = useMemo<BackgroundNeedsHumanItem[]>(() => {
    const out: BackgroundNeedsHumanItem[] = [];
    for (const node of snapshot.nodes) {
      for (const session of node.sessions) {
        if (session.state !== 'needs_human') {
          continue;
        }
        if (
          activeTakeover &&
          node.nodeId === activeTakeover.nodeId &&
          session.sessionId === activeTakeover.sessionId
        ) {
          continue;
        }
        out.push({ nodeId: node.nodeId, nodeName: node.name, session });
      }
    }
    return out;
  }, [snapshot.nodes, activeTakeover]);

  // Surface active JS dialog or HTTP 401 auth prompt on the active takeover session (or first pending).
  const activeDialogEntry = useMemo(() => {
    if (activeTakeover && activeTakeoverSession?.pendingDialog) {
      return {
        nodeId: activeTakeover.nodeId,
        nodeName: activeTakeoverNode?.name ?? activeTakeover.nodeId,
        sessionId: activeTakeoverSession.sessionId,
        dialog: activeTakeoverSession.pendingDialog,
      };
    }
    if (!activeTakeover) {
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
  }, [activeTakeover, activeTakeoverNode, activeTakeoverSession, snapshot.nodes]);

  const activeAuth401Entry = useMemo(() => {
    if (activeTakeover && activeTakeoverSession?.pendingAuth) {
      return {
        nodeId: activeTakeover.nodeId,
        nodeName: activeTakeoverNode?.name ?? activeTakeover.nodeId,
        sessionId: activeTakeoverSession.sessionId,
        auth: activeTakeoverSession.pendingAuth,
      };
    }
    if (!activeTakeover) {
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
  }, [activeTakeover, activeTakeoverNode, activeTakeoverSession, snapshot.nodes]);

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

  const handleAcquireTakeover = useCallback(
    async (nodeId: string, sessionId: string) => {
      if (!bridge) return;
      await bridge.acquireTakeover(nodeId, sessionId);
    },
    [bridge],
  );

  const handleReleaseTakeover = useCallback(
    async (opts?: { humanNote?: string; pause?: boolean }) => {
      if (!bridge) return;
      await bridge.releaseTakeover(opts);
    },
    [bridge],
  );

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

  // Window-level capture keyboard shortcuts for multi-tab Takeover control.
  useEffect(() => {
    if (!activeTakeover || !activeTakeoverSession || !supportsTabs || hasBlockingModal) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const lowerKey = e.key.toLowerCase();
      const primaryMod = e.ctrlKey || e.metaKey;

      // Ctrl/Cmd + T -> New Tab + focus URL bar
      if (primaryMod && !e.altKey && !e.shiftKey && lowerKey === 't') {
        e.preventDefault();
        e.stopPropagation();
        handleTabNew();
        return;
      }

      // Ctrl/Cmd + W -> Close active tab
      if (primaryMod && !e.altKey && !e.shiftKey && lowerKey === 'w') {
        e.preventDefault();
        e.stopPropagation();
        const tabs = activeTakeoverSession.tabs ?? [];
        const activeTabId =
          activeTakeoverSession.activeTabId ?? tabs.find((t) => t.active)?.tabId;
        if (activeTabId) {
          handleTabClose(activeTabId);
        }
        return;
      }

      // Ctrl + Tab / Ctrl + Shift + Tab -> Cycle next / previous tab
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
        const tabs = activeTakeoverSession.tabs ?? [];
        if (tabs.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          if (tabs.length > 1) {
            const currentIdx = Math.max(
              0,
              tabs.findIndex((t) =>
                activeTakeoverSession.activeTabId !== undefined
                  ? t.tabId === activeTakeoverSession.activeTabId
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
    activeTakeover,
    activeTakeoverSession,
    supportsTabs,
    hasBlockingModal,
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

  const totalSessions = snapshot.nodes.reduce(
    (sum, node) => sum + node.sessions.filter((s) => s.state !== 'closed').length,
    0,
  );

  return (
    <div className="ft-shell">
      {activeTakeover && activeTakeoverSession ? (
        <TakeoverBar
          nodeId={activeTakeover.nodeId}
          nodeName={activeTakeoverNode?.name ?? activeTakeover.nodeId}
          session={activeTakeoverSession}
          pendingTlsCount={allPendingTls.length}
          activityOpen={drawerOpen}
          backgroundNeedsHuman={backgroundNeedsHuman}
          urlInputRef={urlInputRef}
          pendingNewTabFocusRef={pendingNewTabFocusRef}
          prepareNewTabFocusRef={prepareNewTabFocusRef}
          onBack={() =>
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'back',
            })
          }
          onForward={() =>
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'forward',
            })
          }
          onReload={() =>
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'reload',
            })
          }
          onNavigateGoto={(url) =>
            void bridge?.sendInputNavigate(activeTakeover.nodeId, activeTakeover.sessionId, {
              action: 'goto',
              url,
            })
          }
          onSwitchToNeedsHuman={(nodeId, sessionId) =>
            void handleAcquireTakeover(nodeId, sessionId)
          }
          onOpenTlsPins={() => setTlsModalOpen(true)}
          onToggleActivity={() => setDrawerOpen((prev) => !prev)}
          onPauseAndRelease={(humanNote) =>
            void handleReleaseTakeover({ humanNote, pause: true })
          }
          onHandback={(humanNote) => void handleReleaseTakeover({ humanNote })}
        />
      ) : (
        <>
          <header className="ft-header">
            <div className="ft-brand">
              <div className="ft-brand-mark" aria-hidden="true">
                FT
              </div>
              <h1 className="ft-brand-title">Fishtank Global View</h1>
              <span className="ft-session-count" data-testid="active-session-count">
                {totalSessions} {totalSessions === 1 ? 'Session' : 'Sessions'}
              </span>
            </div>

            <div className="ft-header-controls">
              <button
                type="button"
                className={`ft-btn ${allPendingTls.length > 0 ? 'ft-btn-alert' : ''}`}
                data-testid="open-tls-btn"
                onClick={() => setTlsModalOpen(true)}
              >
                TLS Pins{allPendingTls.length > 0 ? ` (${allPendingTls.length})` : ''}
              </button>

              <button
                type="button"
                className={`ft-btn ${drawerOpen ? 'ft-btn-active' : ''}`}
                aria-pressed={drawerOpen}
                data-testid="toggle-activity-btn"
                onClick={() => setDrawerOpen((prev) => !prev)}
              >
                Activity
              </button>
            </div>
          </header>

          <NodeBar
            nodes={snapshot.nodes}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
            onAutoPairKeeper={handleKeeperAutoPair}
            onOpenNodeManager={() => setNodeManagerOpen(true)}
          />
        </>
      )}

      <div className="ft-body">
        <main className="ft-main">
          {activeTakeover && activeTakeoverSession ? (
            <>
              {supportsTabs && (
                <TakeoverTabStrip
                  tabs={activeTakeoverSession.tabs ?? []}
                  activeTabId={activeTakeoverSession.activeTabId}
                  onSelectTab={handleTabSwitch}
                  onCloseTab={handleTabClose}
                  onNewTab={handleTabNew}
                />
              )}
              <TakeoverCanvas
                nodeId={activeTakeover.nodeId}
                sessionId={activeTakeover.sessionId}
                viewport={activeTakeover.viewport}
                cursor={takeoverCursor}
                supportsTabs={supportsTabs}
                selectOpened={activeSelect}
                fileChooserOpened={activeFileChooser}
                frameBus={frameBus}
                onMouseInput={(event) =>
                  void bridge?.sendInputMouse(activeTakeover.nodeId, activeTakeover.sessionId, event)
                }
                onKeyInput={(event) =>
                  void bridge?.sendInputKey(activeTakeover.nodeId, activeTakeover.sessionId, event)
                }
                onInsertText={(text) =>
                  void bridge?.sendInputInsertText(
                    activeTakeover.nodeId,
                    activeTakeover.sessionId,
                    text,
                  )
                }
                onSelectChoose={(values) => {
                  setActiveSelect(null);
                  void bridge?.selectChoose(activeTakeover.nodeId, activeTakeover.sessionId, values);
                }}
                onDismissSelect={() => setActiveSelect(null)}
                onDismissFileChooser={() => setActiveFileChooser(null)}
              />
            </>
          ) : (
            <SessionGrid
              nodes={snapshot.nodes}
              density={density}
              selectedNodeId={selectedNodeId}
              statusFilter={statusFilter}
              searchQuery={searchQuery}
              pinnedKeys={pinnedKeys}
              frameBus={frameBus}
              onChangeDensity={handleChangeDensity}
              onChangeStatusFilter={setStatusFilter}
              onChangeSearchQuery={setSearchQuery}
              onTogglePin={handleTogglePin}
              onOpenSession={(nodeId) => void handleOpenSession(nodeId)}
              onTakeover={(nodeId, sessionId) => void handleAcquireTakeover(nodeId, sessionId)}
              onPause={(nodeId, sessionId) => void handlePauseSession(nodeId, sessionId)}
              onResume={(nodeId, sessionId) => void handleResumeSession(nodeId, sessionId)}
              onClose={(nodeId, sessionId) => void handleCloseSession(nodeId, sessionId)}
              onTileVisibilityChange={handleTileVisibilityChange}
            />
          )}
        </main>

        <ActivityDrawer
          open={drawerOpen}
          events={snapshot.activity}
          nodes={snapshot.nodes}
          onClose={() => setDrawerOpen(false)}
        />
      </div>

      <TlsPinDialog
        open={tlsModalOpen}
        pendingApprovals={allPendingTls}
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
