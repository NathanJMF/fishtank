import type { NeedsHumanReason, PendingTlsApproval, SessionSummary } from '@fish/protocol';
import type { DashboardFocusSessionEvent } from './types.js';

export interface NativeNotificationLike {
  on(event: 'click', listener: () => void): void;
  show(): void;
  close?(): void;
}

export interface NotificationFactory {
  isSupported(): boolean;
  create(options: { title: string; body: string; urgency?: 'normal' | 'critical' | 'low' }): NativeNotificationLike;
}

export interface NotificationServiceOptions {
  readonly factory: NotificationFactory;
  readonly isWindowFocusedAndVisible: () => boolean;
  readonly getActiveTakeoverKey: () => string | null;
  readonly getNodeDisplayName: (nodeId: string) => string;
  readonly onFocusSession: (event: DashboardFocusSessionEvent) => void;
  readonly dedupWindowMs?: number;
}

function formatReasonLabel(reason: NeedsHumanReason | null): string {
  switch (reason) {
    case 'tls_pin':
      return 'LAN TLS Approval Needed';
    case 'auth_401':
      return 'HTTP Authentication Required';
    case 'captcha':
      return 'CAPTCHA Challenge';
    case 'mfa':
      return 'MFA / Verification Required';
    case 'payment':
      return 'Payment Confirmation Needed';
    case 'agent_request':
      return 'Agent Requested Assistance';
    default:
      return 'Human Attention Required';
  }
}

/**
 * Fires native Electron OS notifications when a background session enters `needs_human`
 * (TLS pin, HTTP 401 auth, CAPTCHA, MFA, or agent request), deduplicating bursts and
 * focusing/jumping directly to `(nodeId, sessionId)` on click.
 */
export class DashboardNotificationService {
  private readonly factory: NotificationFactory;
  private readonly isWindowFocusedAndVisible: () => boolean;
  private readonly getActiveTakeoverKey: () => string | null;
  private readonly getNodeDisplayName: (nodeId: string) => string;
  private readonly onFocusSession: (event: DashboardFocusSessionEvent) => void;
  private readonly dedupWindowMs: number;
  private readonly lastNotifiedAt = new Map<string, number>();

  constructor(options: NotificationServiceOptions) {
    this.factory = options.factory;
    this.isWindowFocusedAndVisible = options.isWindowFocusedAndVisible;
    this.getActiveTakeoverKey = options.getActiveTakeoverKey;
    this.getNodeDisplayName = options.getNodeDisplayName;
    this.onFocusSession = options.onFocusSession;
    this.dedupWindowMs = options.dedupWindowMs ?? 15_000;
  }

  notifyNeedsHuman(nodeId: string, session: SessionSummary): boolean {
    if (!this.factory.isSupported()) {
      return false;
    }

    const sessionKey = `${nodeId}:${session.sessionId}`;
    const activeTakeoverKey = this.getActiveTakeoverKey();
    const isViewingThisSession =
      this.isWindowFocusedAndVisible() && activeTakeoverKey === sessionKey;

    if (isViewingThisSession) {
      return false;
    }

    const reason = session.needsHumanReason ?? 'agent_request';
    const dedupKey = `${sessionKey}:${reason}`;
    const now = Date.now();
    const prevTs = this.lastNotifiedAt.get(dedupKey);
    if (prevTs !== undefined && now - prevTs < this.dedupWindowMs) {
      return false;
    }
    this.lastNotifiedAt.set(dedupKey, now);

    const nodeName = this.getNodeDisplayName(nodeId);
    const title = `Fishtank [${nodeName}] — ${formatReasonLabel(session.needsHumanReason)}`;
    const sessionLabel = session.title || session.label || session.sessionId;
    const detail = session.needsHumanMessage
      ? `${sessionLabel}: ${session.needsHumanMessage}`
      : `${sessionLabel} (${session.url || 'about:blank'})`;

    const notification = this.factory.create({
      title,
      body: detail.slice(0, 240),
      urgency: 'normal',
    });

    notification.on('click', () => {
      this.onFocusSession({
        nodeId,
        sessionId: session.sessionId,
        reason,
      });
    });

    notification.show();
    return true;
  }

  notifyTlsPending(nodeId: string, approval: PendingTlsApproval): boolean {
    if (!this.factory.isSupported()) {
      return false;
    }

    const dedupKey = `${nodeId}:${approval.sessionId}:tls_pin:${approval.approvalId}`;
    const now = Date.now();
    const prevTs = this.lastNotifiedAt.get(dedupKey);
    if (prevTs !== undefined && now - prevTs < this.dedupWindowMs) {
      return false;
    }
    this.lastNotifiedAt.set(dedupKey, now);

    const nodeName = this.getNodeDisplayName(nodeId);
    const notification = this.factory.create({
      title: `Fishtank [${nodeName}] — LAN TLS Approval Needed`,
      body: `${approval.origin} (${approval.resolvedPrivateIp}) awaiting certificate pin review.`,
      urgency: 'normal',
    });

    notification.on('click', () => {
      this.onFocusSession({
        nodeId,
        sessionId: approval.sessionId,
        reason: 'tls_pin',
      });
    });

    notification.show();
    return true;
  }

  clearSession(nodeId: string, sessionId: string): void {
    const prefix = `${nodeId}:${sessionId}:`;
    for (const key of [...this.lastNotifiedAt.keys()]) {
      if (key.startsWith(prefix)) {
        this.lastNotifiedAt.delete(key);
      }
    }
  }
}
