import React, { useState } from 'react';
import type {
  LanTlsPin,
  PendingTlsApproval,
  TlsPinDecision,
  TlsPinScope,
} from '@fish/protocol';

export interface MultiHostPendingTlsApproval {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly approval: PendingTlsApproval;
}

export interface MultiHostLanTlsPin {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly pin: LanTlsPin;
}

export interface TlsPinDialogProps {
  open: boolean;
  pendingApprovals: readonly MultiHostPendingTlsApproval[];
  activePins: readonly MultiHostLanTlsPin[];
  onClose: () => void;
  onDecide: (nodeId: string, decision: TlsPinDecision) => Promise<void> | void;
  onRevokePin: (nodeId: string, origin: string) => Promise<void> | void;
}

function formatFingerprint(hex: string): string {
  return hex
    .toUpperCase()
    .replace(/(.{4})/g, '$1 ')
    .trim();
}

export const TlsPinDialog: React.FC<TlsPinDialogProps> = ({
  open,
  pendingApprovals,
  activePins,
  onClose,
  onDecide,
  onRevokePin,
}) => {
  const [scope, setScope] = useState<TlsPinScope>('session');
  const [ttlDays, setTtlDays] = useState<number>(30);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return null;
  }

  const current = pendingApprovals[0] ?? null;

  const handleDecision = async (item: MultiHostPendingTlsApproval, approved: boolean) => {
    const clampedTtl = Math.max(1, Math.min(30, Math.floor(ttlDays || 30)));
    setBusyKey(item.approval.approvalId);
    setError(null);
    try {
      await onDecide(item.nodeId, {
        approvalId: item.approval.approvalId,
        approved,
        scope,
        ...(approved && scope === 'persistent' ? { ttlDays: clampedTtl } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevoke = async (nodeId: string, origin: string) => {
    const key = `${nodeId}:${origin}`;
    setBusyKey(key);
    setError(null);
    try {
      await onRevokePin(nodeId, origin);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div
      className="ft-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tls-pin-dialog-title"
      data-testid="tls-pin-dialog"
    >
      <div className="ft-modal">
        <header className="ft-modal-header">
          <h2 id="tls-pin-dialog-title">Multi-Host LAN TLS Certificate Pinning</h2>
          <button
            type="button"
            className="ft-btn ft-btn-ghost"
            aria-label="Close TLS Pins dialog"
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div className="ft-modal-body">
          {current ? (
            <section className="ft-cert-card" aria-label="Pending LAN certificate approval">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="ft-badge ft-badge-needs_human">Pending LAN Approval</span>
                  <span className="ft-mini-chip ft-mini-chip-node" data-testid="tls-node-name">
                    {current.nodeName}
                  </span>
                </div>
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  {pendingApprovals.length} pending
                </span>
              </div>

              <div className="ft-kv-grid">
                <span className="ft-kv-label">Node</span>
                <span className="ft-kv-value">
                  {current.nodeName} ({current.nodeId})
                </span>

                <span className="ft-kv-label">Origin</span>
                <span className="ft-kv-value">{current.approval.origin}</span>

                <span className="ft-kv-label">Resolved IP</span>
                <span className="ft-kv-value">{current.approval.resolvedPrivateIp}</span>

                <span className="ft-kv-label">Subject</span>
                <span className="ft-kv-value">{current.approval.subject || '(none)'}</span>

                <span className="ft-kv-label">Issuer</span>
                <span className="ft-kv-value">{current.approval.issuer || '(none)'}</span>

                <span className="ft-kv-label">SANs</span>
                <span className="ft-kv-value">
                  {current.approval.sanList.length > 0
                    ? current.approval.sanList.join(', ')
                    : '(none)'}
                </span>

                <span className="ft-kv-label">Validity</span>
                <span className="ft-kv-value">
                  {current.approval.validFrom} .. {current.approval.validTo}
                </span>

                <span className="ft-kv-label">Leaf SHA-256</span>
                <span className="ft-kv-value" data-testid="tls-cert-sha256">
                  {formatFingerprint(current.approval.leafSha256)}
                </span>
              </div>

              <div className="ft-scope-toggle" role="radiogroup" aria-label="TLS pin duration">
                <label className={`ft-radio-card ${scope === 'session' ? 'is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="tls-pin-scope"
                    value="session"
                    checked={scope === 'session'}
                    onChange={() => setScope('session')}
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>Session-Only</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      In-memory pin cleared on Fish restart
                    </div>
                  </div>
                </label>

                <label className={`ft-radio-card ${scope === 'persistent' ? 'is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="tls-pin-scope"
                    value="persistent"
                    checked={scope === 'persistent'}
                    onChange={() => setScope('persistent')}
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>Persistent (TTL Days)</div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                      Bound to origin + private IP (1–30d)
                    </div>
                  </div>
                </label>
              </div>

              {scope === 'persistent' && (
                <div className="ft-field">
                  <label htmlFor="tls-ttl-days">Persistent TTL (days, 1–30)</label>
                  <input
                    id="tls-ttl-days"
                    type="number"
                    min={1}
                    max={30}
                    className="ft-input"
                    value={ttlDays}
                    onChange={(e) => setTtlDays(Number(e.target.value))}
                  />
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  className="ft-btn ft-btn-danger"
                  disabled={busyKey === current.approval.approvalId}
                  onClick={() => void handleDecision(current, false)}
                >
                  Reject
                </button>
                <button
                  type="button"
                  className="ft-btn ft-btn-emerald"
                  disabled={busyKey === current.approval.approvalId}
                  onClick={() => void handleDecision(current, true)}
                >
                  Approve &amp; Pin
                </button>
              </div>
            </section>
          ) : (
            <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
              No pending self-signed LAN certificate approvals across connected nodes.
            </p>
          )}

          {error && <p className="ft-error-text">{error}</p>}

          <section aria-label="Active LAN TLS pins">
            <h3 style={{ margin: '0 0 8px 0', fontSize: '13px', color: 'var(--text-secondary)' }}>
              Active LAN Pins ({activePins.length})
            </h3>
            {activePins.length === 0 ? (
              <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
                No active LAN TLS pins.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {activePins.map(({ nodeId, nodeName, pin }) => {
                  const rowKey = `${nodeId}:${pin.origin}`;
                  return (
                    <div key={rowKey} className="ft-card" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: '3px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className="ft-mini-chip ft-mini-chip-node">{nodeName}</span>
                          <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: '#a5f3fc' }}>
                            {pin.origin} ({pin.resolvedPrivateIp})
                          </span>
                        </div>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                          {pin.scope === 'persistent' ? 'Persistent' : 'Session-Only'} ·{' '}
                          {pin.leafSha256}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="ft-btn ft-btn-danger"
                        disabled={busyKey === rowKey}
                        onClick={() => void handleRevoke(nodeId, pin.origin)}
                      >
                        Revoke
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <footer className="ft-modal-footer">
          <button type="button" className="ft-btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
};
