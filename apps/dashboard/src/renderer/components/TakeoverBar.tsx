import React, { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@fish/protocol';

function normalizeDisplayUrl(url: string | undefined): string {
  if (!url || url === 'about:blank') {
    return '';
  }
  return url;
}

function formatSessionState(state: SessionSummary['state']): string {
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

export interface BackgroundNeedsHumanItem {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly session: SessionSummary;
}

export interface TakeoverBarProps {
  mode: 'watch' | 'takeover';
  nodeId: string;
  nodeName: string;
  session: SessionSummary;
  privacyMasked?: boolean;
  pendingTlsCount: number;
  activityOpen: boolean;
  isFullscreen: boolean;
  showAgentCursor?: boolean;
  backgroundNeedsHuman: readonly BackgroundNeedsHumanItem[];
  urlInputRef?: React.RefObject<HTMLInputElement | null>;
  pendingNewTabFocusRef?: React.MutableRefObject<boolean>;
  prepareNewTabFocusRef?: React.MutableRefObject<(() => void) | null>;
  onBackToGrid: () => void;
  onTakeOver: () => void;
  onToggleFullscreen: () => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onNavigateGoto: (url: string) => void;
  onSwitchToNeedsHuman: (nodeId: string, sessionId: string) => void;
  onOpenTlsPins: () => void;
  onToggleActivity: () => void;
  onToggleAgentCursor?: () => void;
  onPauseAndRelease: (humanNote?: string) => void;
  onHandback: (humanNote?: string) => void;
}

export const TakeoverBar: React.FC<TakeoverBarProps> = ({
  mode,
  nodeId,
  nodeName,
  session,
  privacyMasked = false,
  pendingTlsCount,
  activityOpen,
  isFullscreen,
  showAgentCursor = true,
  backgroundNeedsHuman,
  urlInputRef: externalUrlInputRef,
  pendingNewTabFocusRef,
  prepareNewTabFocusRef,
  onBackToGrid,
  onTakeOver,
  onToggleFullscreen,
  onBack,
  onForward,
  onReload,
  onNavigateGoto,
  onSwitchToNeedsHuman,
  onOpenTlsPins,
  onToggleActivity,
  onToggleAgentCursor,
  onPauseAndRelease,
  onHandback,
}) => {
  const isWatchMode = mode === 'watch';
  const localUrlInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = externalUrlInputRef ?? localUrlInputRef;

  const [urlDraft, setUrlDraft] = useState(() => normalizeDisplayUrl(session.url));
  const [urlFocused, setUrlFocused] = useState(false);
  const [humanNote, setHumanNote] = useState('');
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const prevSessionIdRef = useRef<string>(session.sessionId);
  const prevActiveTabIdRef = useRef<string | undefined>(session.activeTabId);

  // Register synchronous helper so App.tsx can clear + focus the URL bar immediately
  // on '+' click or Ctrl/Cmd+T before the remote Fish node finishes creating the tab.
  useEffect(() => {
    if (!prepareNewTabFocusRef || isWatchMode) {
      return;
    }
    prepareNewTabFocusRef.current = () => {
      setUrlDraft('');
      setUrlFocused(true);
      const el = urlInputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    };
    return () => {
      prepareNewTabFocusRef.current = null;
    };
  }, [prepareNewTabFocusRef, urlInputRef, isWatchMode]);

  // Sync URL bar when the active session or active tab changes.
  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== session.sessionId;
    const tabChanged = prevActiveTabIdRef.current !== session.activeTabId;
    prevSessionIdRef.current = session.sessionId;
    prevActiveTabIdRef.current = session.activeTabId;

    if (!sessionChanged && !tabChanged) {
      return;
    }

    // Preserve in-progress user typing when a newly requested about:blank tab becomes active.
    if (
      !isWatchMode &&
      !sessionChanged &&
      pendingNewTabFocusRef?.current &&
      (!session.url || session.url === 'about:blank')
    ) {
      pendingNewTabFocusRef.current = false;
      return;
    }

    if (pendingNewTabFocusRef) {
      pendingNewTabFocusRef.current = false;
    }

    setUrlDraft(normalizeDisplayUrl(session.url));
    setUrlFocused(false);
    if (document.activeElement === urlInputRef.current) {
      urlInputRef.current?.blur();
    }
  }, [
    isWatchMode,
    session.sessionId,
    session.activeTabId,
    session.url,
    pendingNewTabFocusRef,
    urlInputRef,
  ]);

  useEffect(() => {
    if (!urlFocused || isWatchMode) {
      setUrlDraft(normalizeDisplayUrl(session.url));
    }
  }, [session.url, urlFocused, isWatchMode]);

  useEffect(() => {
    if (backgroundNeedsHuman.length === 0) {
      setSwitcherOpen(false);
    }
  }, [backgroundNeedsHuman.length]);

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isWatchMode) {
      return;
    }
    const trimmed = urlDraft.trim();
    if (!trimmed) {
      return;
    }
    const normalized =
      trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed === 'about:blank'
        ? trimmed
        : `https://${trimmed}`;
    onNavigateGoto(normalized);
    if (pendingNewTabFocusRef) {
      pendingNewTabFocusRef.current = false;
    }
    setUrlFocused(false);
  };

  const activeTab =
    session.tabs?.find((tab) =>
      session.activeTabId !== undefined ? tab.tabId === session.activeTabId : tab.active,
    ) ?? undefined;

  const trimmedNote = humanNote.trim() || undefined;
  const blockedCount = session.adblockBlockedCount ?? 0;

  return (
    <header
      className={`ft-takeover-bar ${isWatchMode ? 'is-watch-mode' : 'is-takeover-mode'}`}
      data-testid="takeover-bar"
      data-mode={mode}
    >
      <div className="ft-takeover-nav">
        <button
          type="button"
          className="ft-btn ft-btn-sm"
          data-testid="back-to-grid-btn"
          title={isWatchMode ? 'Back to Grid (Esc)' : 'Release takeover and return to Grid'}
          onClick={onBackToGrid}
        >
          ← Grid
        </button>

        {!isWatchMode && (
          <>
            <button
              type="button"
              className="ft-icon-btn"
              aria-label="Back"
              title="Back"
              disabled={activeTab?.canGoBack === false}
              onClick={onBack}
            >
              ←
            </button>
            <button
              type="button"
              className="ft-icon-btn"
              aria-label="Forward"
              title="Forward"
              disabled={activeTab?.canGoForward === false}
              onClick={onForward}
            >
              →
            </button>
            <button
              type="button"
              className="ft-icon-btn"
              aria-label="Reload"
              title="Reload"
              onClick={onReload}
            >
              ↻
            </button>
          </>
        )}

        <span className="ft-mini-chip ft-mini-chip-node" title={`Node ID: ${nodeId}`}>
          {nodeName}
        </span>

        {isWatchMode ? (
          <>
            <span
              className="ft-badge ft-badge-watching"
              data-testid="focused-mode-badge"
              title="Read-only observe mode — agent runs uninterrupted"
            >
              Watching
            </span>
            <span
              className={`ft-badge ft-badge-${session.state}`}
              data-testid="focused-session-state"
            >
              {formatSessionState(session.state)}
            </span>
          </>
        ) : (
          <span
            className={`ft-badge ft-badge-${session.state}`}
            data-testid="focused-mode-badge"
          >
            {formatSessionState(session.state)}
          </span>
        )}

        {blockedCount > 0 && (
          <span
            className="ft-mini-chip ft-mini-chip-adblock"
            data-testid="takeover-adblock-count"
          >
            Blocked: {blockedCount}
          </span>
        )}
      </div>

      <form className="ft-takeover-url-form" onSubmit={handleUrlSubmit}>
        {isWatchMode ? (
          <input
            type="text"
            readOnly
            className="ft-takeover-url-input is-readonly"
            aria-label="Watched session URL (read-only)"
            data-testid="watch-url-input"
            value={session.url || 'about:blank'}
          />
        ) : (
          <input
            ref={urlInputRef}
            type="text"
            className="ft-takeover-url-input"
            aria-label="Takeover URL bar"
            placeholder="Enter URL…"
            data-testid="takeover-url-input"
            value={urlDraft}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => {
              setUrlFocused(false);
              if (pendingNewTabFocusRef) {
                pendingNewTabFocusRef.current = false;
              }
            }}
            onChange={(e) => setUrlDraft(e.target.value)}
          />
        )}
      </form>

      <div className="ft-takeover-actions">
        {backgroundNeedsHuman.length > 0 && (
          <div className="ft-bg-needs-human-wrap">
            <button
              type="button"
              className="ft-btn ft-btn-alert"
              data-testid="bg-needs-human-btn"
              onClick={() => {
                if (backgroundNeedsHuman.length === 1 && backgroundNeedsHuman[0]) {
                  onSwitchToNeedsHuman(
                    backgroundNeedsHuman[0].nodeId,
                    backgroundNeedsHuman[0].session.sessionId,
                  );
                } else {
                  setSwitcherOpen((prev) => !prev);
                }
              }}
            >
              Needs Human ({backgroundNeedsHuman.length})
            </button>

            {switcherOpen && backgroundNeedsHuman.length > 1 && (
              <div className="ft-bg-needs-human-menu" data-testid="bg-needs-human-menu">
                {backgroundNeedsHuman.map((item) => (
                  <button
                    key={`${item.nodeId}:${item.session.sessionId}`}
                    type="button"
                    className="ft-bg-needs-human-item"
                    data-testid={`switch-needs-human-${item.nodeId}:${item.session.sessionId}`}
                    onClick={() => {
                      setSwitcherOpen(false);
                      onSwitchToNeedsHuman(item.nodeId, item.session.sessionId);
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        [{item.nodeName}] {item.session.title || item.session.sessionId}
                      </div>
                      <div style={{ fontSize: '11px', color: '#fde68a' }}>
                        {item.session.needsHumanReason ?? 'agent_request'}
                        {item.session.needsHumanMessage ? ` — ${item.session.needsHumanMessage}` : ''}
                      </div>
                    </div>
                    <span>{isWatchMode ? 'Watch →' : 'Switch →'}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {!isWatchMode && (
          <input
            type="text"
            className="ft-takeover-note-input"
            aria-label="Optional handback note for agent"
            placeholder="Optional note for agent…"
            maxLength={1000}
            data-testid="takeover-human-note"
            value={humanNote}
            onChange={(e) => setHumanNote(e.target.value)}
          />
        )}

        {pendingTlsCount > 0 && (
          <button
            type="button"
            className="ft-btn ft-btn-alert"
            data-testid="focused-tls-btn"
            onClick={onOpenTlsPins}
          >
            TLS ({pendingTlsCount})
          </button>
        )}

        {isWatchMode && onToggleAgentCursor && (
          <button
            type="button"
            className={`ft-btn ${showAgentCursor ? 'ft-btn-active' : ''}`}
            aria-pressed={showAgentCursor}
            data-testid="toggle-agent-cursor-btn"
            title={
              showAgentCursor
                ? 'Hide live agent cursor overlay'
                : 'Show live agent cursor overlay'
            }
            onClick={onToggleAgentCursor}
          >
            Cursor
          </button>
        )}

        <button
          type="button"
          className={`ft-btn ${activityOpen ? 'ft-btn-active' : ''}`}
          aria-pressed={activityOpen}
          data-testid="focused-activity-btn"
          onClick={onToggleActivity}
        >
          Activity
        </button>

        <button
          type="button"
          className={`ft-btn ${isFullscreen ? 'ft-btn-active' : ''}`}
          aria-pressed={isFullscreen}
          data-testid="toggle-fullscreen-btn"
          title="Toggle Full Screen (F11)"
          onClick={onToggleFullscreen}
        >
          {isFullscreen ? 'Exit Full Screen' : 'Full Screen'}
        </button>

        {isWatchMode ? (
          <button
            type="button"
            className="ft-btn ft-btn-primary"
            disabled={privacyMasked}
            data-testid="watch-takeover-btn"
            title={
              privacyMasked
                ? 'Take Over disabled while Keeper Privacy Shield is active'
                : 'Acquire interactive control of this browser session'
            }
            onClick={onTakeOver}
          >
            Take Over
          </button>
        ) : (
          <>
            <button
              type="button"
              className="ft-btn ft-btn-amber"
              data-testid="takeover-pause-release-btn"
              onClick={() => {
                onPauseAndRelease(trimmedNote);
                setHumanNote('');
              }}
            >
              Pause &amp; Release
            </button>

            <button
              type="button"
              className="ft-btn ft-btn-emerald"
              data-testid="takeover-handback-btn"
              onClick={() => {
                onHandback(trimmedNote);
                setHumanNote('');
              }}
            >
              Hand Back
            </button>
          </>
        )}
      </div>
    </header>
  );
};
