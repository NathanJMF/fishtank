import React, { useEffect, useRef, useState } from 'react';
import type { NodeConnectionStatus, NodeStateSnapshot } from '@fishtank/node-client';
import type { GridDensity } from '../../preload/types.js';
import type { SessionStatusFilter } from './SessionGrid.js';
import type { MultiHostPendingTlsApproval } from './TlsPinDialog.js';

export interface AttentionSummaryItem {
  readonly key: string;
  readonly kind: 'tls' | 'needs_human' | 'node_tofu';
  readonly title: string;
  readonly subtitle: string;
  readonly nodeId: string;
  readonly sessionId?: string;
}

export interface NodeBarProps {
  nodes: readonly NodeStateSnapshot[];
  totalSessions: number;
  selectedNodeId: string | 'all';
  density: GridDensity;
  statusFilter: SessionStatusFilter;
  searchQuery: string;
  searchOpen: boolean;
  inspectorOpen: boolean;
  attentionItems: readonly AttentionSummaryItem[];
  pendingTls: readonly MultiHostPendingTlsApproval[];
  canCreateSession: boolean;
  onSelectNode: (nodeId: string | 'all') => void;
  onChangeDensity: (density: GridDensity) => void;
  onChangeStatusFilter: (filter: SessionStatusFilter) => void;
  onChangeSearchQuery: (query: string) => void;
  onSetSearchOpen: (open: boolean) => void;
  onNewPane: () => void;
  onToggleInspector: () => void;
  onAutoPairKeeper: (nodeId: string) => Promise<void> | void;
  onOpenNodeManager: () => void;
  onOpenTlsPins: () => void;
  onJumpToAttention: (item: AttentionSummaryItem) => void;
}

