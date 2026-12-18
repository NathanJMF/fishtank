import React, { useState } from 'react';
import type { AdblockPolicyUpdate } from '@fish/protocol';
import type { NodeStateSnapshot } from '@fishtank/node-client';
import type {
  AddNodeInput,
  ApproveDiscoveredNodeInput,
  DashboardConfigSummary,
} from '../../preload/types.js';

export interface NodeManagerModalProps {
  open: boolean;
  nodes: readonly NodeStateSnapshot[];
  configSummary: DashboardConfigSummary | null;
  onClose: () => void;
  onRefreshNodes: () => Promise<void> | void;
  onAddNode: (input: AddNodeInput) => Promise<void> | void;
  onRemoveNode: (nodeId: string) => Promise<void> | void;
  onApproveDiscoveredNode: (input: ApproveDiscoveredNodeInput) => Promise<void> | void;
  onReconnectNode: (nodeId: string) => Promise<void> | void;
  onKeeperAutoPair: (nodeId: string) => Promise<void> | void;
  onKeeperClear: (nodeId: string) => Promise<void> | void;
  onUpdateAdblockPolicy: (nodeId: string, update: AdblockPolicyUpdate) => Promise<void> | void;
}

function layerLabel(layer: NodeStateSnapshot['layer']): string {
  switch (layer) {
    case 'layer1_static':
      return 'Layer 1 Static';
    case 'layer2_local':
      return 'Layer 2 Local Auto-Detect';
    case 'layer3_discovered':
      return 'Layer 3 Discovered';
  }
}

