import React, { useMemo } from 'react';
import type { SessionSummary } from '@fish/protocol';
import type { NodeStateSnapshot } from '@fishtank/node-client';
import type { GridDensity } from '../../preload/types.js';
import type { AgentPointerStateEntry } from '../agent-pointer-state.js';
import { makeTileKey, type FrameBus } from '../frame-bus.js';
import { SessionTile } from './SessionTile.js';

export type SessionStatusFilter = 'all' | 'needs_human' | 'active' | 'paused';

export interface FlattenedSessionTile {
  readonly tileKey: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly session: SessionSummary;
  readonly privacyMasked: boolean;
}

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
  onChangeDensity: (density: GridDensity) => void;
  onChangeStatusFilter: (filter: SessionStatusFilter) => void;
  onChangeSearchQuery: (query: string) => void;
  onTogglePin: (tileKey: string) => void;
  onOpenSession: (nodeId: string) => void;
  onWatch: (nodeId: string, sessionId: string) => void;
  onTakeover: (nodeId: string, sessionId: string) => void;
  onPause: (nodeId: string, sessionId: string) => void;
  onResume: (nodeId: string, sessionId: string) => void;
  onClose: (nodeId: string, sessionId: string) => void;
  onTileVisibilityChange: (tileKey: string, visible: boolean) => void;
}

function statePriority(state: SessionSummary['state']): number {
  switch (state) {
    case 'needs_human':
      return 0;
    case 'human_control':
      return 1;
    case 'keeper_fill':
      return 2;
    case 'working':
      return 3;
    case 'paused':
      return 4;
    case 'idle':
      return 5;
    case 'closed':
    default:
      return 6;
  }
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
  onChangeDensity,
  onChangeStatusFilter,
  onChangeSearchQuery,
  onTogglePin,
  onOpenSession,
  onWatch,
  onTakeover,
  onPause,
  onResume,
  onClose,
  onTileVisibilityChange,
}) => {
  const allTiles = useMemo<FlattenedSessionTile[]>(() => {
    const out: FlattenedSessionTile[] = [];
    for (const node of nodes) {
      for (const session of node.sessions) {
        if (session.state === 'closed') {
          continue;
        }
        const tileKey = makeTileKey(node.nodeId, session.sessionId);
        const masked = Boolean(node.privacyMaskedSessions[session.sessionId]?.active);
        out.push({
          tileKey,
          nodeId: node.nodeId,
          nodeName: node.name,
          session,
          privacyMasked: masked,
        });
      }
    }
    return out;
  }, [nodes]);

  const counts = useMemo(() => {
    let needsHuman = 0;
    let active = 0;
    let paused = 0;
    for (const tile of allTiles) {
      if (selectedNodeId !== 'all' && tile.nodeId !== selectedNodeId) {
        continue;
      }
      if (tile.session.state === 'needs_human') needsHuman += 1;
      if (
        tile.session.state === 'working' ||
        tile.session.state === 'keeper_fill' ||
        tile.session.state === 'human_control'
      ) {
        active += 1;
      }
      if (tile.session.state === 'paused') paused += 1;
    }
    return { needsHuman, active, paused };
  }, [allTiles, selectedNodeId]);

  const filteredAndSortedTiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const filtered = allTiles.filter((tile) => {
      if (selectedNodeId !== 'all' && tile.nodeId !== selectedNodeId) {
        return false;
      }
      if (statusFilter === 'needs_human' && tile.session.state !== 'needs_human') {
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

    return filtered.sort((a, b) => {
      const aPinned = pinnedKeys.has(a.tileKey) ? 0 : 1;
      const bPinned = pinnedKeys.has(b.tileKey) ? 0 : 1;
      if (aPinned !== bPinned) {
        return aPinned - bPinned;
      }
      const pDiff = statePriority(a.session.state) - statePriority(b.session.state);
      if (pDiff !== 0) {
        return pDiff;
      }
      return a.tileKey.localeCompare(b.tileKey);
    });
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

  return (
    <section
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      aria-label="Browser Session Grid"
    >
      <div className="ft-filter-bar">
        <div className="ft-filter-group" role="group" aria-label="Filter sessions by state">
          {(
            [
              { id: 'all', label: 'All' },
              {
                id: 'needs_human',
                label: `Needs Human${counts.needsHuman > 0 ? ` (${counts.needsHuman})` : ''}`,
              },
              { id: 'active', label: `Active${counts.active > 0 ? ` (${counts.active})` : ''}` },
              { id: 'paused', label: `Paused${counts.paused > 0 ? ` (${counts.paused})` : ''}` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`ft-filter-tab ${statusFilter === tab.id ? 'is-active' : ''}`}
              aria-pressed={statusFilter === tab.id}
              onClick={() => onChangeStatusFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}

          <input
            type="search"
            className="ft-search-input"
            aria-label="Search sessions"
            placeholder="Search title, URL, label, or node…"
            value={searchQuery}
            onChange={(e) => onChangeSearchQuery(e.target.value)}
          />
        </div>

        <div className="ft-filter-group">
          <div className="ft-density-group" role="group" aria-label="Grid density">
            {(['3x2', '3x3'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={`ft-density-btn ${density === option ? 'is-active' : ''}`}
                aria-pressed={density === option}
                data-testid={`density-btn-${option}`}
                onClick={() => onChangeDensity(option)}
              >
                {option.replace('x', '×')}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="ft-btn ft-btn-primary"
            disabled={!defaultTargetNodeId}
            data-testid="new-session-btn"
            onClick={() => {
              if (defaultTargetNodeId) {
                onOpenSession(defaultTargetNodeId);
              }
            }}
          >
            + New Session
          </button>
        </div>
      </div>

      <div className="ft-grid-scroll">
        {filteredAndSortedTiles.length === 0 ? (
          <div className="ft-empty-state" data-testid="empty-session-grid">
            <h2>No Matching Browser Sessions</h2>
            <p>
              {onlineNodes.length === 0
                ? 'Connect a local or remote Fish node via "+ Nodes" to monitor live agent browsers.'
                : 'Open a new owner browser session or adjust your active node/status filters.'}
            </p>
            {defaultTargetNodeId && (
              <button
                type="button"
                className="ft-btn ft-btn-primary"
                onClick={() => onOpenSession(defaultTargetNodeId)}
              >
                + New Session
              </button>
            )}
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
                agentPointer={agentPointers?.[tile.tileKey] ?? null}
                showAgentCursor={showAgentCursor}
                frameBus={frameBus}
                onTogglePin={onTogglePin}
                onWatch={onWatch}
                onTakeover={onTakeover}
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
