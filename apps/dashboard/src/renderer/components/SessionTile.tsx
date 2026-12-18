import React, { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@fish/protocol';
import type { AgentPointerStateEntry } from '../agent-pointer-state.js';
import { makeTileKey, type FrameBus } from '../frame-bus.js';
import { AgentCursorOverlay } from './AgentCursorOverlay.js';

export interface SessionTileProps {
  nodeId: string;
  nodeName: string;
  session: SessionSummary;
  privacyMasked: boolean;
  pinned: boolean;
  agentPointer?: AgentPointerStateEntry | null;
  showAgentCursor?: boolean;
  frameBus: FrameBus;
  onTogglePin: (tileKey: string) => void;
  onWatch: (nodeId: string, sessionId: string) => void;
  onTakeover: (nodeId: string, sessionId: string) => void;
  onPause: (nodeId: string, sessionId: string) => void;
  onResume: (nodeId: string, sessionId: string) => void;
  onClose: (nodeId: string, sessionId: string) => void;
  onVisibilityChange?: (tileKey: string, visible: boolean) => void;
}

function stateLabel(state: SessionSummary['state']): string {
  switch (state) {
    case 'working':
      return 'Working';
    case 'keeper_fill':
      return 'Keeper Fill';
    case 'needs_human':
      return 'Needs Human';
    case 'human_control':
      return 'Human Control';
    case 'paused':
      return 'Paused';
    case 'closed':
      return 'Closed';
    case 'idle':
    default:
      return 'Idle';
  }
}

export const SessionTile: React.FC<SessionTileProps> = ({
  nodeId,
  nodeName,
  session,
  privacyMasked,
  pinned,
  agentPointer = null,
  showAgentCursor = true,
  frameBus,
  onTogglePin,
  onWatch,
  onTakeover,
  onPause,
  onResume,
  onClose,
  onVisibilityChange,
}) => {
  const tileRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 480,
    height: 300,
  });
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null);

  const tileKey = makeTileKey(nodeId, session.sessionId);
  const isMasked = privacyMasked || session.state === 'keeper_fill';

  // Track rendered tile viewport size so object-contain cursor mapping stays pixel-accurate at any tile size.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) {
      return;
    }

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize((prev) =>
          prev.width === rect.width && prev.height === rect.height
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };

    updateSize();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateSize);
      observer.observe(el);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  // Bind imperative canvas directly to FrameBus (zero React state churn per frame).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    return frameBus.subscribe(tileKey, {
      canvas,
      onFrameRendered: (frame) => {
        setHasFrame(true);
        const nextW = canvas.width > 0 ? canvas.width : frame.width;
        const nextH = canvas.height > 0 ? canvas.height : frame.height;
        if (nextW > 0 && nextH > 0) {
          setFrameSize((prev) =>
            prev && prev.width === nextW && prev.height === nextH
              ? prev
              : { width: nextW, height: nextH },
          );
        }
      },
    });
  }, [frameBus, tileKey]);

  // Clear cached frame immediately when entering privacy shield.
  useEffect(() => {
    if (isMasked) {
      frameBus.clearSession(tileKey);
    }
  }, [frameBus, isMasked, tileKey]);

  // Report tile visibility for declarative MultiNodeHub subscription reconciliation.
  useEffect(() => {
    const el = tileRef.current;
    if (!el || !onVisibilityChange) {
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      onVisibilityChange(tileKey, true);
      return () => {
        onVisibilityChange(tileKey, false);
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          onVisibilityChange(tileKey, entry.isIntersecting);
        }
      },
      { threshold: 0.05 },
    );

    observer.observe(el);
    return () => {
      observer.disconnect();
      onVisibilityChange(tileKey, false);
    };
  }, [tileKey, onVisibilityChange]);

  const blockedCount = session.adblockBlockedCount ?? 0;
  const tabs = session.tabs ?? [];
  const canPauseOrResume =
    session.state !== 'keeper_fill' &&
    session.state !== 'human_control' &&
    session.state !== 'closed';

  return (
    <article
      ref={tileRef}
      className={`ft-tile state-${session.state} ${pinned ? 'is-pinned' : ''}`}
      data-testid={`session-tile-${tileKey}`}
      data-tile-key={tileKey}
      onClick={() => onWatch(nodeId, session.sessionId)}
    >
      <header className="ft-tile-header">
        <div className="ft-tile-meta">
          <div className="ft-tile-title-row">
            <span className="ft-mini-chip ft-mini-chip-node" title={`Node ID: ${nodeId}`}>
              {nodeName}
            </span>
            <span className="ft-tile-title" title={session.title || session.sessionId}>
              {session.title || session.label || session.sessionId}
            </span>
          </div>
          <span className="ft-tile-url" title={session.url || 'about:blank'}>
            {session.url || 'about:blank'}
          </span>
        </div>

        <span
          className={`ft-badge ft-badge-${session.state}`}
          data-testid={`tile-status-${tileKey}`}
        >
          {stateLabel(session.state)}
        </span>
      </header>

      <div
        ref={viewportRef}
        className="ft-tile-viewport"
        role="button"
        tabIndex={0}
        aria-label={`Watch ${session.title || session.sessionId} on ${nodeName}`}
        data-testid={`tile-viewport-${tileKey}`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onWatch(nodeId, session.sessionId);
          }
        }}
      >
        <canvas
          ref={canvasRef}
          className="ft-tile-canvas"
          width={480}
          height={300}
          data-testid={`tile-canvas-${tileKey}`}
        />

        <AgentCursorOverlay
          entry={agentPointer}
          variant="tile"
          containerWidth={viewportSize.width}
          containerHeight={viewportSize.height}
          contentWidth={frameSize?.width}
          contentHeight={frameSize?.height}
          activeTabId={session.activeTabId}
          hidden={!showAgentCursor || session.state === 'paused' || session.state === 'closed'}
          privacyMasked={isMasked}
          humanControl={session.state === 'human_control'}
          testIdPrefix={`tile-agent-cursor-${tileKey}`}
        />

        {!hasFrame && !isMasked && (
          <div className="ft-tile-placeholder">
            <span>Awaiting live frame…</span>
          </div>
        )}

        {isMasked && (
          <div className="ft-privacy-veil" data-testid={`privacy-shield-${tileKey}`}>
            <strong>Privacy Shield Active</strong>
            <span style={{ fontSize: '11px', color: '#d8b4fe' }}>
              Keeper zero-leak credential injection in progress
            </span>
          </div>
        )}
      </div>

      {session.state === 'needs_human' && (
        <div className="ft-needs-human-banner" data-testid={`needs-human-banner-${tileKey}`}>
          <span>
            {session.needsHumanReason ? `[${session.needsHumanReason}] ` : ''}
            {session.needsHumanMessage || 'Human intervention requested'}
          </span>
        </div>
      )}

      {session.state === 'paused' && session.pauseReason && (
        <div
          style={{
            padding: '5px 10px',
            fontSize: '11px',
            color: '#cbd5e1',
            background: 'rgba(51, 65, 85, 0.35)',
            borderTop: '1px solid rgba(148, 163, 184, 0.25)',
          }}
        >
          Paused: {session.pauseReason}
        </div>
      )}

      <footer className="ft-tile-footer">
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {tabs.length > 1 && (
            <span
              className="ft-mini-chip ft-mini-chip-tabs"
              data-testid="tile-tab-count"
              title={tabs
                .map(
                  (t, idx) =>
                    `${idx + 1}. ${t.title || t.url || 'New Tab'}${t.url ? ` (${t.url})` : ''}`,
                )
                .join('\n')}
            >
              {tabs.length} tabs
            </span>
          )}
          {blockedCount > 0 && (
            <span
              className="ft-mini-chip ft-mini-chip-adblock"
              data-testid={`tile-adblock-${tileKey}`}
              title="Blocked ad/malvertising requests in this session"
            >
              Blocked: {blockedCount}
            </span>
          )}
          {session.pendingDialog && (
            <span className="ft-badge ft-badge-needs_human">Dialog</span>
          )}
          {session.pendingAuth && (
            <span className="ft-badge ft-badge-needs_human">HTTP 401</span>
          )}
        </div>

        <div
          className="ft-tile-actions"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          <button
            type="button"
            className={`ft-btn ft-btn-sm ${pinned ? 'ft-btn-active' : 'ft-btn-ghost'}`}
            aria-pressed={pinned}
            data-testid={`tile-pin-${tileKey}`}
            title={pinned ? 'Unpin tile' : 'Pin tile to top (promotes stream to watch tier)'}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin(tileKey);
            }}
          >
            {pinned ? 'Pinned' : 'Pin'}
          </button>

          {session.state === 'paused' ? (
            <button
              type="button"
              className="ft-btn ft-btn-sm ft-btn-emerald"
              disabled={!canPauseOrResume}
              data-testid={`tile-resume-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                onResume(nodeId, session.sessionId);
              }}
            >
              Resume
            </button>
          ) : (
            <button
              type="button"
              className="ft-btn ft-btn-sm"
              disabled={!canPauseOrResume}
              data-testid={`tile-pause-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                onPause(nodeId, session.sessionId);
              }}
            >
              Pause
            </button>
          )}

          <button
            type="button"
            className="ft-btn ft-btn-sm ft-btn-primary"
            disabled={isMasked}
            data-testid={`tile-takeover-${tileKey}`}
            onClick={(e) => {
              e.stopPropagation();
              onTakeover(nodeId, session.sessionId);
            }}
          >
            Take Over
          </button>

          <button
            type="button"
            className="ft-btn ft-btn-sm ft-btn-danger"
            aria-label={`Close session ${session.sessionId}`}
            data-testid={`tile-close-${tileKey}`}
            onClick={(e) => {
              e.stopPropagation();
              onClose(nodeId, session.sessionId);
            }}
          >
            Close
          </button>
        </div>
      </footer>
    </article>
  );
};
