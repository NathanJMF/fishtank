import React, { useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '@fish/protocol';
import { extractDisplayUrlParts, getCleanPaneTitle } from '../pane-sorting.js';
import { TakeoverTabStrip } from './TakeoverTabStrip.js';

function normalizeDisplayUrl(url: string | undefined): string {
  if (!url || url === 'about:blank') {
    return '';
  }
  return url;
}

function formatSessionState(state: SessionSummary['state']): string {
  switch (state) {
    case 'working':
      return 'Agent active';
    case 'keeper_fill':
      return 'Keeper sign-in';
    case 'needs_human':
      return 'Needs input';
    case 'human_control':
      return 'In control';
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
  supportsTabs: boolean;
  privacyMasked?: boolean;
  pendingTlsCount: number;
  activityOpen: boolean;
  isFullscreen: boolean;
  showAgentCursor?: boolean;
  backgroundNeedsHuman: readonly BackgroundNeedsHumanItem[];
  switcherOpen?: boolean;
  onSwitcherOpenChange?: (open: boolean) => void;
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
  onFocusCanvas?: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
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
  supportsTabs,
  privacyMasked = false,
  pendingTlsCount,
  activityOpen,
  isFullscreen,
  showAgentCursor = true,
  backgroundNeedsHuman,
  switcherOpen: controlledSwitcherOpen,
  onSwitcherOpenChange,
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
  onFocusCanvas,
  onSelectTab,
  onCloseTab,
  onNewTab,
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
  const [uncontrolledSwitcherOpen, setUncontrolledSwitcherOpen] = useState(false);
  const switcherOpen = controlledSwitcherOpen ?? uncontrolledSwitcherOpen;
  const setSwitcherOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(switcherOpen) : next;
    if (onSwitcherOpenChange) {
      onSwitcherOpenChange(resolved);
    } else {
      setUncontrolledSwitcherOpen(resolved);
    }
  };
  const switcherWrapRef = useRef<HTMLDivElement | null>(null);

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

  // Reset handback draft note whenever session changes or exiting Takeover mode.
  useEffect(() => {
    setHumanNote('');
  }, [session.sessionId, isWatchMode]);

  // Dismiss background needs-human dropdown on outside click.
  useEffect(() => {
    if (!switcherOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (switcherWrapRef.current && target && !switcherWrapRef.current.contains(target)) {
        if (onSwitcherOpenChange) {
          onSwitcherOpenChange(false);
        } else {
          setUncontrolledSwitcherOpen(false);
        }
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [switcherOpen, onSwitcherOpenChange]);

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
    urlInputRef.current?.blur();
    onFocusCanvas?.();
  };

  const activeTab =
    session.tabs?.find((tab) =>
      session.activeTabId !== undefined ? tab.tabId === session.activeTabId : tab.active,
    ) ?? undefined;

  const trimmedNote = humanNote.trim() || undefined;
  const urlParts = extractDisplayUrlParts(session.url);
  const cleanTitle = getCleanPaneTitle(session);

  const whisperToneClass = !isWatchMode
    ? 'is-takeover'
    : session.state === 'needs_human'
      ? 'is-attention'
      : session.state === 'paused' || session.state === 'idle'
        ? 'is-muted'
        : '';

  const whisperDotClass = !isWatchMode
    ? 'ft-dot-blue'
    : session.state === 'needs_human'
      ? 'ft-dot-amber'
      : session.state === 'keeper_fill' || privacyMasked
        ? 'ft-dot-violet'
        : session.state === 'paused'
          ? 'ft-dot-slate'
          : 'ft-dot-emerald';

  return (
    <header
      className={`ft-crystal-chrome ${isWatchMode ? 'is-watch-mode' : 'is-takeover-mode'}`}
      data-testid="takeover-bar"
      data-mode={mode}
    >
      {/* Row 1: Slim Translucent Tab Strip + Watching/Control Whisper */}
      <div className="ft-crystal-tab-row">
        <div className="ft-crystal-tab-left">
          <button
            type="button"
            className="ft-back-pill"
            data-testid="back-to-grid-btn"
            title={isWatchMode ? 'Back to Panes (Esc)' : 'Release takeover and return to Panes'}
            onClick={onBackToGrid}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Panes
          </button>

          <span className="ft-divider-v" aria-hidden="true" />

          {supportsTabs ? (
            <TakeoverTabStrip
              tabs={session.tabs ?? []}
              activeTabId={session.activeTabId}
              readOnly={isWatchMode}
              onSelectTab={onSelectTab}
              onCloseTab={onCloseTab}
              onNewTab={onNewTab}
            />
          ) : (
            <div className="ft-single-pane-title" title={`${cleanTitle} · ${nodeName} (${nodeId})`}>
              <span className={`ft-dot ${whisperDotClass}`} aria-hidden="true" />
              <span className="ft-tab-title">{cleanTitle}</span>
            </div>
          )}
        </div>

        <div className={`ft-status-whisper ${whisperToneClass}`} title={`Node: ${nodeName}`}>
          <span className={`ft-dot ${whisperDotClass}`} aria-hidden="true" />
          <span data-testid="focused-mode-badge">
            {isWatchMode ? 'Watching' : 'In Control'}
          </span>
          {isWatchMode && (
            <>
              <span aria-hidden="true" style={{ opacity: 0.45 }}>
                ·
              </span>
              <span data-testid="focused-session-state">{formatSessionState(session.state)}</span>
            </>
          )}
        </div>
      </div>

      {/* Row 2: Nav Controls + Centered Safari/Arc Domain Pill + Crisp Right Actions */}
      <div className="ft-crystal-toolbar-row">
        <div className="ft-nav-controls">
          <button
            type="button"
            className="ft-nav-icon"
            aria-label="Back"
            title="Back"
            disabled={isWatchMode || activeTab?.canGoBack === false}
            onClick={onBack}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="ft-nav-icon"
            aria-label="Forward"
            title="Forward"
            disabled={isWatchMode || activeTab?.canGoForward === false}
            onClick={onForward}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6 3.5L10.5 8L6 12.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <button
            type="button"
            className="ft-nav-icon"
            aria-label="Reload"
            title="Reload"
            disabled={isWatchMode}
            onClick={onReload}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M12.5 8A4.5 4.5 0 1 1 11.2 4.8M11.5 2.5V5.2H8.8"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          {backgroundNeedsHuman.length > 0 && (
            <div className="ft-bg-needs-human-wrap" ref={switcherWrapRef} style={{ marginLeft: '6px' }}>
              <button
                type="button"
                className="ft-attention-pill"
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
                <span className="ft-dot ft-dot-amber" aria-hidden="true" />
                {backgroundNeedsHuman.length === 1
                  ? '1 needs input'
                  : `${backgroundNeedsHuman.length} need input`}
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
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: '12px' }}>
                          {item.session.title || item.session.sessionId}
                        </div>
                        <div style={{ fontSize: '11px', color: '#fde68a' }}>
                          {item.nodeName}
                          {item.session.needsHumanMessage
                            ? ` · ${item.session.needsHumanMessage}`
                            : ''}
                        </div>
                      </div>
                      <span style={{ fontSize: '11.5px', color: '#fde68a', flexShrink: 0 }}>
                        {isWatchMode ? 'Watch →' : 'Switch →'}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {pendingTlsCount > 0 && (
            <button
              type="button"
              className="ft-attention-pill"
              style={{ marginLeft: '6px' }}
              data-testid="focused-tls-btn"
              onClick={onOpenTlsPins}
            >
              <span className="ft-dot ft-dot-amber" aria-hidden="true" />
              TLS ({pendingTlsCount})
            </button>
          )}
        </div>

        {/* Centered Arc/Safari Domain/URL Pill */}
        <form className="ft-url-pill-form" onSubmit={handleUrlSubmit}>
          <div className={`ft-url-pill ${isWatchMode ? 'is-readonly' : 'is-editable'}`}>
            {urlParts.isSecure && (
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                style={{ color: '#64748b', flexShrink: 0 }}
              >
                <rect
                  x="3.5"
                  y="7"
                  width="9"
                  height="6.5"
                  rx="1.5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
                <path
                  d="M5.5 7V5.2A2.5 2.5 0 0 1 10.5 5.2V7"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
              </svg>
            )}

            {isWatchMode ? (
              <div className="ft-watch-url-stack">
                <div className="ft-watch-url-pretty" aria-hidden="true">
                  <span className="ft-url-domain">{urlParts.domain}</span>
                  {urlParts.path && <span className="ft-url-path">{urlParts.path}</span>}
                </div>
                <input
                  type="text"
                  readOnly
                  className="ft-url-pill-input is-readonly ft-watch-url-native"
                  aria-label="Watched session URL (read-only)"
                  data-testid="watch-url-input"
                  value={session.url || 'about:blank'}
                />
              </div>
            ) : (
              <input
                ref={urlInputRef}
                type="text"
                className="ft-url-pill-input"
                aria-label="Takeover URL bar"
                placeholder="Search or enter URL…"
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
          </div>
        </form>

        {/* Right: Subtle Icons + Single Crisp Take Over / Hand Back Action Pill */}
        <div className="ft-crystal-right-actions">
          {!isWatchMode && (
            <input
              type="text"
              className="ft-takeover-note-input"
              aria-label="Optional handback note for agent"
              placeholder="Note for agent…"
              maxLength={1000}
              data-testid="takeover-human-note"
              value={humanNote}
              onChange={(e) => setHumanNote(e.target.value)}
            />
          )}

          {isWatchMode && onToggleAgentCursor && (
            <button
              type="button"
              className={`ft-tool-btn ${showAgentCursor ? 'is-active' : ''}`}
              aria-label="Toggle live agent cursor"
              aria-pressed={showAgentCursor}
              data-testid="toggle-agent-cursor-btn"
              title={
                showAgentCursor
                  ? 'Hide live agent cursor overlay'
                  : 'Show live agent cursor overlay'
              }
              onClick={onToggleAgentCursor}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M3 2.5L7 13.5L8.9 9.2L13.2 7.4L3 2.5Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}

          <button
            type="button"
            className={`ft-tool-btn ${activityOpen ? 'is-active' : ''}`}
            aria-label="Toggle Inspector and Activity"
            aria-pressed={activityOpen}
            title="Inspector & Activity (i)"
            data-testid="focused-activity-btn"
            onClick={onToggleActivity}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect
                x="2"
                y="2.5"
                width="12"
                height="11"
                rx="2"
                stroke="currentColor"
                strokeWidth="1.3"
              />
              <line x1="10" y1="2.8" x2="10" y2="13.2" stroke="currentColor" strokeWidth="1.3" />
            </svg>
          </button>

          <button
            type="button"
            className={`ft-tool-btn ${isFullscreen ? 'is-active' : ''}`}
            aria-label={isFullscreen ? 'Exit Full Screen' : 'Full Screen'}
            aria-pressed={isFullscreen}
            title="Full Screen (F11)"
            data-testid="toggle-fullscreen-btn"
            onClick={onToggleFullscreen}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M2.5 6V2.5H6M10 2.5H13.5V6M13.5 10V13.5H10M6 13.5H2.5V10"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          {isWatchMode ? (
            <button
              type="button"
              className="ft-takeover-pill"
              disabled={privacyMasked}
              data-testid="watch-takeover-btn"
              title={
                privacyMasked
                  ? 'Take Over disabled while Keeper Privacy Shield is active'
                  : 'Acquire interactive control of this browser pane'
              }
              onClick={onTakeOver}
            >
              Take Over
            </button>
          ) : (
            <>
              <button
                type="button"
                className="ft-btn ft-btn-sm"
                data-testid="takeover-pause-release-btn"
                title="Release control and leave the agent paused"
                onClick={() => {
                  onPauseAndRelease(trimmedNote);
                  setHumanNote('');
                }}
              >
                Pause
              </button>

              <button
                type="button"
                className="ft-handback-pill"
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
      </div>
    </header>
  );
};
