import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import WebSocket, { type RawData } from 'ws';
import { z } from 'zod';
import {
  AGENT_POINTER_CAPABILITY,
  AdblockPolicyUpdateSchema,
  AdblockStatsSchema,
  BinaryFrameError,
  ConsumerPairStatusSchema,
  LanTlsPinSchema,
  OWNER_PROTOCOL_HEADER,
  OWNER_PROTOCOL_MAJOR,
  OWNER_PROTOCOL_MINOR,
  OWNER_WS_SUBPROTOCOL,
  OpenActivityEventSchema,
  OwnerErrorSchema,
  OwnerNavigateRequestSchema,
  OwnerNavigateResponseSchema,
  OwnerNodeInfoSchema,
  OwnerSessionCreateRequestSchema,
  OwnerSessionCreateResponseSchema,
  OwnerSessionListResponseSchema,
  OwnerSessionPauseRequestSchema,
  OwnerSessionPauseResponseSchema,
  OwnerSessionResumeResponseSchema,
  OwnerTabActivateResponseSchema,
  OwnerTabCloseResponseSchema,
  OwnerTabCreateRequestSchema,
  OwnerTabCreateResponseSchema,
  OwnerTabListResponseSchema,
  OwnerTokenCreateRequestSchema,
  OwnerTokenCreateResponseSchema,
  OwnerTokenInfoSchema,
  OwnerWsClientMessageSchema,
  PendingTlsApprovalSchema,
  SHA256_HEX_REGEX,
  SessionIdSchema,
  TabIdSchema,
  TlsPinDecisionSchema,
  decodeBinaryFrame,
  safeParseOwnerWsServerMessage,
  type AdblockPolicyUpdate,
  type AdblockStats,
  type AgentPointerPayload,
  type ConsumerPairStatus,
  type LanTlsPin,
  type NodeMetricsPayload,
  type OpenActivityEvent,
  type OwnerError,
  type OwnerErrorCode,
  type OwnerNavigateRequest,
  type OwnerNavigateResponse,
  type OwnerNodeInfo,
  type OwnerSessionCreateRequest,
  type OwnerTabActivateResponse,
  type OwnerTabCloseResponse,
  type OwnerTabCreateRequestInput,
  type OwnerTabCreateResponse,
  type OwnerTabListResponse,
  type OwnerTokenCreateRequest,
  type OwnerTokenCreateResponse,
  type OwnerTokenInfo,
  type OwnerWsClientMessage,
  type OwnerWsServerMessage,
  type PendingTlsApproval,
  type SessionSummary,
  type StreamTier,
  type TakeoverCursorPayload,
  type TakeoverFileChooserOpenedPayload,
  type TakeoverRevokedPayload,
  type TakeoverSelectOpenedPayload,
  type TakeoverStatePayload,
  type TlsPinDecision,
  type Viewport,
} from '@fish/protocol';
import {
  CredentialProviderError,
  type NodeOriginLayer,
  type ResolvedNodeCredentials,
} from './credential-provider.js';

export type NodeTlsConfig =
  | {
      readonly mode: 'pinned_sha256';
      readonly leafSha256: string;
    }
  | {
      readonly mode: 'fish_server_ca';
      readonly caPem: string;
      readonly requireFishNodeOu?: boolean;
    };

export type FishClientConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'auth_failed'
  | 'closed';

export interface FishClientFrameEvent {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly timestampMs: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly flags: number;
  readonly immediateCapture: boolean;
  readonly takeoverTier: boolean;
  readonly jpegBytes: Uint8Array;
}

export interface ActiveTakeoverLease {
  readonly sessionId: string;
  readonly leaseId: string;
  readonly takeoverId: string;
  readonly controlEpoch: number;
  readonly leaseExpiresAt: string;
  readonly viewport: Viewport;
}

export interface TlsDecideResult {
  readonly approved: boolean;
  readonly pin?: LanTlsPin | null;
}

export class FishTlsPinMismatchError extends Error {
  readonly code = 'tls_pin_mismatch' as const;
  readonly expectedSha256: string;
  readonly actualSha256: string | null;

