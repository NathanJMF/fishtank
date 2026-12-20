import React, { useMemo } from 'react';
import type { PendingTlsApproval } from '@fish/protocol';
import type { NodeStateSnapshot } from '@fishtank/node-client';
import type { GridDensity } from '../../preload/types.js';
import type { AgentPointerStateEntry } from '../agent-pointer-state.js';
import { makeTileKey, type FrameBus } from '../frame-bus.js';
import {
  comparePaneTiles,
  evaluatePaneAttention,
  type SortablePaneTile,
} from '../pane-sorting.js';
import { SessionTile } from './SessionTile.js';

export type SessionStatusFilter = 'all' | 'needs_human' | 'active' | 'paused';

export interface SessionGridProps {
  nodes: readonly NodeStateSnapshot[];
  density: GridDensity;
  selectedNodeId: string | 'all';
  statusFilter: SessionStatusFilter;
  searchQuery: string;
  pinnedKeys: ReadonlySet<string>;
  agentPointers?: Readonly<Record<string, AgentPointerStateEntry>>;
  showAgentCursor?: boolean;
  frameBus: FrameBus;
  onTogglePin: (tileKey: string) => void;
  onOpenSession: (nodeId: string) => void;
  onOpenNodeManager: () => void;
  onClearFilters: () => void;
  onWatch: (nodeId: string, sessionId: string) => void;
  onTakeover: (nodeId: string, sessionId: string) => void;
  onApproveTls: (nodeId: string, approval: PendingTlsApproval) => void;
  onPause: (nodeId: string, sessionId: string) => void;
  onResume: (nodeId: string, sessionId: string) => void;
  onClose: (nodeId: string, sessionId: string) => void;
  onTileVisibilityChange: (tileKey: string, visible: boolean) => void;
}