export const NodeManagerModal: React.FC<NodeManagerModalProps> = ({
  open,
  nodes,
  configSummary,
  onClose,
  onRefreshNodes,
  onAddNode,
  onRemoveNode,
  onApproveDiscoveredNode,
  onReconnectNode,
  onKeeperAutoPair,
  onKeeperClear,
  onUpdateAdblockPolicy,
}) => {
  // Add Static Node form state
  const [nodeId, setNodeId] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('https://10.10.0.20:17421');
  const [tlsMode, setTlsMode] = useState<'pinned_sha256' | 'fish_server_ca'>('pinned_sha256');
  const [leafSha256, setLeafSha256] = useState('');
  const [caCertPath, setCaCertPath] = useState('');
  const [authMode, setAuthMode] = useState<'bearer' | 'mtls' | 'token_file'>('bearer');
  const [bearerToken, setBearerToken] = useState('');
  const [tokenFilePath, setTokenFilePath] = useState('');
  const [certPath, setCertPath] = useState('');
  const [keyPath, setKeyPath] = useState('');
  const [passphrase, setPassphrase] = useState('');

  // Pending TOFU approval draft state keyed by nodeId
  const [approvalPins, setApprovalPins] = useState<Record<string, string>>({});
  const [approvalTokens, setApprovalTokens] = useState<Record<string, string>>({});

  // Adblock bypass domains draft state keyed by nodeId
  const [adblockDrafts, setAdblockDrafts] = useState<Record<string, string>>({});

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return null;
  }

  const configuredAndLocalNodes = nodes.filter((n) => n.status !== 'pending_approval');
  const pendingApprovalNodes = nodes.filter((n) => n.status === 'pending_approval');

  const runAction = async (fn: () => Promise<void> | void) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddStaticNode = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction(async () => {
      const tls =
        tlsMode === 'pinned_sha256'
          ? { mode: 'pinned_sha256' as const, leafSha256: leafSha256.trim().toLowerCase() }
          : { mode: 'fish_server_ca' as const, caCertPath: caCertPath.trim(), requireFishNodeOu: true };

      const auth =
        authMode === 'bearer'
          ? { mode: 'bearer' as const, token: bearerToken.trim() }
          : authMode === 'token_file'
            ? { mode: 'token_file' as const, tokenFilePath: tokenFilePath.trim() }
            : {
                mode: 'mtls' as const,
                certPath: certPath.trim(),
                keyPath: keyPath.trim(),
                ...(passphrase.trim() ? { passphrase: passphrase.trim() } : {}),
              };

      await onAddNode({
        nodeId: nodeId.trim(),
        name: name.trim(),
        url: url.trim(),
        tls,
        auth,
      });

      setNodeId('');
      setName('');
      setLeafSha256('');
      setBearerToken('');
      setPassphrase('');
    });
  };

  const handleApproveTofu = async (node: NodeStateSnapshot) => {
    const pin = (approvalPins[node.nodeId] ?? node.pendingApproval?.certSha256 ?? '')
      .trim()
      .toLowerCase();
    const token = (approvalTokens[node.nodeId] ?? '').trim();

    await runAction(async () => {
      await onApproveDiscoveredNode({
        nodeId: node.nodeId,
        name: node.name,
        leafSha256: pin,
        auth: {
          mode: 'bearer',
          token,
        },
      });
    });
  };

  return (
    <div
      className="ft-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="node-manager-title"
      data-testid="node-manager-modal"
    >
      <div className="ft-modal" style={{ maxWidth: '780px' }}>
        <header className="ft-modal-header">
          <h2 id="node-manager-title">Fish Node Manager &amp; Discovery</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              className="ft-btn ft-btn-sm"
              disabled={busy}
              onClick={() => void runAction(() => onRefreshNodes())}
            >
              Refresh Discovery
            </button>
            <button
              type="button"
              className="ft-btn ft-btn-ghost"
              aria-label="Close Node Manager"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </header>

        <div className="ft-modal-body">
          {error && (
            <p className="ft-error-text" data-testid="node-manager-error">
              {error}
            </p>
          )}

          {/* Layer 3 Discovered (Pending Approval) */}
          <section aria-label="Discovered Nodes Pending Approval">
            <h3 style={{ margin: '0 0 8px 0', fontSize: '13px', color: '#fde68a' }}>
              Discovered (Pending Approval) ({pendingApprovalNodes.length})
            </h3>
            {pendingApprovalNodes.length === 0 ? (
              <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
                No unapproved Layer 3 discovered nodes waiting for TOFU pinning.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {pendingApprovalNodes.map((node) => {
                  const pinValue =
                    approvalPins[node.nodeId] ?? node.pendingApproval?.certSha256 ?? '';
                  const tokenValue = approvalTokens[node.nodeId] ?? '';
                  return (
                    <div
                      key={node.nodeId}
                      className="ft-cert-card"
                      data-testid={`pending-node-${node.nodeId}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong>
                          {node.name} ({node.nodeId})
                        </strong>
                        <span className="ft-badge ft-badge-needs_human">Pending TOFU Approval</span>
                      </div>
                      <div className="ft-kv-grid">
                        <span className="ft-kv-label">URL</span>
                        <span className="ft-kv-value">{node.url}</span>
                        <span className="ft-kv-label">Announced Host</span>
                        <span className="ft-kv-value">
                          {node.pendingApproval?.announcedHost ?? '(unknown)'}
                        </span>
                      </div>
                      <div className="ft-form-row">
                        <div className="ft-field">
                          <label htmlFor={`approve-pin-${node.nodeId}`}>Leaf SHA-256 Pin</label>
                          <input
                            id={`approve-pin-${node.nodeId}`}
                            className="ft-input"
                            placeholder="64 lowercase hex chars"
                            value={pinValue}
                            onChange={(e) =>
                              setApprovalPins((prev) => ({
                                ...prev,
                                [node.nodeId]: e.target.value,
                              }))
                            }
                          />
                        </div>
                        <div className="ft-field">
                          <label htmlFor={`approve-token-${node.nodeId}`}>Owner Token (fown_...)</label>
                          <input
                            id={`approve-token-${node.nodeId}`}
                            type="password"
                            className="ft-input"
                            placeholder="fown_..."
                            value={tokenValue}
                            onChange={(e) =>
                              setApprovalTokens((prev) => ({
                                ...prev,
                                [node.nodeId]: e.target.value,
                              }))
                            }
                          />
                        </div>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="ft-btn ft-btn-emerald"
                          disabled={busy}
                          data-testid={`approve-node-btn-${node.nodeId}`}
                          onClick={() => void handleApproveTofu(node)}
                        >
                          Approve &amp; Pin Node
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Configured Layer 1 Static + Layer 2 Local Auto-Detected Nodes */}
          <section aria-label="Configured and Local Nodes">
            <h3 style={{ margin: '0 0 8px 0', fontSize: '13px', color: 'var(--text-secondary)' }}>
              Active &amp; Configured Nodes ({configuredAndLocalNodes.length})
            </h3>
            {configuredAndLocalNodes.length === 0 ? (
              <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-muted)' }}>
                No static or local Fish nodes configured yet.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {configuredAndLocalNodes.map((node) => {
                  const adblock = node.nodeInfo?.adblock;
                  const bypassDraft =
                    adblockDrafts[node.nodeId] ?? (adblock?.bypassDomains.join(', ') ?? '');
                  const keeperState = node.nodeInfo?.keeperStatus.state ?? 'unpaired';
                  const isStatic = node.layer === 'layer1_static';

                  return (
                    <div
                      key={node.nodeId}
                      className="ft-card"
                      data-testid={`configured-node-${node.nodeId}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                        <div>
                          <strong>{node.name}</strong>{' '}
                          <span style={{ color: 'var(--text-muted)', fontSize: '11.5px' }}>
                            ({node.nodeId}) · {layerLabel(node.layer)} · {node.url}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className="ft-badge ft-badge-idle">{node.status}</span>
                          <button
                            type="button"
                            className="ft-btn ft-btn-sm"
                            disabled={busy}
                            onClick={() => void runAction(() => onReconnectNode(node.nodeId))}
                          >
                            Reconnect
                          </button>
                          {isStatic && (
                            <button
                              type="button"
                              className="ft-btn ft-btn-sm ft-btn-danger"
                              disabled={busy}
                              data-testid={`remove-node-btn-${node.nodeId}`}
                              onClick={() => void runAction(() => onRemoveNode(node.nodeId))}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </div>

                      {node.lastError && <p className="ft-error-text">{node.lastError}</p>}

                      {node.status === 'online' && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          {/* Remote Keeper Auto-Pair / Clear */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                            <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                              Keeper Status: <strong>{keeperState}</strong>
                            </span>
                            <div style={{ display: 'flex', gap: '6px' }}>
                              <button
                                type="button"
                                className="ft-btn ft-btn-sm ft-btn-primary"
                                disabled={busy}
                                data-testid={`modal-keeper-autopair-${node.nodeId}`}
                                onClick={() => void runAction(() => onKeeperAutoPair(node.nodeId))}
                              >
                                Auto-Pair Keeper
                              </button>
                              <button
                                type="button"
                                className="ft-btn ft-btn-sm"
                                disabled={busy}
                                data-testid={`modal-keeper-clear-${node.nodeId}`}
                                onClick={() => void runAction(() => onKeeperClear(node.nodeId))}
                              >
                                Clear Keeper
                              </button>
                            </div>
                          </div>

                          {/* Per-Node Adblock Policy */}
                          {adblock && (
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                                <input
                                  type="checkbox"
                                  checked={adblock.enabled}
                                  data-testid={`adblock-toggle-${node.nodeId}`}
                                  onChange={(e) =>
                                    void runAction(() =>
                                      onUpdateAdblockPolicy(node.nodeId, {
                                        enabled: e.target.checked,
                                      }),
                                    )
                                  }
                                />
                                Adblock Enabled ({adblock.totalBlocked} blocked)
                              </label>

                              <input
                                type="text"
                                className="ft-input"
                                style={{ flex: 1, minWidth: '180px' }}
                                aria-label={`Bypass domains for ${node.name}`}
                                placeholder="Bypass domains (comma-separated, e.g. example.com)"
                                value={bypassDraft}
                                onChange={(e) =>
                                  setAdblockDrafts((prev) => ({
                                    ...prev,
                                    [node.nodeId]: e.target.value,
                                  }))
                                }
                              />

                              <button
                                type="button"
                                className="ft-btn ft-btn-sm"
                                disabled={busy}
                                data-testid={`adblock-save-${node.nodeId}`}
                                onClick={() => {
                                  const domains = bypassDraft
                                    .split(',')
                                    .map((d) => d.trim())
                                    .filter((d) => d.length > 0);
                                  void runAction(() =>
                                    onUpdateAdblockPolicy(node.nodeId, {
                                      bypassDomains: domains,
                                    }),
                                  );
                                }}
                              >
                                Save Bypass
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Add Layer 1 Static Node Form */}
          <section aria-label="Add Static Fish Node">
            <h3 style={{ margin: '0 0 8px 0', fontSize: '13px', color: 'var(--text-secondary)' }}>
              Add Static Fish Node (Layer 1)
            </h3>
            <form className="ft-card" onSubmit={(e) => void handleAddStaticNode(e)}>
              <div className="ft-form-row">
                <div className="ft-field">
                  <label htmlFor="add-node-id">Node ID</label>
                  <input
                    id="add-node-id"
                    className="ft-input"
                    required
                    placeholder="node-alpha"
                    value={nodeId}
                    onChange={(e) => setNodeId(e.target.value)}
                  />
                </div>
                <div className="ft-field">
                  <label htmlFor="add-node-name">Display Name</label>
                  <input
                    id="add-node-name"
                    className="ft-input"
                    required
                    placeholder="Worker Node Alpha"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
              </div>

              <div className="ft-field">
                <label htmlFor="add-node-url">Owner Plane HTTPS URL</label>
                <input
                  id="add-node-url"
                  className="ft-input"
                  required
                  placeholder="https://10.10.0.20:17421"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </div>

              <div className="ft-form-row">
                <div className="ft-field">
                  <label htmlFor="add-node-tls-mode">TLS Trust Mode</label>
                  <select
                    id="add-node-tls-mode"
                    className="ft-select"
                    value={tlsMode}
                    onChange={(e) =>
                      setTlsMode(e.target.value as 'pinned_sha256' | 'fish_server_ca')
                    }
                  >
                    <option value="pinned_sha256">Pinned Leaf SHA-256</option>
                    <option value="fish_server_ca">Fish Server CA PEM</option>
                  </select>
                </div>

                <div className="ft-field">
                  <label htmlFor="add-node-auth-mode">Authentication Mode</label>
                  <select
                    id="add-node-auth-mode"
                    className="ft-select"
                    value={authMode}
                    onChange={(e) =>
                      setAuthMode(e.target.value as 'bearer' | 'mtls' | 'token_file')
                    }
                  >
                    <option value="bearer">Owner Bearer Token (safeStorage encrypted)</option>
                    <option value="mtls">Owner Client CA mTLS</option>
                    <option value="token_file">Local 0600 Token File</option>
                  </select>
                </div>
              </div>

              {tlsMode === 'pinned_sha256' ? (
                <div className="ft-field">
                  <label htmlFor="add-node-sha256">Leaf Certificate SHA-256 (64 hex chars)</label>
                  <input
                    id="add-node-sha256"
                    className="ft-input"
                    required
                    placeholder="64 lowercase hex characters"
                    value={leafSha256}
                    onChange={(e) => setLeafSha256(e.target.value)}
                  />
                </div>
              ) : (
                <div className="ft-field">
                  <label htmlFor="add-node-ca-path">Fish Server CA PEM Path</label>
                  <input
                    id="add-node-ca-path"
                    className="ft-input"
                    required
                    placeholder="/path/to/fish-server-ca.pem"
                    value={caCertPath}
                    onChange={(e) => setCaCertPath(e.target.value)}
                  />
                </div>
              )}

              {authMode === 'bearer' && (
                <div className="ft-field">
                  <label htmlFor="add-node-bearer">Owner Bearer Token (fown_...)</label>
                  <input
                    id="add-node-bearer"
                    type="password"
                    className="ft-input"
                    required
                    placeholder="fown_<64-hex>"
                    value={bearerToken}
                    onChange={(e) => setBearerToken(e.target.value)}
                  />
                </div>
              )}

              {authMode === 'token_file' && (
                <div className="ft-field">
                  <label htmlFor="add-node-token-file">Owner Token File Path (0600)</label>
                  <input
                    id="add-node-token-file"
                    className="ft-input"
                    required
                    placeholder="~/.fish/owner-token"
                    value={tokenFilePath}
                    onChange={(e) => setTokenFilePath(e.target.value)}
                  />
                </div>
              )}

              {authMode === 'mtls' && (
                <div className="ft-form-row">
                  <div className="ft-field">
                    <label htmlFor="add-node-cert">Client Cert Path</label>
                    <input
                      id="add-node-cert"
                      className="ft-input"
                      required
                      value={certPath}
                      onChange={(e) => setCertPath(e.target.value)}
                    />
                  </div>
                  <div className="ft-field">
                    <label htmlFor="add-node-key">Client Key Path (0600)</label>
                    <input
                      id="add-node-key"
                      className="ft-input"
                      required
                      value={keyPath}
                      onChange={(e) => setKeyPath(e.target.value)}
                    />
                  </div>
                  <div className="ft-field">
                    <label htmlFor="add-node-passphrase">Key Passphrase (optional)</label>
                    <input
                      id="add-node-passphrase"
                      type="password"
                      className="ft-input"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                    />
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="submit"
                  className="ft-btn ft-btn-primary"
                  disabled={busy}
                  data-testid="add-static-node-submit"
                >
                  Add Static Node
                </button>
              </div>
            </form>
          </section>

          {configSummary && (
            <section aria-label="Discovery Policy Summary" style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              Allowed Node CIDRs: <code>{configSummary.allowedNodeCidrs.join(', ') || '(default RFC1918)'}</code> ·
              Layer 3 Discovery: <strong>{configSummary.discoveryEnabled ? 'Enabled' : 'Disabled'}</strong> ·
              safeStorage: <strong>{configSummary.safeStorageAvailable ? 'Available' : 'Unavailable'}</strong>
            </section>
          )}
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
