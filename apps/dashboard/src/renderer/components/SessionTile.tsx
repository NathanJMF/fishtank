import React, { useEffect, useRef, useState } from 'react';
import type { PendingTlsApproval, SessionSummary } from '@fish/protocol';
import type { AgentPointerStateEntry } from '../agent-pointer-state.js';
import { makeTileKey, type FrameBus } from '../frame-bus.js';
import {
  extractDisplayDomain,
  getCleanPaneTitle,
  type PaneAttentionInfo,
} from '../pane-sorting.js';
import { AgentCursorOverlay } from './AgentCursorOverlay.js';

export interface SessionTileProps {
  nodeId: string;
  nodeName: string;
  session: SessionSummary;
  privacyMasked: boolean;
  pinned: boolean;
  attention: PaneAttentionInfo;
  agentPointer?: AgentPointerStateEntry | null;
  showAgentCursor?: boolean;
  frameBus: FrameBus;
  onTogglePin: (tileKey: string) => void;
  onWatch: (nodeId: string, sessionId: string) => void;
  onTakeover: (nodeId: string, sessionId: string) => void;
  onApproveTls: (nodeId: string, approval: PendingTlsApproval) => void;
  onPause: (nodeId: string, sessionId: string) => void;
  onResume: (nodeId: string, sessionId: string) => void;
  onClose: (nodeId: string, sessionId: string) => void;
  onVisibilityChange?: (tileKey: string, visible: boolean) => void;
}

function getPaneDotClass(
  state: SessionSummary['state'],
  isMasked: boolean,
  needsInput: boolean,
): string {
  if (needsInput) return 'ft-dot-amber';
  if (isMasked || state === 'keeper_fill') return 'ft-dot-violet';
  if (state === 'human_control') return 'ft-dot-blue';
  if (state === 'paused') return 'ft-dot-slate';
  return 'ft-dot-emerald';
}

