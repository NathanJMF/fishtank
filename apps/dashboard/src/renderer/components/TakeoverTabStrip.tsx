import React from 'react';
import type { TabSummary } from '@fish/protocol';

export interface TakeoverTabStripProps {
  tabs: readonly TabSummary[];
  activeTabId?: string;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
}

export function getTabDisplayLabel(tab: Pick<TabSummary, 'title' | 'url'>): string {
  const title = tab.title.trim();
  if (title.length > 0) {
    return title;
  }
  const url = tab.url.trim();
  if (!url || url === 'about:blank') {
    return 'New Tab';
  }
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

export const TakeoverTabStrip: React.FC<TakeoverTabStripProps> = ({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
}) => {
  return (
    <div className="ft-tab-strip" data-testid="takeover-tab-strip">
      <div className="ft-tab-list" role="tablist" aria-label="Browser tabs">
        {tabs.map((tab) => {
          const isActive =
            activeTabId !== undefined ? tab.tabId === activeTabId : Boolean(tab.active);
          const label = getTabDisplayLabel(tab);
          const tooltip = tab.url ? `${label} — ${tab.url}` : label;

          return (
            <div
              key={tab.tabId}
              role="tab"
              tabIndex={isActive ? 0 : -1}
              aria-selected={isActive}
              className={`ft-tab ${isActive ? 'is-active' : ''}`}
              data-testid={`takeover-tab-${tab.tabId}`}
              title={tooltip}
              onClick={() => onSelectTab(tab.tabId)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.tabId);
                }
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) {
                  return;
                }
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelectTab(tab.tabId);
                }
              }}
            >
              {tab.loading && (
                <span
                  className="ft-tab-loading"
                  aria-label="Loading"
                  data-testid={`takeover-tab-loading-${tab.tabId}`}
                />
              )}
              <span className="ft-tab-title">{label}</span>
              <button
                type="button"
                className="ft-tab-close"
                aria-label={`Close tab ${label}`}
                title={`Close tab ${label}`}
                data-testid={`takeover-tab-close-${tab.tabId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.tabId);
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                }}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="ft-tab-add-btn"
        aria-label="New Tab"
        title="New Tab (Ctrl+T)"
        data-testid="takeover-tab-new"
        onClick={onNewTab}
      >
        +
      </button>
    </div>
  );
};
