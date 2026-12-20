import React, { useEffect, useMemo, useState } from 'react';
import type { SessionSummary, TlsPinDecision } from '@fish/protocol';
import type { HubActivityEvent, NodeStateSnapshot } from '@fishtank/node-client';
import { formatActivityEvent, formatActivityKindLabel } from '../pane-sorting.js';
import type { MultiHostPendingTlsApproval } from './TlsPinDialog.js';

export interface ActivityDrawerProps {
  open: boolean;
  events: readonly HubActivityEvent[];
  nodes: readonly NodeStateSnapshot[];
  focusedNode?: NodeStateSnapshot | null;
  focusedSession?: SessionSummary | null;
  focusedMode?: 'watch' | 'takeover' | null;
  pendingTls?: readonly MultiHostPendingTlsApproval[];
  onClose: () => void;
  onOpenTlsPins?: () => void;
  onOpenNodeManager?: () => void;
  onDecideTls?: (nodeId: string, decision: TlsPinDecision) => Promise<void> | void;
  onAutoPairKeeper?: (nodeId: string) => Promise<void> | void;
}

function truncateSessionId(sessionId: string): string {
  if (sessionId.length <= 14) {
    return sessionId;
  }
  return `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`;
}

export const ActivityDrawer: React.FC<ActivityDrawerProps> = ({
  open,
  events,
  nodes,
  focusedNode = null,
  focusedSession = null,
  focusedMode = null,
  pendingTls = [],
  onClose,
  onOpenTlsPins,
  onOpenNodeManager,
  onDecideTls,
  onAutoPairKeeper,
}) => {
  const [activeTab, setActiveTab] = useState<'activity' | 'details'>('activity');
  const [nodeFilter, setNodeFilter] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Refresh relative timestamps every 30s while the Inspector drawer is open.
  useEffect(() => {
    if (!open) {
      return;
    }
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [open]);

  const nodeNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      map.set(node.nodeId, node.name);
    }
    return map;
  }, [nodes]);

  const distinctKinds = useMemo(() => {
    const set = new Set<string>();
    for (const evt of events) {
      set.add(evt.kind);
    }
    return [...set].sort();
  }, [events]);

  const filtered = useMemo(() => {
    const reversed = [...events].reverse();
    return reversed.filter((evt) => {
      if (focusedNode && focusedSession) {
        if (evt.nodeId !== focusedNode.nodeId) {
          return false;
        }
        if (evt.sessionId && evt.sessionId !== focusedSession.sessionId) {
          return false;
        }
      } else if (nodeFilter !== 'all' && evt.nodeId !== nodeFilter) {
        return false;
      }
      if (kindFilter !== 'all' && evt.kind !== kindFilter) {
        return false;
      }
      return true;
    });
  }, [events, focusedNode, focusedSession, nodeFilter, kindFilter]);

  if (!open) {
    return null;
  }

  const totalOnlineNodes = nodes.filter((n) => n.status === 'online').length;
  const totalActivePanes = nodes.reduce(
    (sum, n) => sum + n.sessions.filter((s) => s.state !== 'closed').length,
    0,
  );
  const totalShielded = nodes.reduce(
    (sum, n) =>
      sum + (n.lastMetrics?.adblockTotalBlocked ?? n.nodeInfo?.adblock.totalBlocked ?? 0),
    0,
  );
  const totalPins = nodes.reduce((sum, n) => sum + n.tlsPins.length, 0);

  const focusedShielded = focusedSession?.adblockBlockedCount ?? 0;
  const focusedStreamLabel =
    focusedMode === 'takeover'
      ? 'Takeover · Live'
      : focusedMode === 'watch'
        ? 'Watch · 15 fps'
        : 'Grid · Auto';

  return (
    <aside
      className={`ft-inspector-drawer ${focusedSession ? 'is-focused' : ''}`}
      aria-label="Inspector and Activity"
      data-testid="activity-drawer"
    >
      <header className="ft-drawer-head">
        <div className="ft-drawer-seg" role="tablist" aria-label="Inspector tabs">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'activity'}
            className={`ft-drawer-seg-item ${activeTab === 'activity' ? 'is-active' : ''}`}
            data-testid="inspector-tab-activity"
            onClick={() => setActiveTab('activity')}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'details'}
            className={`ft-drawer-seg-item ${activeTab === 'details' ? 'is-active' : ''}`}
            data-testid="inspector-tab-details"
            onClick={() => setActiveTab('details')}
          >
            Details{pendingTls.length > 0 ? ` (${pendingTls.length})` : ''}
          </button>
        </div>

        <button
          type="button"
          className="ft-drawer-close"
          aria-label="Close Inspector"
          title="Close Inspector (i)"
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      {activeTab === 'activity' ? (
        <>
          {!focusedSession && (nodes.length > 1 || distinctKinds.length > 1) && (
            <div className="ft-drawer-filter">
              {nodes.length > 1 && (
                <select
                  className="ft-select"
                  aria-label="Filter activity by node"
                  value={nodeFilter}
                  onChange={(e) => setNodeFilter(e.target.value)}
                >
                  <option value="all">All Nodes ({events.length})</option>
                  {nodes.map((node) => (
                    <option key={node.nodeId} value={node.nodeId}>
                      {node.name}
                    </option>
                  ))}
                </select>
              )}

              {distinctKinds.length > 1 && (
                <select
                  className="ft-select"
                  aria-label="Filter activity by kind"
                  value={kindFilter}
                  onChange={(e) => setKindFilter(e.target.value)}
                >
                  <option value="all">All Events</option>
                  {distinctKinds.map((kind) => (
                    <option key={kind} value={kind}>
                      {formatActivityKindLabel(kind).label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          <div className="ft-drawer-timeline" data-testid="inspector-timeline">
            {filtered.length === 0 ? (
              <p
                style={{
                  margin: '16px 0',
                  color: 'var(--text-muted)',
                  textAlign: 'center',
                  fontSize: '12px',
                }}
              >
                No activity recorded yet.
              </p>
            ) : (
              filtered.map((evt) => {
                const formatted = formatActivityEvent(evt, nowMs);
                const nodeName = nodeNames.get(evt.nodeId) ?? evt.nodeId;
                return (
                  <div
                    key={`${evt.nodeId}:${evt.id}`}
                    className="ft-timeline-item"
                    data-testid={`activity-event-${evt.id}`}
                  >
                    <div className="ft-tl-dot-wrap">
                      <span className={`ft-dot ft-dot-${formatted.tone}`} aria-hidden="true" />
                    </div>
                    <div className="ft-tl-body">
                      <div className="ft-tl-kind">{formatted.label}</div>
                      <div className="ft-tl-text">{evt.summary}</div>
                      <div className="ft-tl-time">
                        {formatted.relativeTime}
                        {!focusedSession ? ` · ${nodeName}` : ''}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div className="ft-drawer-details" data-testid="inspector-details">
          {/* LAN TLS Approvals & Pins Management */}
          <section className="ft-drawer-section" aria-label="LAN TLS Management">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="ft-drawer-section-title">LAN TLS Approvals</span>
              {onOpenTlsPins && (
                <button
                  type="button"
                  className="ft-btn ft-btn-sm ft-btn-ghost"
                  data-testid="open-tls-btn"
                  onClick={onOpenTlsPins}
                >
                  Manage Pins ({totalPins})
                </button>
              )}
            </div>

            {pendingTls.length === 0 ? (
              <div className="ft-drawer-card">
                <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                  No pending LAN certificate approvals.
                </span>
              </div>
            ) : (
              pendingTls.map((item) => (
                <div key={`${item.nodeId}:${item.approval.approvalId}`} className="ft-drawer-card">
                  <div style={{ fontSize: '12px', fontWeight: 600, color: '#fde68a' }}>
                    {item.approval.origin}
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                    {item.nodeName} · {item.approval.resolvedPrivateIp}
                  </div>
                  {onDecideTls && (
                    <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                      <button
                        type="button"
                        className="ft-btn ft-btn-sm ft-btn-amber"
                        onClick={() =>
                          void onDecideTls(item.nodeId, {
                            approvalId: item.approval.approvalId,
                            approved: true,
                            scope: 'session',
                          })
                        }
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="ft-btn ft-btn-sm ft-btn-danger"
                        onClick={() =>
                          void onDecideTls(item.nodeId, {
                            approvalId: item.approval.approvalId,
                            approved: false,
                            scope: 'session',
                          })
                        }
                      >
                        Deny
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </section>

          {/* Connected Fish Nodes & Keeper */}
          <section className="ft-drawer-section" aria-label="Connected Fish Nodes">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span className="ft-drawer-section-title">Fish Nodes ({nodes.length})</span>
              {onOpenNodeManager && (
                <button
                  type="button"
                  className="ft-btn ft-btn-sm ft-btn-ghost"
                  onClick={onOpenNodeManager}
                >
                  Configure
                </button>
              )}
            </div>

            {nodes.map((node) => {
              const keeperState = node.nodeInfo?.keeperStatus.state ?? 'unpaired';
              const keeperPaired =
                keeperState === 'paired_ram' || keeperState === 'paired_keychain';
              const shielded =
                node.lastMetrics?.adblockTotalBlocked ?? node.nodeInfo?.adblock.totalBlocked ?? 0;

              return (
                <div key={node.nodeId} className="ft-drawer-card">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600 }}>
                      <span
                        className={`ft-dot ${
                          node.status === 'online'
                            ? 'ft-dot-emerald'
                            : node.status === 'pending_approval' || node.status === 'degraded'
                              ? 'ft-dot-amber'
                              : 'ft-dot-slate'
                        }`}
                        aria-hidden="true"
                      />
                      {node.name}
                    </span>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      {shielded} shielded
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                      Keeper: {keeperPaired ? 'Paired' : 'Unpaired'}
                    </span>
                    {node.status === 'online' && !keeperPaired && onAutoPairKeeper && (
                      <button
                        type="button"
                        className="ft-btn ft-btn-sm ft-btn-primary"
                        onClick={() => void onAutoPairKeeper(node.nodeId)}
                      >
                        Auto-Pair
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        </div>
      )}

      {/* Compact Session Telemetry Footer */}
      <footer className="ft-drawer-meta" data-testid="inspector-telemetry">
        <div className="ft-drawer-meta-title">
          {focusedSession ? 'Session Telemetry' : 'Overview Telemetry'}
        </div>
        {focusedSession && focusedNode ? (
          <div className="ft-meta-grid">
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Node</span>
              <span className="ft-meta-v">
                <span
                  className={`ft-dot ${
                    focusedNode.status === 'online' ? 'ft-dot-emerald' : 'ft-dot-amber'
                  }`}
                  aria-hidden="true"
                />
                {focusedNode.name}
              </span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Stream</span>
              <span className="ft-meta-v">{focusedStreamLabel}</span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Protection</span>
              <span className="ft-meta-v" data-testid="takeover-adblock-count">
                {focusedShielded} shielded · TLS
              </span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Session ID</span>
              <span className="ft-meta-mono" title={focusedSession.sessionId}>
                {truncateSessionId(focusedSession.sessionId)}
              </span>
            </div>
          </div>
        ) : (
          <div className="ft-meta-grid">
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Nodes</span>
              <span className="ft-meta-v">
                <span className="ft-dot ft-dot-emerald" aria-hidden="true" />
                {totalOnlineNodes} / {nodes.length} online
              </span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Active Panes</span>
              <span className="ft-meta-v">{totalActivePanes}</span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">Protection</span>
              <span className="ft-meta-v">{totalShielded} shielded</span>
            </div>
            <div className="ft-meta-cell">
              <span className="ft-meta-k">LAN TLS</span>
              <span className="ft-meta-v">
                {totalPins} {totalPins === 1 ? 'pin' : 'pins'}
                {pendingTls.length > 0 ? ` · ${pendingTls.length} pending` : ''}
              </span>
            </div>
          </div>
        )}
      </footer>
    </aside>
  );
};
