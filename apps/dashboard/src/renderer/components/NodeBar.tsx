import React, { useState } from 'react';
import type { NodeConnectionStatus, NodeStateSnapshot } from '@fishtank/node-client';

export interface NodeBarProps {
  nodes: readonly NodeStateSnapshot[];
  selectedNodeId: string | 'all';
  onSelectNode: (nodeId: string | 'all') => void;
  onAutoPairKeeper: (nodeId: string) => Promise<void> | void;
  onOpenNodeManager: () => void;
}

function statusDotClass(status: NodeConnectionStatus): string {
  switch (status) {
    case 'online':
      return 'ft-dot-emerald';
    case 'connecting':
      return 'ft-dot-cyan';
    case 'degraded':
    case 'pending_approval':
      return 'ft-dot-amber';
    case 'auth_failed':
      return 'ft-dot-rose';
    case 'offline':
    default:
      return 'ft-dot-slate';
  }
}

function statusLabel(status: NodeConnectionStatus): string {
  switch (status) {
    case 'online':
      return 'Online';
    case 'connecting':
      return 'Connecting';
    case 'degraded':
      return 'Degraded';
    case 'pending_approval':
      return 'Pending Approval';
    case 'auth_failed':
      return 'Auth Failed';
    case 'offline':
      return 'Offline';
  }
}

export const NodeBar: React.FC<NodeBarProps> = ({
  nodes,
  selectedNodeId,
  onSelectNode,
  onAutoPairKeeper,
  onOpenNodeManager,
}) => {
  const [pairingNodeId, setPairingNodeId] = useState<string | null>(null);

  const totalSessions = nodes.reduce((acc, n) => acc + n.sessions.length, 0);
  const pendingApprovalCount = nodes.filter((n) => n.status === 'pending_approval').length;

  const handleAutoPair = async (event: React.MouseEvent, nodeId: string) => {
    event.stopPropagation();
    setPairingNodeId(nodeId);
    try {
      await onAutoPairKeeper(nodeId);
    } finally {
      setPairingNodeId(null);
    }
  };

  return (
    <nav className="ft-node-bar" aria-label="Fish Nodes" data-testid="node-bar">
      <div className="ft-node-pills">
        <button
          type="button"
          className={`ft-node-pill ${selectedNodeId === 'all' ? 'is-selected' : ''}`}
          aria-pressed={selectedNodeId === 'all'}
          onClick={() => onSelectNode('all')}
        >
          <span>All Nodes ({nodes.length})</span>
          <span className="ft-node-pill-meta">{totalSessions} sessions</span>
        </button>

        {nodes.map((node) => {
          const keeperState = node.nodeInfo?.keeperStatus.state ?? 'unpaired';
          const keeperPaired =
            keeperState === 'paired_ram' || keeperState === 'paired_keychain';
          const adblockTotal =
            node.lastMetrics?.adblockTotalBlocked ??
            node.nodeInfo?.adblock.totalBlocked ??
            0;

          return (
            <div
              key={node.nodeId}
              className={`ft-node-pill status-${node.status} ${selectedNodeId === node.nodeId ? 'is-selected' : ''}`}
              role="button"
              tabIndex={0}
              data-testid={`node-pill-${node.nodeId}`}
              aria-pressed={selectedNodeId === node.nodeId}
              onClick={() =>
                node.status === 'pending_approval'
                  ? onOpenNodeManager()
                  : onSelectNode(node.nodeId)
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  if (node.status === 'pending_approval') {
                    onOpenNodeManager();
                  } else {
                    onSelectNode(node.nodeId);
                  }
                }
              }}
            >
              <span
                className={`ft-dot ${statusDotClass(node.status)}`}
                title={statusLabel(node.status)}
                aria-hidden="true"
              />
              <span>{node.name}</span>
              <span className="ft-node-pill-meta">
                {node.status === 'pending_approval'
                  ? 'Pending TOFU'
                  : `${node.sessions.length}`}
              </span>

              {node.status === 'online' && (
                <>
                  <span
                    className="ft-mini-chip ft-mini-chip-adblock"
                    title="Blocked ads and malware requests on this Fish node"
                    data-testid={`node-adblock-${node.nodeId}`}
                  >
                    Shield {adblockTotal}
                  </span>

                  {keeperPaired ? (
                    <span
                      className="ft-mini-chip ft-mini-chip-keeper"
                      title={`Keeper paired (${node.nodeInfo?.keeperStatus.consumerId ?? 'fish'})`}
                    >
                      Keeper Paired
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="ft-mini-action"
                      disabled={pairingNodeId === node.nodeId}
                      data-testid={`node-autopair-${node.nodeId}`}
                      onClick={(e) => void handleAutoPair(e, node.nodeId)}
                    >
                      {pairingNodeId === node.nodeId ? 'Pairing…' : 'Auto-Pair Keeper'}
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className={`ft-btn ${pendingApprovalCount > 0 ? 'ft-btn-alert' : ''}`}
        data-testid="open-node-manager-btn"
        onClick={onOpenNodeManager}
      >
        + Nodes{pendingApprovalCount > 0 ? ` (${pendingApprovalCount} Pending)` : ''}
      </button>
    </nav>
  );
};