  constructor(expectedSha256: string, actualSha256: string | null, message?: string) {
    super(
      message ??
        `TLS leaf certificate SHA-256 pin mismatch: expected ${expectedSha256}, got ${actualSha256 ?? '<none>'}`,
    );
    this.name = 'FishTlsPinMismatchError';
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export class FishTlsIdentityError extends Error {
  readonly code = 'tls_identity_failed' as const;

  constructor(message: string) {
    super(message);
    this.name = 'FishTlsIdentityError';
  }
}

export class FishHttpError extends Error {
  readonly statusCode: number;
  readonly code: OwnerErrorCode | 'http_error' | 'invalid_response';
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: OwnerErrorCode | 'http_error' | 'invalid_response',
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FishHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export class FishWsError extends Error {
  readonly code: OwnerErrorCode | 'ws_not_connected' | 'ws_timeout' | 'protocol_error';
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: OwnerErrorCode | 'ws_not_connected' | 'ws_timeout' | 'protocol_error',
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FishWsError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface FishClientOptions {
  readonly nodeId: string;
  readonly url: string;
  readonly layer: NodeOriginLayer;
  readonly tls: NodeTlsConfig;
  readonly credentials?: ResolvedNodeCredentials;
  readonly clientId?: string;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly httpTimeoutMs?: number;
  readonly welcomeTimeoutMs?: number;
  readonly takeoverAcquireTimeoutMs?: number;
  readonly takeoverHeartbeatIntervalMs?: number;
  readonly takeoverGraceWindowMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly autoReconnect?: boolean;
  readonly onUnknownMessage?: (type: string, raw: Record<string, unknown>) => void;
  readonly onProtocolWarning?: (message: string, details?: unknown) => void;
}

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_WELCOME_TIMEOUT_MS = 5_000;
const DEFAULT_TAKEOVER_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_TAKEOVER_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_TAKEOVER_GRACE_WINDOW_MS = 45_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 15_000;
const MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024;
const CLIENT_CAPABILITIES = [
  'binary_frames_v1',
  'select_popover_v1',
  'tabs.v1',
  AGENT_POINTER_CAPABILITY,
] as const;

const TERMINAL_WS_CLOSE_CODES = new Set<number>([4001, 4002, 4003]);

/**
 * Computes canonical lowercase 64-hex SHA-256 fingerprint of a DER-encoded X.509 certificate.
 */
export function computeCertSha256(der: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * Checks whether an X.509 peer certificate carries an exact `OU=fish-node` subject attribute.
 */
export function peerCertHasFishNodeOu(cert: tls.PeerCertificate): boolean {
  const ou = (cert.subject as Record<string, string | string[] | undefined> | undefined)?.OU;
  if (ou === 'fish-node') {
    return true;
  }
  if (Array.isArray(ou) && ou.includes('fish-node')) {
    return true;
  }
  if (cert.raw && cert.raw.byteLength > 0) {
    try {
      const x509 = new crypto.X509Certificate(cert.raw);
      const lines = x509.subject.split(/\r?\n/);
      return lines.some((line) => line.trim() === 'OU=fish-node');
    } catch {
      return false;
    }
  }
  return false;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a, 'ascii');
  const bufB = Buffer.from(b, 'ascii');
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Custom `https.Agent` enforcing mandatory TLS 1.3 and either:
 * - `pinned_sha256`: fail-closed peer leaf SHA-256 verification BEFORE yielding the socket
 *   to `https.request`/`ws` (so zero HTTP headers or Bearer tokens are ever transmitted to
 *   a peer with a mismatched certificate), OR
 * - `fish_server_ca`: strict CA chain + `tls.checkServerIdentity` IP/DNS SAN verification
 *   + optional `OU=fish-node` subject check.
 *
 * Optional mTLS `cert`/`key`/`passphrase` are passed directly into TLS socket options
 * (never via `NODE_OPTIONS`).
 */
export function createFishTlsAgent(
  tlsConfig: NodeTlsConfig,
  credentials?: ResolvedNodeCredentials,
): https.Agent {
  if (tlsConfig.mode === 'pinned_sha256') {
    if (!SHA256_HEX_REGEX.test(tlsConfig.leafSha256)) {
      throw new FishTlsIdentityError(
        'pinned_sha256 leafSha256 must be an exact 64-character lowercase hexadecimal digest',
      );
    }
  } else if (tlsConfig.caPem.trim().length === 0) {
    throw new FishTlsIdentityError('fish_server_ca caPem must not be empty');
  }

  const mtlsOptions: Partial<tls.ConnectionOptions> = credentials?.mtls
    ? {
        cert: credentials.mtls.cert,
        key: credentials.mtls.key,
        ...(credentials.mtls.passphrase
          ? { passphrase: credentials.mtls.passphrase.toString('utf8') }
          : {}),
      }
    : {};

  if (tlsConfig.mode === 'fish_server_ca') {
    return new https.Agent({
      keepAlive: true,
      maxCachedSessions: 0,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      ca: [tlsConfig.caPem],
      ...mtlsOptions,
      checkServerIdentity(hostname: string, cert: tls.PeerCertificate): Error | undefined {
        const identityErr = tls.checkServerIdentity(hostname, cert);
        if (identityErr) {
          return identityErr;
        }
        if (tlsConfig.requireFishNodeOu && !peerCertHasFishNodeOu(cert)) {
          return new FishTlsIdentityError(
            'Peer certificate is missing required subject attribute OU=fish-node',
          );
        }
        return undefined;
      },
    });
  }

  // pinned_sha256 mode: verify peer DER leaf SHA-256 BEFORE handing the socket back to http/ws.
  const expectedSha256 = tlsConfig.leafSha256;

  class PinnedSha256HttpsAgent extends https.Agent {
    constructor() {
      super({
        keepAlive: true,
        maxCachedSessions: 0,
        minVersion: 'TLSv1.3',
        rejectUnauthorized: false,
        ...mtlsOptions,
      });
    }

    override createConnection(
      options: https.RequestOptions,
      callback?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      const host = String(options.host ?? options.hostname ?? '127.0.0.1');
      const port = Number(options.port ?? 443);
      const servername = net.isIP(host) === 0 ? host : undefined;

      const socket = tls.connect({
        host,
        port,
        ...(servername ? { servername } : {}),
        minVersion: 'TLSv1.3',
        rejectUnauthorized: false,
        ...mtlsOptions,
      });

      const verifyPeerPin = (): Error | null => {
        const protocol = socket.getProtocol();
        if (protocol !== 'TLSv1.3') {
          return new FishTlsIdentityError(
            `Expected TLSv1.3 connection, negotiated ${protocol ?? '<none>'}`,
          );
        }
        const peer = socket.getPeerCertificate(false);
        if (!peer || !peer.raw || peer.raw.byteLength === 0) {
          return new FishTlsPinMismatchError(
            expectedSha256,
            null,
            'Peer presented no leaf certificate during TLS handshake',
          );
        }
        const actual = computeCertSha256(peer.raw);
        if (!timingSafeHexEqual(actual, expectedSha256)) {
          return new FishTlsPinMismatchError(expectedSha256, actual);
        }
        return null;
      };

      if (typeof callback === 'function') {
        let settled = false;
        const finish = (err: Error | null, verifiedSocket?: tls.TLSSocket): void => {
          if (settled) {
            return;
          }
          settled = true;
          socket.removeListener('error', onError);
          socket.removeListener('secureConnect', onSecureConnect);
          callback(err, (verifiedSocket ?? undefined) as unknown as Duplex);
        };

        const onError = (err: Error): void => {
          finish(err);
        };

        const onSecureConnect = (): void => {
          const pinErr = verifyPeerPin();
          if (pinErr) {
            finish(pinErr);
            socket.on('error', () => {
              // Absorbs teardown errors after callback(pinErr) has already been invoked.
            });
            socket.destroy();
            return;
          }
          finish(null, socket);
        };

        socket.once('error', onError);
        socket.once('secureConnect', onSecureConnect);
        // Returning undefined tells Node's http.Agent to wait for `callback(err, socket)`
        // before attaching the ClientRequest or flushing any HTTP headers/Authorization tokens.
        return undefined;
      }

      socket.once('secureConnect', () => {
        const pinErr = verifyPeerPin();
        if (pinErr) {
          socket.destroy(pinErr);
        }
      });

      return socket;
    }
  }

  return new PinnedSha256HttpsAgent();
}

function normalizeNodeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Fish node URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Fish Owner Plane requires https:// URL, got ${parsed.protocol}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Fish node URL must not embed credentials');
  }
  return parsed;
}

function parseEnvelopeArray<S extends z.ZodTypeAny>(
  raw: unknown,
  keys: readonly string[],
  itemSchema: S,
): Array<z.output<S>> {
  let candidate: unknown = raw;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const key of keys) {
      if (key in record) {
        candidate = record[key];
        break;
      }
    }
  }
  return z.array(itemSchema).parse(candidate);
}

function parseEnvelopeObject<S extends z.ZodTypeAny>(
  raw: unknown,
  keys: readonly string[],
  schema: S,
): z.output<S> {
  let candidate: unknown = raw;
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const key of keys) {
      if (key in record && record[key] !== null && typeof record[key] === 'object') {
        candidate = record[key];
        break;
      }
    }
  }
  return schema.parse(candidate);
}