function statusDotClass(status: NodeConnectionStatus): string {
  switch (status) {
    case 'online':
      return 'ft-dot-emerald';
    case 'connecting':
      return 'ft-dot-blue';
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
      return 'Connected';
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
  totalSessions,
  selectedNodeId,
  density,
  statusFilter,
  searchQuery,
  searchOpen,
  inspectorOpen,
  attentionItems,
  pendingTls,
  canCreateSession,
  onSelectNode,
  onChangeDensity,
  onChangeStatusFilter,
  onChangeSearchQuery,
  onSetSearchOpen,
  onNewPane,
  onToggleInspector,
  onAutoPairKeeper,
  onOpenNodeManager,
  onOpenTlsPins,
  onJumpToAttention,
}) => {
  const [pairingNodeId, setPairingNodeId] = useState<string | null>(null);
  const [attentionOpen, setAttentionOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  const attentionWrapRef = useRef<HTMLDivElement | null>(null);

  const pendingApprovalCount = nodes.filter((n) => n.status === 'pending_approval').length;
  const attentionCount = attentionItems.length;
  const activeFilterCount = (statusFilter !== 'all' ? 1 : 0) + (searchQuery.trim() ? 1 : 0);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  useEffect(() => {
    if (attentionCount === 0) {
      setAttentionOpen(false);
    }
  }, [attentionCount]);

  useEffect(() => {
    if (!searchOpen && !attentionOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (searchOpen && searchWrapRef.current && target && !searchWrapRef.current.contains(target)) {
        onSetSearchOpen(false);
      }
      if (
        attentionOpen &&
        attentionWrapRef.current &&
        target &&
        !attentionWrapRef.current.contains(target)
      ) {
        setAttentionOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (searchOpen) {
          onSetSearchOpen(false);
        }
        if (attentionOpen) {
          setAttentionOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [searchOpen, attentionOpen, onSetSearchOpen]);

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
    <header className="ft-topbar" data-testid="top-header-bar">
      {/* Left: Brand Wordmark & Pane Count */}
      <div className="ft-brand">
        <div className="ft-brand-mark" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
            <rect
              x="1.5"
              y="2"
              width="13"
              height="12"
              rx="2.5"
              stroke="#F8FAFC"
              strokeWidth="1.35"
            />
            <line
              x1="8"
              y1="2.5"
              x2="8"
              y2="13.5"
              stroke="rgba(248,250,252,0.5)"
              strokeWidth="1.1"
            />
            <line
              x1="2"
              y1="8"
              x2="14"
              y2="8"
              stroke="rgba(248,250,252,0.5)"
              strokeWidth="1.1"
            />
          </svg>
        </div>
        <h1 className="ft-brand-title">Fishtank</h1>
        <span className="ft-brand-divider" aria-hidden="true" />
        <span className="ft-session-count" data-testid="active-session-count">
          {totalSessions} {totalSessions === 1 ? 'pane' : 'panes'}
        </span>
      </div>

      {/* Center: Minimal Node Filter Pill Strip + Hover Popover Details */}
      <div className="ft-node-strip-wrap">
        <nav className="ft-node-strip" aria-label="Fish Nodes" data-testid="node-bar">
          <button
            type="button"
            className={`ft-node-chip ${selectedNodeId === 'all' ? 'is-active' : ''}`}
            aria-pressed={selectedNodeId === 'all'}
            data-testid="node-pill-all"
            onClick={() => onSelectNode('all')}
          >
            All
          </button>

          {nodes.map((node) => {
            const keeperState = node.nodeInfo?.keeperStatus.state ?? 'unpaired';
            const keeperPaired =
              keeperState === 'paired_ram' || keeperState === 'paired_keychain';
            const adblockTotal =
              node.lastMetrics?.adblockTotalBlocked ??
              node.nodeInfo?.adblock.totalBlocked ??
              0;
            const activeCount = node.sessions.filter((s) => s.state !== 'closed').length;

            return (
              <div key={node.nodeId} className="ft-node-chip-wrap">
                <button
                  type="button"
                  className={`ft-node-chip status-${node.status} ${selectedNodeId === node.nodeId ? 'is-active' : ''}`}
                  data-testid={`node-pill-${node.nodeId}`}
                  aria-pressed={selectedNodeId === node.nodeId}
                  onClick={() =>
                    node.status === 'pending_approval'
                      ? onOpenNodeManager()
                      : onSelectNode(node.nodeId)
                  }
                >
                  <span
                    className={`ft-dot ${statusDotClass(node.status)}`}
                    aria-hidden="true"
                  />
                  <span>{node.name}</span>
                </button>

                {/* Hover / Focus Popover for Keeper, Adblock, and Connection Details */}
                <div
                  className="ft-node-popover"
                  role="region"
                  aria-label={`${node.name} details`}
                  data-testid={`node-popover-${node.nodeId}`}
                >
                  <div className="ft-node-popover-head">
                    <span className="ft-node-popover-name">{node.name}</span>
                    <span className="ft-node-popover-status">
                      <span
                        className={`ft-dot ${statusDotClass(node.status)}`}
                        aria-hidden="true"
                      />
                      {statusLabel(node.status)}
                    </span>
                  </div>
                  <div className="ft-node-popover-url" title={node.url}>
                    {node.url}
                  </div>
                  <div className="ft-node-popover-grid">
                    <div className="ft-node-popover-stat">
                      <span className="ft-node-popover-k">Panes</span>
                      <span className="ft-node-popover-v">{activeCount} active</span>
                    </div>
                    <div className="ft-node-popover-stat">
                      <span className="ft-node-popover-k">Adblock</span>
                      <span
                        className="ft-node-popover-v"
                        data-testid={`node-adblock-${node.nodeId}`}
                      >
                        {adblockTotal} shielded
                      </span>
                    </div>
                    <div className="ft-node-popover-stat">
                      <span className="ft-node-popover-k">Keeper</span>
                      <span className="ft-node-popover-v">
                        {keeperPaired ? 'Paired' : 'Unpaired'}
                      </span>
                    </div>
                    <div className="ft-node-popover-stat">
                      <span className="ft-node-popover-k">LAN TLS</span>
                      <span className="ft-node-popover-v">
                        {node.tlsPins.length} {node.tlsPins.length === 1 ? 'pin' : 'pins'}
                      </span>
                    </div>
                  </div>
                  <div className="ft-node-popover-actions">
                    {node.status === 'online' && !keeperPaired ? (
                      <button
                        type="button"
                        className="ft-btn ft-btn-sm ft-btn-primary"
                        disabled={pairingNodeId === node.nodeId}
                        data-testid={`node-autopair-${node.nodeId}`}
                        onClick={(e) => void handleAutoPair(e, node.nodeId)}
                      >
                        {pairingNodeId === node.nodeId ? 'Pairing…' : 'Auto-Pair Keeper'}
                      </button>
                    ) : (
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {node.status === 'online'
                          ? `Keeper (${node.nodeInfo?.keeperStatus.consumerId ?? 'fish'})`
                          : node.lastError ?? statusLabel(node.status)}
                      </span>
                    )}
                    <button
                      type="button"
                      className="ft-btn ft-btn-sm ft-btn-ghost"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenNodeManager();
                      }}
                    >
                      Configure
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          <button
            type="button"
            className={`ft-node-add-chip ${pendingApprovalCount > 0 ? 'has-pending' : ''}`}
            data-testid="open-node-manager-btn"
            aria-label="Manage Fish Nodes"
            title={
              pendingApprovalCount > 0
                ? `${pendingApprovalCount} discovered node(s) waiting for approval`
                : 'Manage Fish Nodes'
            }
            onClick={onOpenNodeManager}
          >
            {pendingApprovalCount > 0 ? `+ ${pendingApprovalCount}` : '+'}
          </button>
        </nav>
      </div>

      {/* Right: Conditional Attention Pill + Cmd-K Search + Density + New Pane + Inspector */}
      <div className="ft-header-right">
        {attentionCount > 0 && (
          <div className="ft-attention-wrap" ref={attentionWrapRef}>
            <button
              type="button"
              className="ft-attention-pill"
              data-testid="attention-pill"
              aria-expanded={attentionOpen}
              onClick={() => setAttentionOpen((prev) => !prev)}
            >
              <span className="ft-dot ft-dot-amber" aria-hidden="true" />
              {attentionCount === 1 ? '1 needs attention' : `${attentionCount} need attention`}
            </button>

            {attentionOpen && (
              <div
                className="ft-attention-popover"
                role="dialog"
                aria-label="Panes needing attention"
                data-testid="attention-popover"
              >
                {attentionItems.map((item) => (
                  <div key={item.key} className="ft-attention-item">
                    <div className="ft-attention-item-meta">
                      <span className="ft-attention-item-title">{item.title}</span>
                      <span className="ft-attention-item-sub">{item.subtitle}</span>
                    </div>
                    <button
                      type="button"
                      className="ft-btn ft-btn-sm ft-btn-amber"
                      onClick={() => {
                        setAttentionOpen(false);
                        onJumpToAttention(item);
                      }}
                    >
                      {item.kind === 'tls'
                        ? 'Review TLS'
                        : item.kind === 'node_tofu'
                          ? 'Approve'
                          : 'Take Over'}
                    </button>
                  </div>
                ))}

                {pendingTls.length > 0 && (
                  <button
                    type="button"
                    className="ft-btn ft-btn-sm"
                    data-testid="attention-open-tls-btn"
                    onClick={() => {
                      setAttentionOpen(false);
                      onOpenTlsPins();
                    }}
                  >
                    Open LAN TLS Approvals ({pendingTls.length})
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Cmd/Ctrl+K Search Popover */}
        <div className="ft-search-wrap" ref={searchWrapRef}>
          <button
            type="button"
            className={`ft-search-pill ${searchOpen || activeFilterCount > 0 ? 'is-active' : ''}`}
            aria-label="Search and filter panes"
            aria-expanded={searchOpen}
            data-testid="search-popover-trigger"
            onClick={() => onSetSearchOpen(!searchOpen)}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M10.8 10.8L14 14"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            {searchQuery.trim() ? (
              <span style={{ maxWidth: '84px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {searchQuery.trim()}
              </span>
            ) : (
              <span className="ft-kbd">⌘K</span>
            )}
          </button>

          {searchOpen && (
            <div
              className="ft-search-popover"
              role="dialog"
              aria-label="Search panes"
              data-testid="search-popover"
            >
              <div className="ft-search-input-row">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
                  <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.4" />
                  <path
                    d="M10.8 10.8L14 14"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
                <input
                  ref={searchInputRef}
                  type="search"
                  className="ft-search-input"
                  aria-label="Search sessions"
                  placeholder="Search title, URL, tab, or node…"
                  value={searchQuery}
                  onChange={(e) => onChangeSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="ft-drawer-close"
                    aria-label="Clear search"
                    onClick={() => onChangeSearchQuery('')}
                  >
                    ✕
                  </button>
                )}
              </div>

              <div className="ft-filter-chips" role="group" aria-label="Filter panes by state">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'needs_human', label: 'Needs Input' },
                    { id: 'active', label: 'Active' },
                    { id: 'paused', label: 'Paused' },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    className={`ft-filter-chip ${statusFilter === chip.id ? 'is-active' : ''}`}
                    aria-pressed={statusFilter === chip.id}
                    onClick={() => onChangeStatusFilter(chip.id)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <div className="ft-search-quick-actions">
                <button
                  type="button"
                  className="ft-btn ft-btn-sm ft-btn-ghost"
                  onClick={() => {
                    onSetSearchOpen(false);
                    onOpenTlsPins();
                  }}
                >
                  LAN TLS Pins{pendingTls.length > 0 ? ` (${pendingTls.length})` : ''}
                </button>
                <button
                  type="button"
                  className="ft-btn ft-btn-sm ft-btn-ghost"
                  onClick={() => {
                    onSetSearchOpen(false);
                    onOpenNodeManager();
                  }}
                >
                  Manage Nodes
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Layout Density Switcher (2-col, 3-col default, 4-col) */}
        <div className="ft-seg-density" role="group" aria-label="Grid density">
          <button
            type="button"
            className={`ft-seg-btn ${density === '2x2' ? 'is-active' : ''}`}
            aria-label="2 columns"
            aria-pressed={density === '2x2'}
            title="2 columns"
            data-testid="density-btn-2x2"
            onClick={() => onChangeDensity('2x2')}
          >
            <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <rect x="1.5" y="1.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
              <rect x="8" y="1.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
              <rect x="1.5" y="8" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
              <rect x="8" y="8" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>

          <button
            type="button"
            className={`ft-seg-btn ${density === '3x2' || density === '3x3' ? 'is-active' : ''}`}
            aria-label="3 columns"
            aria-pressed={density === '3x2' || density === '3x3'}
            title="3 columns (Default)"
            data-testid="density-btn-3x2"
            onClick={() => onChangeDensity('3x2')}
          >
            <svg width="13" height="12" viewBox="0 0 15 14" fill="none" aria-hidden="true">
              <rect x="1.2" y="2" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
              <rect x="5.8" y="2" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
              <rect x="10.4" y="2" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
              <rect x="1.2" y="7.8" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
              <rect x="5.8" y="7.8" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
              <rect x="10.4" y="7.8" width="3.4" height="4.2" rx="0.8" fill="currentColor" />
            </svg>
          </button>

          <button
            type="button"
            className={`ft-seg-btn ${density === '4x3' ? 'is-active' : ''}`}
            aria-label="4 columns"
            aria-pressed={density === '4x3'}
            title="4 columns"
            data-testid="density-btn-4x3"
            onClick={() => onChangeDensity('4x3')}
          >
            <svg width="13" height="12" viewBox="0 0 16 14" fill="none" aria-hidden="true">
              <rect x="1" y="2" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="4.8" y="2" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="8.6" y="2" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="12.4" y="2" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="1" y="7.8" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="4.8" y="7.8" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="8.6" y="7.8" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
              <rect x="12.4" y="7.8" width="2.6" height="4.2" rx="0.6" fill="currentColor" />
            </svg>
          </button>
        </div>

        {/* New Browser Pane Button */}
        <button
          type="button"
          className="ft-icon-pill"
          aria-label="New browser pane"
          title="New browser pane"
          disabled={!canCreateSession}
          data-testid="new-session-btn"
          onClick={onNewPane}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M8 3.2V12.8M3.2 8H12.8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>

        {/* Collapsible Inspector & Activity Toggle (i) */}
        <button
          type="button"
          className={`ft-icon-pill ${inspectorOpen ? 'is-active' : ''}`}
          aria-label="Toggle Inspector"
          aria-pressed={inspectorOpen}
          title="Inspector & Activity (i)"
          data-testid="toggle-activity-btn"
          onClick={onToggleInspector}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="5.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M8 7.2V11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
          </svg>
        </button>
      </div>
    </header>
  );
};
