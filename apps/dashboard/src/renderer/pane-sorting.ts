import type { PendingTlsApproval, SessionSummary } from '@fish/protocol';
import type { HubActivityEvent } from '@fishtank/node-client';

export interface PaneAttentionInfo {
  readonly needsInput: boolean;
  readonly kind: 'tls' | 'needs_human' | 'dialog' | 'auth401' | null;
  readonly badgeLabel: string;
  readonly shortReason: string;
  readonly pendingTls: PendingTlsApproval | null;
}

export interface SortablePaneTile {
  readonly tileKey: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly session: SessionSummary;
  readonly privacyMasked: boolean;
  readonly pendingTls: readonly PendingTlsApproval[];
  readonly attention: PaneAttentionInfo;
}

const ATTENTION_STATE_SET = new Set<string>([
  'needs_human',
  'paused_for_human',
  'human_attention_needed',
]);

function humanizeToken(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (!cleaned) {
    return '';
  }
  return cleaned
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (lower === 'tls' || lower === 'mfa' || lower === '2fa' || lower === 'sso' || lower === 'lan' || lower === 'url' || lower === 'http') {
        return lower.toUpperCase();
      }
      if (lower === 'captcha') {
        return 'CAPTCHA';
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

export function formatAttentionReason(
  reason: string | null | undefined,
  message: string | null | undefined,
): string {
  const normalized = (reason ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'captcha':
    case 'challenge':
    case 'turnstile':
      return 'Verify human';
    case 'mfa':
    case '2fa':
    case 'otp':
      return 'MFA required';
    case 'login':
    case 'auth':
    case 'sign_in':
      return 'Sign-in needed';
    case 'agent_request':
    case 'human_attention_needed':
    case 'paused_for_human':
      return message && message.trim().length > 0 && message.trim().length <= 28
        ? message.trim()
        : 'Takeover needed';
    default: {
      if (normalized.length > 0) {
        return humanizeToken(normalized);
      }
      if (message && message.trim().length > 0 && message.trim().length <= 28) {
        return message.trim();
      }
      return 'Takeover needed';
    }
  }
}

export function evaluatePaneAttention(
  session: SessionSummary,
  sessionPendingTls: readonly PendingTlsApproval[],
): PaneAttentionInfo {
  const firstTls = sessionPendingTls[0] ?? null;
  if (firstTls) {
    return {
      needsInput: true,
      kind: 'tls',
      badgeLabel: 'Needs Input · TLS',
      shortReason: 'TLS approval',
      pendingTls: firstTls,
    };
  }

  if (session.pendingAuth) {
    return {
      needsInput: true,
      kind: 'auth401',
      badgeLabel: 'Needs Input · Sign-In',
      shortReason: 'HTTP auth',
      pendingTls: null,
    };
  }

  if (session.pendingDialog) {
    return {
      needsInput: true,
      kind: 'dialog',
      badgeLabel: 'Needs Input · Prompt',
      shortReason: 'Browser prompt',
      pendingTls: null,
    };
  }

  if (ATTENTION_STATE_SET.has(String(session.state))) {
    const shortReason = formatAttentionReason(session.needsHumanReason, session.needsHumanMessage);
    return {
      needsInput: true,
      kind: 'needs_human',
      badgeLabel: `Needs Input · ${shortReason}`,
      shortReason,
      pendingTls: null,
    };
  }

  return {
    needsInput: false,
    kind: null,
    badgeLabel: '',
    shortReason: '',
    pendingTls: null,
  };
}

export function normalStatePriority(state: SessionSummary['state']): number {
  switch (state) {
    case 'human_control':
      return 0;
    case 'keeper_fill':
      return 1;
    case 'working':
      return 2;
    case 'paused':
      return 3;
    case 'idle':
      return 4;
    case 'needs_human':
      return 0;
    case 'closed':
    default:
      return 5;
  }
}

function attentionKindPriority(kind: PaneAttentionInfo['kind']): number {
  switch (kind) {
    case 'tls':
      return 0;
    case 'auth401':
      return 1;
    case 'dialog':
      return 2;
    case 'needs_human':
      return 3;
    default:
      return 4;
  }
}

/**
 * Deterministic Slot #1 Auto-Jump Comparator:
 * 1. Tier 0: Panes needing user input (pending LAN TLS, needs_human / CAPTCHA /
 *    paused_for_human / human_attention_needed, pending dialog or HTTP 401 auth)
 *    ALWAYS jump to Slot #1 ahead of normal & pinned panes.
 *    Within Tier 0, pinned urgent panes stay ahead, then by attention kind,
 *    then deterministic tileKey order so multiple attention panes never flicker.
 * 2. Tier 1: User-pinned panes (that do not currently need input).
 * 3. Tier 2: Normal panes ordered by active state priority then tileKey.
 */
export function comparePaneTiles(
  a: SortablePaneTile,
  b: SortablePaneTile,
  pinnedKeys: ReadonlySet<string>,
): number {
  const aUrgent = a.attention.needsInput ? 0 : 1;
  const bUrgent = b.attention.needsInput ? 0 : 1;
  if (aUrgent !== bUrgent) {
    return aUrgent - bUrgent;
  }

  const aPinned = pinnedKeys.has(a.tileKey) ? 0 : 1;
  const bPinned = pinnedKeys.has(b.tileKey) ? 0 : 1;
  if (aPinned !== bPinned) {
    return aPinned - bPinned;
  }

  if (aUrgent === 0 && bUrgent === 0) {
    const kindDiff = attentionKindPriority(a.attention.kind) - attentionKindPriority(b.attention.kind);
    if (kindDiff !== 0) {
      return kindDiff;
    }
    return a.tileKey.localeCompare(b.tileKey);
  }

  const stateDiff = normalStatePriority(a.session.state) - normalStatePriority(b.session.state);
  if (stateDiff !== 0) {
    return stateDiff;
  }
  return a.tileKey.localeCompare(b.tileKey);
}

export function extractDisplayDomain(url: string | undefined): string {
  const trimmed = (url ?? '').trim();
  if (!trimmed || trimmed === 'about:blank') {
    return 'New Tab';
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, '');
    return parsed.port ? `${host}:${parsed.port}` : host;
  } catch {
    return trimmed;
  }
}

export function extractDisplayUrlParts(url: string | undefined): {
  readonly domain: string;
  readonly path: string;
  readonly isSecure: boolean;
} {
  const trimmed = (url ?? '').trim();
  if (!trimmed || trimmed === 'about:blank') {
    return { domain: 'New Tab', path: '', isSecure: false };
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, '');
    const domain = parsed.port ? `${host}:${parsed.port}` : host;
    const rawPath = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}`;
    return {
      domain,
      path: rawPath,
      isSecure: parsed.protocol === 'https:',
    };
  } catch {
    return { domain: trimmed, path: '', isSecure: false };
  }
}

export function getCleanPaneTitle(session: SessionSummary): string {
  const title = (session.title ?? '').trim();
  if (title.length > 0 && title.toLowerCase() !== 'about:blank') {
    return title;
  }
  const label = (session.label ?? '').trim();
  if (label.length > 0) {
    return label;
  }
  const domain = extractDisplayDomain(session.url);
  if (domain && domain !== 'New Tab') {
    return domain;
  }
  return session.sessionId;
}

export interface FormattedActivityEvent {
  readonly label: string;
  readonly tone: 'emerald' | 'blue' | 'amber' | 'violet' | 'muted';
  readonly relativeTime: string;
}

export function formatActivityKindLabel(kind: string): {
  readonly label: string;
  readonly tone: FormattedActivityEvent['tone'];
} {
  switch (kind) {
    case 'adblock_blocked':
      return { label: 'Shielded Tracker', tone: 'muted' };
    case 'needs_human':
      return { label: 'Input Needed', tone: 'amber' };
    case 'security_block':
      return { label: 'Security Check', tone: 'amber' };
    case 'keeper_fill':
    case 'secret_fill':
      return { label: 'Keeper Sign-In', tone: 'violet' };
    case 'takeover_acquired':
    case 'takeover_started':
      return { label: 'Takeover Started', tone: 'blue' };
    case 'takeover_released':
    case 'takeover_ended':
      return { label: 'Handed Back', tone: 'blue' };
    case 'session_started':
    case 'session_created':
      return { label: 'Session Started', tone: 'muted' };
    case 'session_closed':
      return { label: 'Session Closed', tone: 'muted' };
    case 'session_paused':
      return { label: 'Session Paused', tone: 'muted' };
    case 'session_resumed':
      return { label: 'Session Resumed', tone: 'emerald' };
    case 'tls_pending':
      return { label: 'LAN TLS Pending', tone: 'amber' };
    case 'tls_approved':
      return { label: 'LAN TLS Approved', tone: 'emerald' };
    case 'tls_denied':
      return { label: 'LAN TLS Denied', tone: 'amber' };
    case 'navigation':
    case 'navigated':
      return { label: 'Navigated', tone: 'blue' };
    case 'click':
    case 'action':
    case 'agent_action':
      return { label: 'Agent Action', tone: 'emerald' };
    case 'tab_opened':
      return { label: 'Opened Tab', tone: 'blue' };
    case 'tab_closed':
      return { label: 'Closed Tab', tone: 'muted' };
    case 'tab_switched':
      return { label: 'Switched Tab', tone: 'blue' };
    default: {
      const label = humanizeToken(kind);
      return { label: label || 'Activity', tone: 'muted' };
    }
  }
}

export function formatRelativeActivityTime(iso: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return iso;
  }
  const diffSec = Math.floor((nowMs - parsed) / 1000);
  if (diffSec >= 0 && diffSec < 5) {
    return 'Just now';
  }
  if (diffSec >= 5 && diffSec < 60) {
    return `${diffSec}s ago`;
  }
  if (diffSec >= 60 && diffSec < 3600) {
    return `${Math.floor(diffSec / 60)}m ago`;
  }
  if (diffSec >= 3600 && diffSec < 86400) {
    return `${Math.floor(diffSec / 3600)}h ago`;
  }
  try {
    return new Date(parsed).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function formatActivityEvent(
  evt: HubActivityEvent,
  nowMs?: number,
): FormattedActivityEvent {
  const { label, tone } = formatActivityKindLabel(evt.kind);
  return {
    label,
    tone,
    relativeTime: formatRelativeActivityTime(evt.timestamp, nowMs),
  };
}