export const SessionTile: React.FC<SessionTileProps> = ({
  nodeId,
  nodeName,
  session,
  privacyMasked,
  pinned,
  attention,
  agentPointer = null,
  showAgentCursor = true,
  frameBus,
  onTogglePin,
  onWatch,
  onTakeover,
  onApproveTls,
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
  const isHumanControl = session.state === 'human_control';
  const isAttention = attention.needsInput;

  // Track rendered pane viewport size so object-contain cursor mapping stays pixel-accurate.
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
      onFrameRendered: (frame, decodedSize) => {
        setHasFrame(true);
        const nextW =
          decodedSize.width > 0 ? decodedSize.width : canvas.width > 0 ? canvas.width : frame.width;
        const nextH =
          decodedSize.height > 0
            ? decodedSize.height
            : canvas.height > 0
              ? canvas.height
              : frame.height;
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
      setHasFrame(false);
      frameBus.clearSession(tileKey);
    }
  }, [frameBus, isMasked, tileKey]);

  // Report pane visibility for declarative MultiNodeHub subscription reconciliation.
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

  const tabs = session.tabs ?? [];
  const cleanTitle = getCleanPaneTitle(session);
  const cleanDomain = extractDisplayDomain(session.url);
  const canPauseOrResume =
    session.state !== 'keeper_fill' &&
    session.state !== 'human_control' &&
    session.state !== 'closed';

  const secondaryPillText = isAttention
    ? attention.shortReason
    : isHumanControl
      ? 'In control'
      : session.state === 'paused'
        ? 'Paused'
        : cleanDomain;

  const showSeparator = secondaryPillText && secondaryPillText !== cleanTitle;

  const paneClasses = [
    'ft-pane',
    `state-${session.state}`,
    pinned ? 'is-pinned' : '',
    isAttention ? 'is-attention' : '',
    isHumanControl ? 'is-human' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <article
      ref={tileRef}
      className={paneClasses}
      data-testid={`session-tile-${tileKey}`}
      data-tile-key={tileKey}
      data-needs-input={isAttention ? 'true' : 'false'}
      onClick={() => onWatch(nodeId, session.sessionId)}
    >
      <div
        ref={viewportRef}
        className="ft-pane-viewport"
        role="button"
        tabIndex={0}
        aria-label={`Watch ${cleanTitle} on ${nodeName}`}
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
          className="ft-pane-canvas"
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
          humanControl={isHumanControl}
          testIdPrefix={`tile-agent-cursor-${tileKey}`}
        />

        {!hasFrame && !isMasked && (
          <div className="ft-pane-placeholder">
            <span>Awaiting live frame…</span>
          </div>
        )}

        {isMasked && (
          <div className="ft-privacy-veil" data-testid={`privacy-shield-${tileKey}`}>
            <div className="ft-privacy-icon-ring" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                <rect
                  x="5"
                  y="11"
                  width="14"
                  height="10"
                  rx="2.5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <path
                  d="M8 11V7.5C8 5.29 9.79 3.5 12 3.5C14.21 3.5 16 5.29 16 7.5V11"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </div>
            <div className="ft-privacy-title">Private Sign-In · Keeper</div>
            <div className="ft-privacy-sub">Keeper is filling credentials securely</div>
          </div>
        )}
      </div>

      {/* Top-Left Crisp Frosted Amber Needs-Input Marker */}
      {isAttention && (
        <div className="ft-pane-top-left">
          <span
            className="ft-needs-input-badge"
            data-testid={`needs-input-badge-${tileKey}`}
          >
            <span className="ft-dot ft-dot-amber" aria-hidden="true" />
            {attention.badgeLabel}
          </span>
        </div>
      )}

      {/* Top-Right Hover-Revealed Pin Button */}
      <div
        className="ft-pane-top-right"
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        <button
          type="button"
          className={`ft-pane-top-btn ${pinned ? 'is-pinned' : ''}`}
          aria-label={pinned ? `Unpin ${cleanTitle}` : `Pin ${cleanTitle}`}
          aria-pressed={pinned}
          data-testid={`tile-pin-${tileKey}`}
          title={pinned ? 'Unpin pane' : 'Pin pane'}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(tileKey);
          }}
        >
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M9.8 2.5L13.5 6.2L11.5 8.2L9.5 7.4L6.8 10.1L7.3 12.2L5.8 13.7L4.1 11.9L2 14L4.1 11.9L2.3 10.2L3.8 8.7L5.9 9.2L8.6 6.5L7.8 4.5L9.8 2.5Z"
              stroke="currentColor"
              fill={pinned ? 'currentColor' : 'none'}
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>

      {/* Subtle Bottom Legibility Scrim */}
      <div className="ft-pane-scrim" aria-hidden="true" />

      {/* Minimal Floating Bottom-Left Glass Pill + Hover Actions / Attention CTA */}
      <div className="ft-pane-overlay-bottom">
        <div
          className={`ft-glass-pill ${isAttention ? 'is-amber' : isHumanControl ? 'is-blue' : ''}`}
          title={`${cleanTitle} · ${session.url || 'about:blank'} (${nodeName})`}
          data-testid={`tile-status-${tileKey}`}
        >
          <span
            className={`ft-dot ${getPaneDotClass(session.state, isMasked, isAttention)}`}
            aria-hidden="true"
          />
          <span className="ft-pill-title">{cleanTitle}</span>
          {showSeparator && (
            <>
              <span className="ft-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="ft-pill-domain">{secondaryPillText}</span>
            </>
          )}
          {tabs.length > 1 && (
            <span
              className="ft-pill-tabs"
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
        </div>

        <div
          className="ft-pane-bottom-right"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          {/* Hover-Revealed Sleek Glass Actions */}
          <div className="ft-hover-actions" data-testid={`tile-hover-actions-${tileKey}`}>
            <button
              type="button"
              className="ft-hover-btn subtle"
              data-testid={`tile-watch-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                onWatch(nodeId, session.sessionId);
              }}
            >
              Watch
            </button>

            {session.state === 'paused' ? (
              <button
                type="button"
                className="ft-hover-btn"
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
                className="ft-hover-btn"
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

            {!isAttention && (
              <button
                type="button"
                className="ft-hover-btn primary"
                disabled={isMasked}
                data-testid={`tile-takeover-${tileKey}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onTakeover(nodeId, session.sessionId);
                }}
              >
                Take Over
              </button>
            )}

            <button
              type="button"
              className="ft-hover-btn close"
              aria-label={`Close session ${session.sessionId}`}
              title="Close pane"
              data-testid={`tile-close-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                onClose(nodeId, session.sessionId);
              }}
            >
              ×
            </button>
          </div>

          {/* Unmistakable 1-Click Primary Amber CTA on Needs-Input Panes (always visible at rest) */}
          {isAttention && attention.kind === 'tls' && attention.pendingTls ? (
            <button
              type="button"
              className="ft-amber-cta"
              data-testid={`tile-approve-tls-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                if (attention.pendingTls) {
                  onApproveTls(nodeId, attention.pendingTls);
                }
              }}
            >
              Approve TLS
            </button>
          ) : isAttention ? (
            <button
              type="button"
              className="ft-amber-cta"
              disabled={isMasked}
              data-testid={`tile-takeover-${tileKey}`}
              onClick={(e) => {
                e.stopPropagation();
                onTakeover(nodeId, session.sessionId);
              }}
            >
              Take Over
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
};
