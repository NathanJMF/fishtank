import React, { useEffect, useState } from 'react';
import type { SessionSummary } from '@fish/protocol';

export interface BackgroundNeedsHumanItem {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly session: SessionSummary;
}

export interface TakeoverBarProps {
  nodeId: string;
  nodeName: string;
  session: SessionSummary;
  pendingTlsCount: number;
  activityOpen: boolean;
  backgroundNeedsHuman: readonly BackgroundNeedsHumanItem[];
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onNavigateGoto: (url: string) => void;
  onSwitchToNeedsHuman: (nodeId: string, sessionId: string) => void;
  onOpenTlsPins: () => void;
  onToggleActivity: () => void;
  onPauseAndRelease: (humanNote?: string) => void;
  onHandback: (humanNote?: string) => void;
}

export const TakeoverBar: React.FC<TakeoverBarProps> = ({
  nodeId,
  nodeName,
  session,
  pendingTlsCount,
  activityOpen,
  backgroundNeedsHuman,
  onBack,
  onForward,
  onReload,
  onNavigateGoto,
  onSwitchToNeedsHuman,
  onOpenTlsPins,
  onToggleActivity,
  onPauseAndRelease,
  onHandback,
}) => {
  const [urlDraft, setUrlDraft] = useState(session.url || '');
  const [urlFocused, setUrlFocused] = useState(false);
  const [humanNote, setHumanNote] = useState('');
  const [switcherOpen, setSwitcherOpen] = useState(false);

  useEffect(() => {
    if (!urlFocused) {
      setUrlDraft(session.url || '');
    }
  }, [session.url, urlFocused]);

  useEffect(() => {
    if (backgroundNeedsHuman.length === 0) {
      setSwitcherOpen(false);
    }
  }, [backgroundNeedsHuman.length]);

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) {
      return;
    }
    const normalized =
      trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed === 'about:blank'
        ? trimmed
        : `https://${trimmed}`;
    onNavigateGoto(normalized);
    setUrlFocused(false);
  };

  const trimmedNote = humanNote.trim() || undefined;
  const blockedCount = session.adblockBlockedCount ?? 0;

  return (
    <header className="ft-takeover-bar" data-testid="takeover-bar">
      <div className="ft-takeover-nav">
        <button
          type="button"
          className="ft-icon-btn"
          aria-label="Back"
          title="Back"
          onClick={onBack}
        >
          ←
        </button>
        <button
          type="button"
          className="ft-icon-btn"
          aria-label="Forward"
          title="Forward"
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

        <span className="ft-mini-chip ft-mini-chip-node" title={`Node ID: ${nodeId}`}>
          {nodeName}
        </span>

        <span className={`ft-badge ft-badge-${session.state}`}>{session.state}</span>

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
        <input
          type="text"
          className="ft-takeover-url-input"
          aria-label="Takeover URL bar"
          data-testid="takeover-url-input"
          value={urlDraft}
          onFocus={() => setUrlFocused(true)}
          onBlur={() => setUrlFocused(false)}
          onChange={(e) => setUrlDraft(e.target.value)}
        />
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
                    <span>Switch →</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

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

        {pendingTlsCount > 0 && (
          <button type="button" className="ft-btn ft-btn-alert" onClick={onOpenTlsPins}>
            TLS ({pendingTlsCount})
          </button>
        )}

        <button
          type="button"
          className={`ft-btn ${activityOpen ? 'ft-btn-active' : ''}`}
          aria-pressed={activityOpen}
          onClick={onToggleActivity}
        >
          Activity
        </button>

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
      </div>
    </header>
  );
};
