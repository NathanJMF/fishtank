import React, { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@fish/protocol';
import { makeTileKey, type FrameBus } from '../frame-bus.js';

export interface SessionTileProps {
  nodeId: string;
  nodeName: string;
  session: SessionSummary;
  privacyMasked: boolean;
  pinned: boolean;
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
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hasFrame, setHasFrame] = useState(false);

  const tileKey = makeTileKey(nodeId, session.sessionId);
  const isMasked = privacyMasked || session.state === 'keeper_fill';

  // Bind imperative canvas directly to FrameBus (zero React state churn per frame).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    return frameBus.subscribe(tileKey, {
      canvas,
      onFrameRendered: () => {
        setHasFrame(true);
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