export const SessionGrid: React.FC<SessionGridProps> = ({
  nodes,
  density,
  selectedNodeId,
  statusFilter,
  searchQuery,
  pinnedKeys,
  agentPointers,
  showAgentCursor = true,
  frameBus,
  onTogglePin,
  onOpenSession,
  onOpenNodeManager,
  onClearFilters,
  onWatch,
  onTakeover,
  onApproveTls,
  onPause,
  onResume,
  onClose,
  onTileVisibilityChange,
}) => {
  const allTiles = useMemo<SortablePaneTile[]>(() => {
    const out: SortablePaneTile[] = [];
    for (const node of nodes) {
      for (const session of node.sessions) {
        if (session.state === 'closed') {
          continue;
        }
        const tileKey = makeTileKey(node.nodeId, session.sessionId);
        const masked = Boolean(node.privacyMaskedSessions[session.sessionId]?.active);
        const sessionPendingTls = node.pendingTls.filter(
          (approval) => approval.sessionId === session.sessionId,
        );
        const attention = evaluatePaneAttention(session, sessionPendingTls);
        out.push({
          tileKey,
          nodeId: node.nodeId,
          nodeName: node.name,
          session,
          privacyMasked: masked,
          pendingTls: sessionPendingTls,
          attention,
        });
      }
    }
    return out;
  }, [nodes]);

  const filteredAndSortedTiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const filtered = allTiles.filter((tile) => {
      if (selectedNodeId !== 'all' && tile.nodeId !== selectedNodeId) {
        return false;
      }
      if (statusFilter === 'needs_human' && !tile.attention.needsInput) {
        return false;
      }
      if (
        statusFilter === 'active' &&
        tile.session.state !== 'working' &&
        tile.session.state !== 'keeper_fill' &&
        tile.session.state !== 'human_control'
      ) {
        return false;
      }
      if (statusFilter === 'paused' && tile.session.state !== 'paused') {
        return false;
      }
      if (q.length > 0) {
        const tabTerms = (tile.session.tabs ?? []).flatMap((tab) => [tab.title, tab.url]);
        const haystack = [
          tile.session.title,
          tile.session.url,
          tile.session.label ?? '',
          tile.session.sessionId,
          tile.nodeName,
          tile.nodeId,
          ...tabTerms,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) {
          return false;
        }
      }
      return true;
    });

    return filtered.sort((a, b) => comparePaneTiles(a, b, pinnedKeys));
  }, [allTiles, selectedNodeId, statusFilter, searchQuery, pinnedKeys]);

  const onlineNodes = useMemo(
    () => nodes.filter((n) => n.status === 'online'),
    [nodes],
  );

  const defaultTargetNodeId = useMemo(() => {
    if (selectedNodeId !== 'all' && onlineNodes.some((n) => n.nodeId === selectedNodeId)) {
      return selectedNodeId;
    }
    return onlineNodes[0]?.nodeId ?? null;
  }, [selectedNodeId, onlineNodes]);

  const hasActiveFilters =
    selectedNodeId !== 'all' || statusFilter !== 'all' || searchQuery.trim().length > 0;

  return (
    <section className="ft-grid-section" aria-label="Browser Session Grid">
      <div className="ft-grid-scroll">
        {filteredAndSortedTiles.length === 0 ? (
          <div className="ft-empty-state" data-testid="empty-session-grid">
            <div className="ft-empty-card">
              <div className="ft-empty-icon" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 16 16" fill="none">
                  <rect
                    x="1.5"
                    y="2"
                    width="13"
                    height="12"
                    rx="2.5"
                    stroke="currentColor"
                    strokeWidth="1.25"
                  />
                  <line
                    x1="8"
                    y1="2.5"
                    x2="8"
                    y2="13.5"
                    stroke="rgba(248,250,252,0.45)"
                    strokeWidth="1.05"
                  />
                  <line
                    x1="2"
                    y1="8"
                    x2="14"
                    y2="8"
                    stroke="rgba(248,250,252,0.45)"
                    strokeWidth="1.05"
                  />
                </svg>
              </div>

              <h2>
                {hasActiveFilters && allTiles.length > 0
                  ? 'No panes match your filter'
                  : onlineNodes.length > 0
                    ? 'Standing by'
                    : 'No Fish nodes connected'}
              </h2>

              <p>
                {hasActiveFilters && allTiles.length > 0
                  ? 'Clear the active filter or search query to view all running browser panes.'
                  : onlineNodes.length > 0
                    ? 'Live agent browsers appear here automatically. Open a new pane whenever you want to drive one directly.'
                    : 'Connect a local or remote Fish node to monitor live agent browsers in real time.'}
              </p>

              {nodes.length > 0 && (
                <div className="ft-empty-nodes" aria-label="Connected Fish nodes">
                  {nodes.map((node) => (
                    <span key={node.nodeId} className="ft-empty-node-pill">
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
                  ))}
                </div>
              )}

              <div className="ft-empty-actions">
                {hasActiveFilters && allTiles.length > 0 ? (
                  <button
                    type="button"
                    className="ft-btn"
                    data-testid="empty-clear-filters-btn"
                    onClick={onClearFilters}
                  >
                    Clear Filters
                  </button>
                ) : defaultTargetNodeId ? (
                  <button
                    type="button"
                    className="ft-btn ft-btn-primary"
                    data-testid="empty-new-pane-btn"
                    onClick={() => onOpenSession(defaultTargetNodeId)}
                  >
                    New Browser Pane
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ft-btn ft-btn-primary"
                    data-testid="empty-connect-node-btn"
                    onClick={onOpenNodeManager}
                  >
                    Connect Fish Node
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            className={`ft-grid density-${density}`}
            data-testid="session-grid"
            data-density={density}
          >
            {filteredAndSortedTiles.map((tile) => (
              <SessionTile
                key={tile.tileKey}
                nodeId={tile.nodeId}
                nodeName={tile.nodeName}
                session={tile.session}
                privacyMasked={tile.privacyMasked}
                pinned={pinnedKeys.has(tile.tileKey)}
                attention={tile.attention}
                agentPointer={agentPointers?.[tile.tileKey] ?? null}
                showAgentCursor={showAgentCursor}
                frameBus={frameBus}
                onTogglePin={onTogglePin}
                onWatch={onWatch}
                onTakeover={onTakeover}
                onApproveTls={onApproveTls}
                onPause={onPause}
                onResume={onResume}
                onClose={onClose}
                onVisibilityChange={onTileVisibilityChange}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