interface PendingTakeoverRequest {
  readonly sessionId: string;
  readonly takeoverId: string;
  readonly resolve: (lease: ActiveTakeoverLease) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingReleaseRequest {
  readonly sessionId: string;
  readonly leaseId: string;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface GraceDisconnectedTakeover {
  readonly sessionId: string;
  readonly takeoverId: string;
  readonly disconnectedAt: number;
}

export type FishClientWelcomeMessage = Extract<OwnerWsServerMessage, { type: 'welcome' }>;

export interface FishClientEventMap {
  stateChange: [state: FishClientConnectionState, error?: Error];
  connected: [welcome: FishClientWelcomeMessage];
  disconnected: [code: number, reason: string];
  welcome: [welcome: FishClientWelcomeMessage];
  frame: [frame: FishClientFrameEvent];
  message: [message: OwnerWsServerMessage];
  unknownMessage: [type: string, raw: Record<string, unknown>];
  serverError: [error: Extract<OwnerWsServerMessage, { type: 'error' }>];
  'sessions.snapshot': [msg: Extract<OwnerWsServerMessage, { type: 'sessions.snapshot' }>];
  'session.updated': [msg: Extract<OwnerWsServerMessage, { type: 'session.updated' }>];
  'session.closed': [msg: Extract<OwnerWsServerMessage, { type: 'session.closed' }>];
  'privacy.mask': [msg: Extract<OwnerWsServerMessage, { type: 'privacy.mask' }>];
  'tls.pending': [msg: Extract<OwnerWsServerMessage, { type: 'tls.pending' }>];
  'tls.resolved': [msg: Extract<OwnerWsServerMessage, { type: 'tls.resolved' }>];
  'dialog.opened': [msg: Extract<OwnerWsServerMessage, { type: 'dialog.opened' }>];
  'dialog.closed': [msg: Extract<OwnerWsServerMessage, { type: 'dialog.closed' }>];
  'auth401.pending': [msg: Extract<OwnerWsServerMessage, { type: 'auth401.pending' }>];
  'auth401.resolved': [msg: Extract<OwnerWsServerMessage, { type: 'auth401.resolved' }>];
  'activity.event': [msg: Extract<OwnerWsServerMessage, { type: 'activity.event' }>];
  'takeover.acquired': [lease: ActiveTakeoverLease];
  'takeover.reattached': [lease: ActiveTakeoverLease];
  'takeover.released': [msg: Extract<OwnerWsServerMessage, { type: 'takeover.released' }>];
  'takeover.state': [msg: TakeoverStatePayload];
  'takeover.revoked': [msg: TakeoverRevokedPayload];
  'takeover.cursor': [msg: TakeoverCursorPayload];
  'takeover.select_opened': [msg: TakeoverSelectOpenedPayload];
  'takeover.file_chooser_opened': [msg: TakeoverFileChooserOpenedPayload];
  'agent.pointer': [msg: AgentPointerPayload];
  'node.metrics': [msg: NodeMetricsPayload];
  pong: [msg: Extract<OwnerWsServerMessage, { type: 'pong' }>];
  error: [err: Error];
}

export class FishClient extends EventEmitter<FishClientEventMap> {
  readonly nodeId: string;
  readonly baseUrl: URL;
  readonly layer: NodeOriginLayer;
  readonly clientId: string;
  readonly clientName: string;
  readonly clientVersion: string;

  private readonly tlsConfig: NodeTlsConfig;
  private readonly credentials?: ResolvedNodeCredentials;
  private readonly httpsAgent: https.Agent;
  private readonly httpTimeoutMs: number;
  private readonly welcomeTimeoutMs: number;
  private readonly takeoverAcquireTimeoutMs: number;
  private readonly takeoverHeartbeatIntervalMs: number;
  private readonly takeoverGraceWindowMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly autoReconnect: boolean;
  private readonly onUnknownMessage?: (type: string, raw: Record<string, unknown>) => void;
  private readonly onProtocolWarning?: (message: string, details?: unknown) => void;

  private ws: WebSocket | null = null;
  private state: FishClientConnectionState = 'disconnected';
  private welcomeReceived = false;
  private welcomeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manualDisconnect = false;
  private closed = false;

  private activeTakeover: ActiveTakeoverLease | null = null;
  private takeoverHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private graceTakeover: GraceDisconnectedTakeover | null = null;
  private pendingReattachTakeoverId: string | null = null;
  private pendingAcquire: PendingTakeoverRequest | null = null;
  private pendingRelease: PendingReleaseRequest | null = null;
  private pendingConnectResolvers: Array<{
    resolve: (welcome: FishClientWelcomeMessage) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(options: FishClientOptions) {
    super();
    this.nodeId = options.nodeId;
    this.baseUrl = normalizeNodeUrl(options.url);
    this.layer = options.layer;
    this.tlsConfig = options.tls;
    this.credentials = options.credentials;

    // Defense-in-depth Layer 3 zero-Bearer guard.
    if (this.layer === 'layer3_discovered' && this.credentials?.mode === 'bearer') {
      throw new CredentialProviderError(
        'bearer_forbidden_on_layer3',
        `FishClient refuses Bearer credentials on Layer 3 discovered node "${this.nodeId}"`,
      );
    }

    this.clientId = options.clientId ?? `fishtank-${crypto.randomBytes(6).toString('hex')}`;
    this.clientName = options.clientName ?? 'Fishtank Global View';
    this.clientVersion = options.clientVersion ?? '0.4.1';
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.welcomeTimeoutMs = options.welcomeTimeoutMs ?? DEFAULT_WELCOME_TIMEOUT_MS;
    this.takeoverAcquireTimeoutMs =
      options.takeoverAcquireTimeoutMs ?? DEFAULT_TAKEOVER_ACQUIRE_TIMEOUT_MS;
    this.takeoverHeartbeatIntervalMs =
      options.takeoverHeartbeatIntervalMs ?? DEFAULT_TAKEOVER_HEARTBEAT_INTERVAL_MS;
    this.takeoverGraceWindowMs = options.takeoverGraceWindowMs ?? DEFAULT_TAKEOVER_GRACE_WINDOW_MS;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.onUnknownMessage = options.onUnknownMessage;
    this.onProtocolWarning = options.onProtocolWarning;

    this.httpsAgent = createFishTlsAgent(this.tlsConfig, this.credentials);
  }

  getState(): FishClientConnectionState {
    return this.state;
  }

  isConnected(): boolean {
    return this.state === 'online' && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getActiveTakeover(): ActiveTakeoverLease | null {
    return this.activeTakeover;
  }

  getWsBinaryType(): WebSocket['binaryType'] | null {
    return this.ws ? this.ws.binaryType : null;
  }

  // --- Owner HTTP API Methods (`/api/v1/owner/*`) ---

  async getInfo(): Promise<OwnerNodeInfo> {
    const raw = await this.requestJson('GET', '/api/v1/owner/info');
    return parseEnvelopeObject(raw, ['nodeInfo', 'info'], OwnerNodeInfoSchema);
  }

  async listSessions(includeClosed = false): Promise<SessionSummary[]> {
    const query = `?includeClosed=${includeClosed ? 'true' : 'false'}`;
    const raw = await this.requestJson('GET', `/api/v1/owner/sessions${query}`);
    const parsed = OwnerSessionListResponseSchema.safeParse(raw);
    if (parsed.success) {
      return parsed.data.sessions;
    }
    return parseEnvelopeArray(raw, ['sessions'], z.any()).map((s) =>
      OwnerSessionCreateResponseSchema.shape.session.parse(s),
    );
  }

  async createSession(
    req: Partial<OwnerSessionCreateRequest> = {},
  ): Promise<SessionSummary> {
    const body = OwnerSessionCreateRequestSchema.parse(req);
    const raw = await this.requestJson('POST', '/api/v1/owner/sessions', body);
    const parsed = OwnerSessionCreateResponseSchema.parse(raw);
    return parsed.session;
  }

  async closeSession(sessionId: string): Promise<void> {
    const validId = SessionIdSchema.parse(sessionId);
    await this.requestJson('DELETE', `/api/v1/owner/sessions/${encodeURIComponent(validId)}`);
  }

  async pauseSession(sessionId: string, reason?: string): Promise<SessionSummary> {
    const validId = SessionIdSchema.parse(sessionId);
    const body = OwnerSessionPauseRequestSchema.parse(
      reason !== undefined ? { reason } : {},
    );
    const raw = await this.requestJson(
      'POST',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/pause`,
      body,
    );
    return OwnerSessionPauseResponseSchema.parse(raw).session;
  }

  async resumeSession(sessionId: string): Promise<SessionSummary> {
    const validId = SessionIdSchema.parse(sessionId);
    const raw = await this.requestJson(
      'POST',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/resume`,
    );
    return OwnerSessionResumeResponseSchema.parse(raw).session;
  }

  async listTabs(sessionId: string): Promise<OwnerTabListResponse> {
    const validId = SessionIdSchema.parse(sessionId);
    const raw = await this.requestJson(
      'GET',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/tabs`,
    );
    return OwnerTabListResponseSchema.parse(raw);
  }

  async openTab(
    sessionId: string,
    req: OwnerTabCreateRequestInput = {},
  ): Promise<OwnerTabCreateResponse> {
    const validId = SessionIdSchema.parse(sessionId);
    const body = OwnerTabCreateRequestSchema.parse(req);
    const raw = await this.requestJson(
      'POST',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/tabs`,
      body,
    );
    return OwnerTabCreateResponseSchema.parse(raw);
  }

  async activateTab(sessionId: string, tabId: string): Promise<OwnerTabActivateResponse> {
    const validId = SessionIdSchema.parse(sessionId);
    const validTabId = TabIdSchema.parse(tabId);
    const raw = await this.requestJson(
      'POST',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/tabs/${encodeURIComponent(validTabId)}/activate`,
    );
    return OwnerTabActivateResponseSchema.parse(raw);
  }

  async closeTab(sessionId: string, tabId: string): Promise<OwnerTabCloseResponse> {
    const validId = SessionIdSchema.parse(sessionId);
    const validTabId = TabIdSchema.parse(tabId);
    const raw = await this.requestJson(
      'DELETE',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/tabs/${encodeURIComponent(validTabId)}`,
    );
    return OwnerTabCloseResponseSchema.parse(raw);
  }

  async navigateSession(
    sessionId: string,
    req: OwnerNavigateRequest,
  ): Promise<OwnerNavigateResponse> {
    const validId = SessionIdSchema.parse(sessionId);
    const body = OwnerNavigateRequestSchema.parse(req);
    const raw = await this.requestJson(
      'POST',
      `/api/v1/owner/sessions/${encodeURIComponent(validId)}/navigate`,
      body,
    );
    return OwnerNavigateResponseSchema.parse(raw);
  }

  async getTlsPins(): Promise<LanTlsPin[]> {
    const raw = await this.requestJson('GET', '/api/v1/owner/tls/pins');
    return parseEnvelopeArray(raw, ['pins', 'tlsPins'], LanTlsPinSchema);
  }

  async getPendingTls(): Promise<PendingTlsApproval[]> {
    const raw = await this.requestJson('GET', '/api/v1/owner/tls/pending');
    return parseEnvelopeArray(raw, ['pending', 'pendingTls', 'approvals'], PendingTlsApprovalSchema);
  }

  async decideTls(decision: TlsPinDecision): Promise<TlsDecideResult> {
    const body = TlsPinDecisionSchema.parse(decision);
    const raw = await this.requestJson('POST', '/api/v1/owner/tls/decide', body);
    const schema = z.object({
      approved: z.boolean().default(body.approved),
      pin: LanTlsPinSchema.nullable().optional(),
    });
    return schema.parse(raw ?? {});
  }

  async revokeTlsPin(origin: string): Promise<void> {
    await this.requestJson('DELETE', '/api/v1/owner/tls/pins', { origin });
  }

  async listTokens(): Promise<OwnerTokenInfo[]> {
    const raw = await this.requestJson('GET', '/api/v1/owner/tokens');
    return parseEnvelopeArray(raw, ['tokens'], OwnerTokenInfoSchema);
  }

  async createToken(req: OwnerTokenCreateRequest): Promise<OwnerTokenCreateResponse> {
    const body = OwnerTokenCreateRequestSchema.parse(req);
    const raw = await this.requestJson('POST', '/api/v1/owner/tokens', body);
    return OwnerTokenCreateResponseSchema.parse(raw);
  }

  async revokeToken(tokenId: string): Promise<void> {
    if (!tokenId || tokenId.includes('/')) {
      throw new FishHttpError(400, 'invalid_input', 'Invalid tokenId');
    }
    await this.requestJson('DELETE', `/api/v1/owner/tokens/${encodeURIComponent(tokenId)}`);
  }

  async getActivity(opts?: { sessionId?: string; limit?: number }): Promise<OpenActivityEvent[]> {
    const params = new URLSearchParams();
    if (opts?.sessionId) {
      params.set('sessionId', SessionIdSchema.parse(opts.sessionId));
    }
    if (opts?.limit !== undefined) {
      params.set('limit', String(Math.max(1, Math.floor(opts.limit))));
    }
    const qs = params.toString();
    const raw = await this.requestJson('GET', `/api/v1/owner/activity${qs ? `?${qs}` : ''}`);
    return parseEnvelopeArray(raw, ['events', 'activity', 'recentActivity'], OpenActivityEventSchema);
  }

  async keeperAutoPair(): Promise<ConsumerPairStatus> {
    const raw = await this.requestJson('POST', '/api/v1/owner/keeper/auto-pair');
    return parseEnvelopeObject(raw, ['keeperStatus', 'status'], ConsumerPairStatusSchema);
  }

  async keeperClear(): Promise<ConsumerPairStatus> {
    const raw = await this.requestJson('POST', '/api/v1/owner/keeper/clear');
    return parseEnvelopeObject(raw, ['keeperStatus', 'status'], ConsumerPairStatusSchema);
  }

  async getAdblockStats(): Promise<AdblockStats> {
    const raw = await this.requestJson('GET', '/api/v1/owner/adblock/stats');
    return parseEnvelopeObject(raw, ['adblock', 'stats'], AdblockStatsSchema);
  }

  async updateAdblockPolicy(update: AdblockPolicyUpdate): Promise<AdblockStats> {
    const body = AdblockPolicyUpdateSchema.parse(update);
    const raw = await this.requestJson('POST', '/api/v1/owner/adblock/policy', body);
    return parseEnvelopeObject(raw, ['adblock', 'stats'], AdblockStatsSchema);
  }

  // --- Owner WebSocket Connection Lifecycle ---

  connect(): Promise<FishClientWelcomeMessage> {
    if (this.closed) {
      return Promise.reject(new FishWsError('ws_not_connected', 'FishClient has been closed'));
    }
    this.manualDisconnect = false;
    this.clearReconnectTimer();

    return new Promise<FishClientWelcomeMessage>((resolve, reject) => {
      this.pendingConnectResolvers.push({ resolve, reject });
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
        this.openWebSocket();
      }
    });
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.clearWelcomeTimer();
    this.stopTakeoverHeartbeat();
    this.activeTakeover = null;
    this.graceTakeover = null;
    this.pendingReattachTakeoverId = null;

    this.rejectPendingTakeoverPromises(
      new FishWsError('ws_not_connected', 'FishClient disconnected by caller'),
    );
    this.rejectPendingConnects(
      new FishWsError('ws_not_connected', 'FishClient disconnected by caller'),
    );

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.removeAllListeners();
      try {
        sock.close(1000, 'client_disconnect');
      } catch {
        try {
          sock.terminate();
        } catch {
          // Ignore close error
        }
      }
    }

    if (!this.closed) {
      this.setState('disconnected');
    }
  }

  close(): void {
    this.closed = true;
    this.disconnect();
    this.httpsAgent.destroy();
    this.credentials?.zeroize();
    this.setState('closed');
  }

  // --- Owner WebSocket Control & Input Methods ---

  subscribeStreams(subscriptions: Record<string, StreamTier>): boolean {
    return this.sendWsMessage({
      type: 'stream.subscribe',
      subscriptions,
    });
  }

  ackFrame(sessionId: string, seq: number): boolean {
    return this.sendWsMessage({
      type: 'stream.ack',
      sessionId,
      seq,
    });
  }

  ping(ts: number = Date.now()): boolean {
    return this.sendWsMessage({
      type: 'ping',
      ts,
    });
  }

  acquireTakeover(
    sessionId: string,
    takeoverId?: string,
    force?: boolean,
  ): Promise<ActiveTakeoverLease> {
    if (!this.isConnected()) {
      return Promise.reject(
        new FishWsError('ws_not_connected', 'Cannot acquire takeover while WebSocket is offline'),
      );
    }
    const validSessionId = SessionIdSchema.parse(sessionId);
    const id = takeoverId ?? crypto.randomBytes(16).toString('hex');

    if (this.pendingAcquire) {
      clearTimeout(this.pendingAcquire.timer);
      this.pendingAcquire.reject(
        new FishWsError('protocol_error', 'Superseded by a newer takeover.acquire request'),
      );
      this.pendingAcquire = null;
    }

    return new Promise<ActiveTakeoverLease>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingAcquire?.takeoverId === id) {
          this.pendingAcquire = null;
          reject(
            new FishWsError(
              'ws_timeout',
              `Timed out waiting for takeover.acquired on session ${validSessionId}`,
              true,
            ),
          );
        }
      }, this.takeoverAcquireTimeoutMs);
      timer.unref?.();

