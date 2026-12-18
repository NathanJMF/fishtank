import React, { useMemo, useState } from 'react';
import type { HubActivityEvent, NodeStateSnapshot } from '@fishtank/node-client';

export interface ActivityDrawerProps {
  open: boolean;
  events: readonly HubActivityEvent[];
  nodes: readonly NodeStateSnapshot[];
  onClose: () => void;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export const ActivityDrawer: React.FC<ActivityDrawerProps> = ({
  open,
  events,
  nodes,
  onClose,
}) => {
  const [nodeFilter, setNodeFilter] = useState<string>('all');
  const [kindFilter, setKindFilter] = useState<string>('all');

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
      if (nodeFilter !== 'all' && evt.nodeId !== nodeFilter) {
        return false;
      }
      if (kindFilter !== 'all' && evt.kind !== kindFilter) {
        return false;
      }
      return true;
    });
  }, [events, nodeFilter, kindFilter]);

  if (!open) {
    return null;
  }

  return (
    <aside
      className="ft-drawer"
      aria-label="Multi-Host Activity Stream"
      data-testid="activity-drawer"
    >
      <header className="ft-drawer-header">
        <h2 style={{ margin: 0, fontSize: '13.5px', fontWeight: 700 }}>Activity Stream</h2>
        <button
          type="button"
          className="ft-btn ft-btn-ghost"
          aria-label="Close Activity Drawer"
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      <div className="ft-drawer-filter">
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

        <select
          className="ft-select"
          aria-label="Filter activity by kind"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value)}
        >
          <option value="all">All Event Kinds</option>
          {distinctKinds.map((kind) => (
            <option key={kind} value={kind}>
              {kind}
            </option>
          ))}
        </select>
      </div>

      <div className="ft-drawer-list">
        {filtered.length === 0 ? (
          <p style={{ margin: '12px 0', color: 'var(--text-muted)', textAlign: 'center' }}>
            No activity events recorded yet.
          </p>
        ) : (
          filtered.map((evt) => (
            <div key={`${evt.nodeId}:${evt.id}`} className="ft-activity-item">
              <div className="ft-activity-top">
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="ft-mini-chip ft-mini-chip-node">
                    {nodeNames.get(evt.nodeId) ?? evt.nodeId}
                  </span>
                  <span className={`ft-activity-kind kind-${evt.kind}`}>{evt.kind}</span>
                </div>
                <span>
                  {evt.sessionId} · {formatTime(evt.timestamp)}
                </span>
              </div>
              <div className="ft-activity-summary">{evt.summary}</div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