      this.pendingAcquire = {
        sessionId: validSessionId,
        takeoverId: id,
        resolve,
        reject,
        timer,
      };

      const sent = this.sendWsMessage({
        type: 'takeover.acquire',
        sessionId: validSessionId,
        takeoverId: id,
        ...(force !== undefined ? { force } : {}),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingAcquire = null;
        reject(new FishWsError('ws_not_connected', 'Failed to send takeover.acquire'));
      }
    });
  }

  releaseTakeover(
    sessionId: string,
    leaseId: string,
    opts?: { humanNote?: string; keepViewport?: boolean; pause?: boolean },
  ): Promise<void> {
    const validSessionId = SessionIdSchema.parse(sessionId);

    if (this.activeTakeover?.sessionId === validSessionId) {
      this.stopTakeoverHeartbeat();
      this.activeTakeover = null;
    }
    if (this.graceTakeover?.sessionId === validSessionId) {
      this.graceTakeover = null;
    }

    if (!this.isConnected()) {
      return Promise.reject(
        new FishWsError('ws_not_connected', 'Cannot release takeover while WebSocket is offline'),
      );
    }

    if (this.pendingRelease) {
      clearTimeout(this.pendingRelease.timer);
      this.pendingRelease.reject(
        new FishWsError('protocol_error', 'Superseded by a newer takeover.release request'),
      );
      this.pendingRelease = null;
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRelease?.leaseId === leaseId) {
          this.pendingRelease = null;
          reject(
            new FishWsError(
              'ws_timeout',
              `Timed out waiting for takeover.released on session ${validSessionId}`,
              true,
            ),
          );
        }
      }, this.takeoverAcquireTimeoutMs);
      timer.unref?.();

      this.pendingRelease = {
        sessionId: validSessionId,
        leaseId,
        resolve,
        reject,
        timer,
      };

      const sent = this.sendWsMessage({
        type: 'takeover.release',
        sessionId: validSessionId,
        leaseId,
        ...(opts?.humanNote !== undefined ? { humanNote: opts.humanNote } : {}),
        ...(opts?.keepViewport !== undefined ? { keepViewport: opts.keepViewport } : {}),
        ...(opts?.pause !== undefined ? { pause: opts.pause } : {}),
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRelease = null;
        reject(new FishWsError('ws_not_connected', 'Failed to send takeover.release'));
      }
    });
  }

  sendInputMouse(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'input.mouse' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'input.mouse', ...params });
  }

  sendInputKey(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'input.key' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'input.key', ...params });
  }

  sendInputInsertText(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'input.insertText' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'input.insertText', ...params });
  }

  sendInputNavigate(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'input.navigate' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'input.navigate', ...params });
  }

  sendInputViewport(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'input.viewport' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'input.viewport', ...params });
  }

  sendSelectChoose(
    params: Omit<Extract<OwnerWsClientMessage, { type: 'takeover.select_choose' }>, 'type'>,
  ): boolean {
    return this.sendWsMessage({ type: 'takeover.select_choose', ...params });
  }

  sendTabNew(
    sessionId: string,
    leaseId: string,
    controlEpoch: number,
    url?: string,
    activate?: boolean,
  ): boolean {
    return this.sendWsMessage({
      type: 'tab.new',
      sessionId,
      leaseId,
      controlEpoch,
      ...(url !== undefined ? { url } : {}),
      ...(activate !== undefined ? { activate } : {}),
    });
  }

  sendTabSwitch(
    sessionId: string,
    leaseId: string,
    controlEpoch: number,
    tabId: string,
  ): boolean {
    return this.sendWsMessage({
      type: 'tab.switch',
      sessionId,
      leaseId,
      controlEpoch,
      tabId,
    });
  }

  sendTabClose(
    sessionId: string,
    leaseId: string,
    controlEpoch: number,
    tabId: string,
  ): boolean {
    return this.sendWsMessage({
      type: 'tab.close',
      sessionId,
      leaseId,
      controlEpoch,
      tabId,
    });
  }

  handleDialog(sessionId: string, accept: boolean, promptText?: string): boolean {
    return this.sendWsMessage({
      type: 'dialog.handle',
      sessionId,
      accept,
      ...(promptText !== undefined ? { promptText } : {}),
    });
  }

  respondAuth401(sessionId: string, username: string, password: string): boolean {
    return this.sendWsMessage({
      type: 'auth401.respond',
      sessionId,
      username,
      password,
    });
  }

  cancelAuth401(sessionId: string): boolean {
    return this.sendWsMessage({
      type: 'auth401.cancel',
      sessionId,
    });
  }

  // --- Internal Transport & Handshake Implementation ---

  private buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      [OWNER_PROTOCOL_HEADER]: String(OWNER_PROTOCOL_MAJOR),
      ...extra,
    };

    if (this.layer !== 'layer3_discovered' && this.credentials?.mode === 'bearer') {
      const authHeader = this.credentials.getAuthorizationHeader();
      if (authHeader) {
        headers.authorization = authHeader;
      }
    }

    return headers;
  }

  private requestJson(method: string, pathAndQuery: string, body?: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new FishHttpError(0, 'http_error', 'FishClient has been closed'));
    }

    const payloadText = body !== undefined ? JSON.stringify(body) : undefined;
    const headers = this.buildAuthHeaders({
      accept: 'application/json',
      ...(payloadText !== undefined
        ? {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payloadText, 'utf8')),
          }
        : {}),
    });

    const targetUrl = new URL(pathAndQuery, this.baseUrl);

    return new Promise<unknown>((resolve, reject) => {
      const req = https.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          agent: this.httpsAgent,
          timeout: this.httpTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
              req.destroy(
                new FishHttpError(
                  res.statusCode ?? 0,
                  'invalid_response',
                  `Owner HTTP response exceeded ${MAX_HTTP_RESPONSE_BYTES} bytes`,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsedJson: unknown = undefined;
            if (rawText.trim().length > 0) {
              try {
                parsedJson = JSON.parse(rawText);
              } catch {
                if (status >= 200 && status < 300) {
                  reject(
                    new FishHttpError(
                      status,
                      'invalid_response',
                      'Owner HTTP endpoint returned invalid JSON',
                    ),
                  );
                  return;
                }
              }
            }

            if (status >= 200 && status < 300) {
              resolve(parsedJson);
              return;
            }

            const structured = this.extractOwnerError(parsedJson);
            if (status === 426) {
              reject(
                new FishHttpError(
                  status,
                  structured?.code ?? 'protocol_version_mismatch',
                  structured?.message ?? 'Owner protocol major version mismatch (HTTP 426)',
                  false,
                  structured?.details,
                ),
              );
              return;
            }

            reject(
              new FishHttpError(
                status,
                structured?.code ?? (status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'http_error'),
                structured?.message ?? `Owner HTTP ${method} ${targetUrl.pathname} failed with status ${status}`,
                structured?.retryable ?? status >= 500,
                structured?.details,
              ),
            );
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(
          new FishHttpError(0, 'http_error', `Owner HTTP request timed out after ${this.httpTimeoutMs}ms`, true),
        );
      });

      req.on('error', (err) => {
        reject(err);
      });

      if (payloadText !== undefined) {
        req.write(payloadText, 'utf8');
      }
      req.end();
    });
  }

  private extractOwnerError(parsed: unknown): OwnerError | null {
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const candidate =
      'error' in parsed && (parsed as Record<string, unknown>).error && typeof (parsed as Record<string, unknown>).error === 'object'
        ? (parsed as Record<string, unknown>).error
        : parsed;
    const res = OwnerErrorSchema.safeParse(candidate);
    return res.success ? res.data : null;
  }

  private openWebSocket(): void {
    this.clearWelcomeTimer();
    this.welcomeReceived = false;
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const wsUrl = new URL('/ws/v1/owner', this.baseUrl);
    wsUrl.protocol = 'wss:';

    const ws = new WebSocket(wsUrl.toString(), [OWNER_WS_SUBPROTOCOL], {
      agent: this.httpsAgent,
      headers: this.buildAuthHeaders(),
      handshakeTimeout: this.httpTimeoutMs,
    });

    // CRITICAL: unpooled exact-length ArrayBuffer per inbound binary frame (zero Buffer.poolSize sharing).
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    let terminalError: Error | null = null;

    ws.on('open', () => {
      if (this.ws !== ws) {
        ws.close(1000, 'superseded');
        return;
      }

      if (ws.protocol !== OWNER_WS_SUBPROTOCOL) {
        const err = new FishWsError(
          'protocol_version_mismatch',
          `Server did not negotiate required subprotocol ${OWNER_WS_SUBPROTOCOL} (got ${ws.protocol || '<none>'})`,
        );
        terminalError = err;
        ws.close(4002, 'protocol_version_mismatch');
        return;
      }

      const hello: OwnerWsClientMessage = {
        type: 'hello',
        clientId: this.clientId,
        clientName: this.clientName,
        clientVersion: this.clientVersion,
        protocolMajor: OWNER_PROTOCOL_MAJOR,
        protocolMinor: OWNER_PROTOCOL_MINOR,
        capabilities: [...CLIENT_CAPABILITIES],
      };

      this.sendRawWs(ws, hello);

      this.welcomeTimer = setTimeout(() => {
        if (this.ws === ws && !this.welcomeReceived) {
          this.onProtocolWarning?.(
            `Timed out waiting for welcome message from node "${this.nodeId}" after ${this.welcomeTimeoutMs}ms`,
          );
          ws.close(4008, 'welcome_timeout');
        }
      }, this.welcomeTimeoutMs);
      this.welcomeTimer.unref?.();
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws) {
        return;
      }
      if (isBinary) {
        this.handleBinaryFrame(data);
      } else {
        this.handleTextMessage(data);
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403) {
        terminalError = new FishHttpError(
          status,
          status === 401 ? 'unauthorized' : 'forbidden',
          `Owner WebSocket rejected with HTTP ${status}`,
        );
      } else if (status === 426) {
        terminalError = new FishHttpError(
          status,
          'protocol_version_mismatch',
          'Owner WebSocket rejected with HTTP 426 Upgrade Required',
        );
      } else {
        terminalError = new FishHttpError(
          status,
          'http_error',
          `Owner WebSocket unexpected HTTP response ${status}`,
          status >= 500 || status === 429,
        );
      }
      res.resume();
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) {
        return;
      }
      terminalError = err;
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    });

    ws.on('close', (code: number, reasonBuf: Buffer) => {
      if (this.ws !== ws) {
        return;
      }
      this.ws = null;
      this.clearWelcomeTimer();
      this.welcomeReceived = false;

      const reason = reasonBuf.toString('utf8');

      // Preserve active takeover in 45s grace window if disconnected unexpectedly.
      if (!this.manualDisconnect && !this.closed && this.activeTakeover) {
        this.stopTakeoverHeartbeat();
        this.graceTakeover = {
          sessionId: this.activeTakeover.sessionId,
          takeoverId: this.activeTakeover.takeoverId,
          disconnectedAt: Date.now(),
        };
        this.activeTakeover = null;
      }

      this.rejectPendingTakeoverPromises(
        new FishWsError('ws_not_connected', `WebSocket closed (${code}: ${reason || 'closed'})`, true),
      );

      this.emit('disconnected', code, reason);

      const isTlsFailure =
        terminalError instanceof FishTlsPinMismatchError ||
        terminalError instanceof FishTlsIdentityError;
      const isAuthFailure =
        TERMINAL_WS_CLOSE_CODES.has(code) ||
        (terminalError instanceof FishHttpError &&
          (terminalError.statusCode === 401 ||
            terminalError.statusCode === 403 ||
            terminalError.statusCode === 426));

      if (this.closed || this.manualDisconnect) {
        return;
      }

      if (isTlsFailure || isAuthFailure) {
        const err =
          terminalError ??
          new FishWsError(
            code === 4002 ? 'protocol_version_mismatch' : 'unauthorized',
            `Owner WebSocket closed with terminal code ${code}: ${reason}`,
          );
        this.setState('auth_failed', err);
        this.rejectPendingConnects(err);
        return;
      }

      if (this.autoReconnect) {
        this.scheduleReconnect();
      } else {
        this.setState('disconnected', terminalError ?? undefined);
        this.rejectPendingConnects(
          terminalError ?? new FishWsError('ws_not_connected', `WebSocket closed (${code})`, true),
        );
      }
    });
  }

  private handleBinaryFrame(data: RawData): void {
    if (!(data instanceof ArrayBuffer)) {
      this.onProtocolWarning?.(
        `Expected ArrayBuffer for binary WS frame on node "${this.nodeId}" (ws.binaryType='arraybuffer')`,
      );
      return;
    }

    try {
      const decoded = decodeBinaryFrame(data);
      const frameEvent: FishClientFrameEvent = {
        nodeId: this.nodeId,
        sessionId: decoded.sessionId,
        seq: decoded.seq,
        timestampMs: decoded.timestampMs,
        viewportWidth: decoded.viewportWidth,
        viewportHeight: decoded.viewportHeight,
        flags: decoded.flags,
        immediateCapture: decoded.immediateCapture,
        takeoverTier: decoded.takeoverTier,
        jpegBytes: decoded.jpegBytes,
      };
      this.emit('frame', frameEvent);
    } catch (err) {
      if (err instanceof BinaryFrameError) {
        this.onProtocolWarning?.(
          `Dropped invalid binary frame from node "${this.nodeId}" (${err.code}): ${err.message}`,
        );
        return;
      }
      this.onProtocolWarning?.(
        `Unexpected error decoding binary frame from node "${this.nodeId}": ${(err as Error).message}`,
      );
    }
  }

  private handleTextMessage(data: RawData): void {
    let text: string;
    if (typeof data === 'string') {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = Buffer.from(data).toString('utf8');
    } else if (Array.isArray(data)) {
      text = Buffer.concat(data).toString('utf8');
    } else {
      text = data.toString('utf8');
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      this.onProtocolWarning?.(`Dropped non-JSON WS text frame from node "${this.nodeId}"`);
      return;
    }

    const parsed = safeParseOwnerWsServerMessage(rawJson);
    if (!parsed.ok) {
      this.onProtocolWarning?.(
        `Ignored schema-invalid WS message from node "${this.nodeId}"`,
        parsed.error.issues,
      );
      return;
    }

    if (!parsed.known) {
      this.onUnknownMessage?.(parsed.type, parsed.raw);
      this.emit('unknownMessage', parsed.type, parsed.raw);
      return;
    }

    const msg = parsed.message;
    this.emit('message', msg);

    switch (msg.type) {
      case 'welcome': {
        this.clearWelcomeTimer();
        this.welcomeReceived = true;
        this.reconnectAttempt = 0;
        this.setState('online');
        this.emit('welcome', msg);
        this.emit('connected', msg);

        const resolvers = this.pendingConnectResolvers.splice(0);
        for (const r of resolvers) {
          r.resolve(msg);
        }

        // Automatically re-attach takeover lease if within 45s disconnect grace window.
        this.maybeReattachGraceTakeover();
        break;
      }
      case 'pong':
        this.emit('pong', msg);
        break;
      case 'error':
        this.handleServerErrorMessage(msg);
        break;
      case 'takeover.acquired': {
        const takeoverId =
          this.pendingAcquire?.sessionId === msg.sessionId
            ? this.pendingAcquire.takeoverId
            : this.pendingReattachTakeoverId ?? this.activeTakeover?.takeoverId ?? 'reattached';
        const wasReattach =
          this.pendingReattachTakeoverId !== null &&
          (!this.pendingAcquire || this.pendingAcquire.sessionId !== msg.sessionId);

        const lease: ActiveTakeoverLease = {
          sessionId: msg.sessionId,
          leaseId: msg.leaseId,
          takeoverId,
          controlEpoch: msg.controlEpoch,
          leaseExpiresAt: msg.leaseExpiresAt,
          viewport: msg.viewport,
        };

        this.activeTakeover = lease;
        this.graceTakeover = null;
        this.pendingReattachTakeoverId = null;
        this.startTakeoverHeartbeat();

        if (this.pendingAcquire && this.pendingAcquire.sessionId === msg.sessionId) {
          clearTimeout(this.pendingAcquire.timer);
          const { resolve } = this.pendingAcquire;
          this.pendingAcquire = null;
          resolve(lease);
        }

        this.emit('takeover.acquired', lease);
        if (wasReattach) {
          this.emit('takeover.reattached', lease);
        }
        break;
      }
      case 'takeover.released': {
        if (this.activeTakeover?.sessionId === msg.sessionId) {
          this.stopTakeoverHeartbeat();
          this.activeTakeover = null;
        }
        if (
          this.pendingRelease &&
          this.pendingRelease.sessionId === msg.sessionId &&
          this.pendingRelease.leaseId === msg.leaseId
        ) {
          clearTimeout(this.pendingRelease.timer);
          const { resolve } = this.pendingRelease;
          this.pendingRelease = null;
          resolve();
        }
        this.emit('takeover.released', msg);
        break;
      }
      case 'takeover.revoked': {
        if (
          this.activeTakeover?.sessionId === msg.sessionId &&
          this.activeTakeover.leaseId === msg.leaseId
        ) {
          this.stopTakeoverHeartbeat();
          this.activeTakeover = null;
        }
        if (this.graceTakeover?.sessionId === msg.sessionId) {
          this.graceTakeover = null;
        }
        this.emit('takeover.revoked', msg);
        break;
      }
      case 'takeover.state':
        this.emit('takeover.state', msg);
        break;
      case 'takeover.cursor':
        this.emit('takeover.cursor', msg);
        break;
      case 'takeover.select_opened':
        this.emit('takeover.select_opened', msg);
        break;
      case 'takeover.file_chooser_opened':
        this.emit('takeover.file_chooser_opened', msg);
        break;
      case 'sessions.snapshot':
        this.emit('sessions.snapshot', msg);
        break;
      case 'session.updated':
        this.emit('session.updated', msg);
        break;
      case 'session.closed':
        if (this.activeTakeover?.sessionId === msg.sessionId) {
          this.stopTakeoverHeartbeat();
          this.activeTakeover = null;
        }
        if (this.graceTakeover?.sessionId === msg.sessionId) {
          this.graceTakeover = null;
        }
        this.emit('session.closed', msg);
        break;
      case 'privacy.mask':
        this.emit('privacy.mask', msg);
        break;
      case 'tls.pending':
        this.emit('tls.pending', msg);
        break;
      case 'tls.resolved':
        this.emit('tls.resolved', msg);
        break;
      case 'dialog.opened':
        this.emit('dialog.opened', msg);
        break;
      case 'dialog.closed':
        this.emit('dialog.closed', msg);
        break;
      case 'auth401.pending':
        this.emit('auth401.pending', msg);
        break;
      case 'auth401.resolved':
        this.emit('auth401.resolved', msg);
        break;
      case 'activity.event':
        this.emit('activity.event', msg);
        break;
      case 'agent.pointer': {
        const pointer: AgentPointerPayload = {
          sessionId: msg.sessionId,
          tabId: msg.tabId,
          x: msg.x,
          y: msg.y,
          viewportWidth: msg.viewportWidth,
          viewportHeight: msg.viewportHeight,
          action: msg.action,
          ...(msg.box
            ? {
                box: {
                  x: msg.box.x,
                  y: msg.box.y,
                  width: msg.box.width,
                  height: msg.box.height,
                },
              }
            : {}),
          ts: msg.ts,
        };
        this.emit('agent.pointer', pointer);
        break;
      }
      case 'node.metrics':
        this.emit('node.metrics', msg);
        break;
    }
  }

  private handleServerErrorMessage(
    msg: Extract<OwnerWsServerMessage, { type: 'error' }>,
  ): void {
    this.emit('serverError', msg);

    if (
      msg.requestType === 'takeover.acquire' &&
      this.pendingAcquire &&
      (!msg.sessionId || msg.sessionId === this.pendingAcquire.sessionId)
    ) {
      clearTimeout(this.pendingAcquire.timer);
      const { reject } = this.pendingAcquire;
      this.pendingAcquire = null;
      reject(new FishWsError(msg.code, msg.message, msg.retryable, msg.details));
    }

    if (
      msg.requestType === 'takeover.release' &&
      this.pendingRelease &&
      (!msg.sessionId || msg.sessionId === this.pendingRelease.sessionId)
    ) {
      clearTimeout(this.pendingRelease.timer);
      const { reject } = this.pendingRelease;
      this.pendingRelease = null;
      reject(new FishWsError(msg.code, msg.message, msg.retryable, msg.details));
    }

    if (msg.requestType === 'takeover.acquire' && this.pendingReattachTakeoverId) {
      this.pendingReattachTakeoverId = null;
      this.graceTakeover = null;
    }
  }

  private maybeReattachGraceTakeover(): void {
    if (!this.graceTakeover) {
      return;
    }
    const elapsedMs = Date.now() - this.graceTakeover.disconnectedAt;
    if (elapsedMs >= this.takeoverGraceWindowMs) {
      this.graceTakeover = null;
      return;
    }

    const { sessionId, takeoverId } = this.graceTakeover;
    this.pendingReattachTakeoverId = takeoverId;
    this.sendWsMessage({
      type: 'takeover.acquire',
      sessionId,
      takeoverId,
    });
  }

  private startTakeoverHeartbeat(): void {
    this.stopTakeoverHeartbeat();
    this.takeoverHeartbeatTimer = setInterval(() => {
      if (!this.activeTakeover || !this.isConnected()) {
        return;
      }
      this.sendWsMessage({
        type: 'takeover.heartbeat',
        sessionId: this.activeTakeover.sessionId,
        leaseId: this.activeTakeover.leaseId,
      });
    }, this.takeoverHeartbeatIntervalMs);
    this.takeoverHeartbeatTimer.unref?.();
  }

  private stopTakeoverHeartbeat(): void {
    if (this.takeoverHeartbeatTimer !== null) {
      clearInterval(this.takeoverHeartbeatTimer);
      this.takeoverHeartbeatTimer = null;
    }
  }

  private sendWsMessage(message: OwnerWsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const validated = OwnerWsClientMessageSchema.parse(message);
    return this.sendRawWs(this.ws, validated);
  }

  private sendRawWs(ws: WebSocket, message: OwnerWsClientMessage): boolean {
    if (ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const expDelay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt,
      this.reconnectMaxDelayMs,
    );
    // +/- 20% jitter, bounded within [baseDelay*0.5, maxDelay]
    const jitterFactor = 0.8 + Math.random() * 0.4;
    const delayMs = Math.min(this.reconnectMaxDelayMs, Math.max(50, Math.round(expDelay * jitterFactor)));
    this.reconnectAttempt += 1;

    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect && !this.closed) {
        this.openWebSocket();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearWelcomeTimer(): void {
    if (this.welcomeTimer !== null) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
  }

  private setState(next: FishClientConnectionState, err?: Error): void {
    if (this.state === next && !err) {
      return;
    }
    this.state = next;
    this.emit('stateChange', next, err);
  }

  private rejectPendingTakeoverPromises(err: Error): void {
    if (this.pendingAcquire) {
      clearTimeout(this.pendingAcquire.timer);
      const { reject } = this.pendingAcquire;
      this.pendingAcquire = null;
      reject(err);
    }
    if (this.pendingRelease) {
      clearTimeout(this.pendingRelease.timer);
      const { reject } = this.pendingRelease;
      this.pendingRelease = null;
      reject(err);
    }
  }

  private rejectPendingConnects(err: Error): void {
    const pending = this.pendingConnectResolvers.splice(0);
    for (const p of pending) {
      p.reject(err);
    }
  }
}
