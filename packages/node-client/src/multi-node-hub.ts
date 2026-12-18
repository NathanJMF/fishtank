import { EventEmitter } from 'node:events';
import type {
  AgentPointerPayload,
  LanTlsPin,
  NodeMetricsPayload,
  OpenActivityEvent,
  OwnerNodeInfo,
  PendingTlsApproval,
  SessionSummary,
  StreamTier,
  TakeoverCursorPayload,
  TakeoverFileChooserOpenedPayload,
  TakeoverRevokedPayload,
  TakeoverSelectOpenedPayload,
  TakeoverStatePayload,
  Viewport,
} from '@fish/protocol';
import type { NodeOriginLayer } from './credential-provider.js';
import {
  FishClient,
  type ActiveTakeoverLease,
  type FishClientConnectionState,
  type FishClientFrameEvent,
  type FishClientOptions,
} from './fish-client.js';

export type NodeConnectionStatus =
  | 'connecting'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'pending_approval'
  | 'auth_failed';

export interface HubActivityEvent extends OpenActivityEvent {
  readonly nodeId: string;
}

export interface HubActiveTakeover {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly leaseId: string;
  readonly takeoverId: string;
  readonly controlEpoch: number;
  readonly leaseExpiresAt: string;
  readonly viewport: Viewport;
}

export interface PendingApprovalNodeMeta {
  readonly certSha256?: string;
  readonly announcedHost?: string;
  readonly discoveredAt: string;
}

export interface NodeStateSnapshot {
  readonly nodeId: string;
  readonly name: string;
  readonly url: string;
  readonly layer: NodeOriginLayer;
  readonly status: NodeConnectionStatus;
  readonly lastError: string | null;
  readonly nodeInfo: OwnerNodeInfo | null;
  readonly sessions: readonly SessionSummary[];
  readonly pendingTls: readonly PendingTlsApproval[];
  readonly tlsPins: readonly LanTlsPin[];
  readonly lastMetrics: NodeMetricsPayload | null;
  readonly privacyMaskedSessions: Readonly<Record<string, { readonly active: boolean; readonly reason?: string }>>;
  readonly pendingApproval?: PendingApprovalNodeMeta;
}

export interface GlobalViewSnapshot {
  readonly nodes: readonly NodeStateSnapshot[];
  readonly activity: readonly HubActivityEvent[];
  readonly activeTakeover: HubActiveTakeover | null;
  readonly updatedAt: string;
}

export interface SubscriptionViewState {
  readonly dashboardWindowVisible: boolean;
  readonly activeTakeoverKey: string | null;
  readonly focusedWatchKey?: string | null;
  readonly visibleTileKeys: ReadonlySet<string> | readonly string[];
  readonly watchedTileKeys: ReadonlySet<string> | readonly string[];
}

export function makeNodeSessionKey(nodeId: string, sessionId: string): string {
  return `${nodeId}:${sessionId}`;
}

export function parseNodeSessionKey(key: string): { nodeId: string; sessionId: string } | null {
  const idx = key.indexOf(':');
  if (idx <= 0 || idx === key.length - 1) {
    return null;
  }
  return {
    nodeId: key.slice(0, idx),
    sessionId: key.slice(idx + 1),
  };
}

export type AgentPointerClearReason =
  | 'session_closed'
  | 'node_disconnected'
  | 'node_removed'
  | 'privacy_mask'
  | 'human_control'
  | 'takeover_acquiring'
  | 'session_paused'
  | 'tab_changed';

export interface HubAgentPointerEvent {
  readonly nodeId: string;
  readonly pointer: AgentPointerPayload;
}

export interface HubAgentPointerClearedEvent {
  readonly nodeId: string;
  readonly sessionId?: string;
  readonly reason: AgentPointerClearReason;
}

export interface MultiNodeHubEventMap {
  stateChange: [snapshot: GlobalViewSnapshot];
  frame: [frame: FishClientFrameEvent];
  needsHuman: [payload: { readonly nodeId: string; readonly session: SessionSummary }];
  tlsPending: [payload: { readonly nodeId: string; readonly approval: PendingTlsApproval }];
  takeoverState: [payload: { readonly nodeId: string; readonly state: TakeoverStatePayload }];
  takeoverRevoked: [payload: { readonly nodeId: string; readonly revoked: TakeoverRevokedPayload }];
  takeoverCursor: [payload: { readonly nodeId: string; readonly cursor: TakeoverCursorPayload }];
  agentPointer: [payload: HubAgentPointerEvent];
  agentPointerCleared: [payload: HubAgentPointerClearedEvent];
  selectOpened: [payload: { readonly nodeId: string; readonly select: TakeoverSelectOpenedPayload }];
  fileChooserOpened: [
    payload: { readonly nodeId: string; readonly fileChooser: TakeoverFileChooserOpenedPayload },
  ];
  activity: [event: HubActivityEvent];
}

export interface AddConnectedNodeInput {
  readonly name: string;
  readonly client: FishClient;
  readonly autoConnect?: boolean;
}

export interface AddNodeFromOptionsInput {
  readonly name: string;
  readonly clientOptions: FishClientOptions;
  readonly autoConnect?: boolean;
}

export interface AddPendingApprovalNodeInput {
  readonly nodeId: string;
  readonly name: string;
  readonly url: string;
  readonly layer: NodeOriginLayer;
  readonly certSha256?: string;
  readonly announcedHost?: string;
  readonly discoveredAt?: string;
}

export interface MultiNodeHubOptions {
  readonly maxActivityEvents?: number;
}

interface InternalNodeRecord {
  readonly nodeId: string;
  name: string;
  url: string;
  layer: NodeOriginLayer;
  status: NodeConnectionStatus;
  lastError: string | null;
  nodeInfo: OwnerNodeInfo | null;
  sessions: Map<string, SessionSummary>;
  pendingTls: Map<string, PendingTlsApproval>;
  tlsPins: Map<string, LanTlsPin>;
  lastMetrics: NodeMetricsPayload | null;
  privacyMaskedSessions: Map<string, { active: boolean; reason?: string }>;
  takeoverStates: Map<string, TakeoverStatePayload['status']>;
  acquireSeqBySession: Map<string, number>;
  pendingApproval?: PendingApprovalNodeMeta;
  client: FishClient | null;
  cleanupListeners: Array<() => void>;
}

const DEFAULT_MAX_ACTIVITY_EVENTS = 500;

function toStringSet(input: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return input instanceof Set ? input : new Set(input);
}

function mapsEqual(
  a: Readonly<Record<string, StreamTier>> | undefined,
  b: Readonly<Record<string, StreamTier>>,
): boolean {
  if (!a) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function mapClientStateToHubStatus(
  clientState: FishClientConnectionState,
  hadOnlineOnce: boolean,
): NodeConnectionStatus {
  switch (clientState) {
    case 'online':
      return 'online';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return hadOnlineOnce ? 'degraded' : 'connecting';
    case 'auth_failed':
      return 'auth_failed';
    case 'disconnected':
    case 'closed':
      return 'offline';
  }
}

/**
 * Aggregates multiple `FishClient` instances into a unified Global View state snapshot,
 * manages the activity ring buffer and active takeover lease, and performs declarative
 * subscription reconciliation across all connected nodes.
 */
export class MultiNodeHub extends EventEmitter<MultiNodeHubEventMap> {
  private readonly maxActivityEvents: number;
  private readonly nodes = new Map<string, InternalNodeRecord>();
  private readonly seenActivityKeys = new Set<string>();
  private readonly activityRing: HubActivityEvent[] = [];
  private readonly lastSentSubscriptions = new Map<string, Record<string, StreamTier>>();
  private acquireSeqCounter = 0;

  private activeTakeover: HubActiveTakeover | null = null;
  private currentViewState: SubscriptionViewState = {
    dashboardWindowVisible: true,
    activeTakeoverKey: null,
    focusedWatchKey: null,
    visibleTileKeys: new Set<string>(),
    watchedTileKeys: new Set<string>(),
  };

  constructor(options: MultiNodeHubOptions = {}) {
    super();
    this.maxActivityEvents = Math.max(1, options.maxActivityEvents ?? DEFAULT_MAX_ACTIVITY_EVENTS);
  }

  /**
   * Registers a `FishClient` node with the hub (replacing any existing node with the same `nodeId`).
   */
  addNode(input: AddConnectedNodeInput | AddNodeFromOptionsInput): FishClient {
    const client = 'client' in input ? input.client : new FishClient(input.clientOptions);
    const nodeId = client.nodeId;

    if (this.nodes.has(nodeId)) {
      this.removeNode(nodeId, false);
    }

    const record: InternalNodeRecord = {
      nodeId,
      name: input.name,
      url: client.baseUrl.origin,
      layer: client.layer,
      status: mapClientStateToHubStatus(client.getState(), false),
      lastError: null,
      nodeInfo: null,
      sessions: new Map(),
      pendingTls: new Map(),
      tlsPins: new Map(),
      lastMetrics: null,
      privacyMaskedSessions: new Map(),
      takeoverStates: new Map(),
      acquireSeqBySession: new Map(),
      client,
      cleanupListeners: [],
    };

    this.nodes.set(nodeId, record);
    this.wireClientEvents(record, client);
    this.emitStateChange();

    if (input.autoConnect) {
      void client.connect().catch(() => {
        // Connection errors are surfaced via stateChange / error events
      });
    }

    return client;
  }

  /**
   * Registers a Layer 3 self-signed discovered node awaiting explicit owner TOFU approval.
   * Zero network connections are opened until approved.
   */
  addPendingApprovalNode(input: AddPendingApprovalNodeInput): void {
    const existing = this.nodes.get(input.nodeId);
    if (existing && existing.status !== 'pending_approval') {
      // Never shadow an already-configured or connected higher-layer node.
      return;
    }

    const record: InternalNodeRecord = {
      nodeId: input.nodeId,
      name: input.name,
      url: input.url,
      layer: input.layer,
      status: 'pending_approval',
      lastError: null,
      nodeInfo: null,
      sessions: new Map(),
      pendingTls: new Map(),
      tlsPins: new Map(),
      lastMetrics: null,
      privacyMaskedSessions: new Map(),
      takeoverStates: new Map(),
      acquireSeqBySession: new Map(),
      pendingApproval: {
        certSha256: input.certSha256,
        announcedHost: input.announcedHost,
        discoveredAt: input.discoveredAt ?? new Date().toISOString(),
      },
      client: null,
      cleanupListeners: [],
    };

    this.nodes.set(input.nodeId, record);
    this.emitStateChange();
  }

  removeNode(nodeId: string, emitChange = true): boolean {
    const record = this.nodes.get(nodeId);
    if (!record) {
      return false;
    }

    for (const cleanup of record.cleanupListeners) {
      cleanup();
    }
    record.cleanupListeners.length = 0;

    if (record.client) {
      record.client.close();
    }

    this.nodes.delete(nodeId);
    this.lastSentSubscriptions.delete(nodeId);

    if (this.activeTakeover?.nodeId === nodeId) {
      this.activeTakeover = null;
    }

    this.emit('agentPointerCleared', { nodeId, reason: 'node_removed' });

    if (emitChange) {
      this.emitStateChange();
    }
    return true;
  }

  getClient(nodeId: string): FishClient | undefined {
    return this.nodes.get(nodeId)?.client ?? undefined;
  }

  getNodeIds(): string[] {
    return [...this.nodes.keys()];
  }

  getActiveTakeover(): HubActiveTakeover | null {
    return this.activeTakeover;
  }

  getSnapshot(): GlobalViewSnapshot {
    const nodeSnapshots: NodeStateSnapshot[] = [];
    for (const record of this.nodes.values()) {
      const masked: Record<string, { active: boolean; reason?: string }> = {};
      for (const [sid, val] of record.privacyMaskedSessions.entries()) {
        masked[sid] = { ...val };
      }

      nodeSnapshots.push({
        nodeId: record.nodeId,
        name: record.name,
        url: record.url,
        layer: record.layer,
        status: record.status,
        lastError: record.lastError,
        nodeInfo: record.nodeInfo,
        sessions: [...record.sessions.values()],
        pendingTls: [...record.pendingTls.values()],
        tlsPins: [...record.tlsPins.values()],
        lastMetrics: record.lastMetrics,
        privacyMaskedSessions: masked,
        ...(record.pendingApproval ? { pendingApproval: { ...record.pendingApproval } } : {}),
      });
    }

    return {
      nodes: nodeSnapshots,
      activity: [...this.activityRing],
      activeTakeover: this.activeTakeover ? { ...this.activeTakeover } : null,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Acquires interactive takeover on `(nodeId, sessionId)` via its `FishClient`,
   * updating hub takeover state.
   */
  async acquireTakeover(
    nodeId: string,
    sessionId: string,
    opts?: { takeoverId?: string; force?: boolean },
  ): Promise<HubActiveTakeover> {
    const record = this.nodes.get(nodeId);
    const client = record?.client;
    if (!record || !client) {
      throw new Error(`Node "${nodeId}" is not registered or not connected`);
    }
    const acquireSeq = ++this.acquireSeqCounter;
    record.acquireSeqBySession.set(sessionId, acquireSeq);
    record.takeoverStates.set(sessionId, 'acquiring');
    this.emit('agentPointerCleared', {
      nodeId,
      sessionId,
      reason: 'takeover_acquiring',
    });
    let lease: ActiveTakeoverLease;
    try {
      lease = await client.acquireTakeover(sessionId, opts?.takeoverId, opts?.force);
    } catch (err) {
      if (
        record.acquireSeqBySession.get(sessionId) === acquireSeq &&
        record.takeoverStates.get(sessionId) === 'acquiring'
      ) {
        record.takeoverStates.delete(sessionId);
      }
      throw err;
    }
    if (record.acquireSeqBySession.get(sessionId) === acquireSeq) {
      record.takeoverStates.set(lease.sessionId, 'active');
    }
    const active: HubActiveTakeover = {
      nodeId,
      sessionId: lease.sessionId,
      leaseId: lease.leaseId,
      takeoverId: lease.takeoverId,
      controlEpoch: lease.controlEpoch,
      leaseExpiresAt: lease.leaseExpiresAt,
      viewport: lease.viewport,
    };
    this.activeTakeover = active;
    this.emitStateChange();
    return active;
  }

  /**
   * Releases the currently held takeover lease (if any).
   */
  async releaseActiveTakeover(opts?: {
    humanNote?: string;
    keepViewport?: boolean;
    pause?: boolean;
  }): Promise<void> {
    const current = this.activeTakeover;
    if (!current) {
      return;
    }
    const client = this.getClient(current.nodeId);
    if (!client) {
      const record = this.nodes.get(current.nodeId);
      if (record && record.takeoverStates.get(current.sessionId) === 'active') {
        record.takeoverStates.delete(current.sessionId);
      }
      this.activeTakeover = null;
      this.emitStateChange();
      return;
    }
    try {
      await client.releaseTakeover(current.sessionId, current.leaseId, opts);
    } finally {
      if (
        this.activeTakeover?.nodeId === current.nodeId &&
        this.activeTakeover.leaseId === current.leaseId
      ) {
        const record = this.nodes.get(current.nodeId);
        if (record && record.takeoverStates.get(current.sessionId) === 'active') {
          record.takeoverStates.delete(current.sessionId);
        }
        this.activeTakeover = null;
        this.emitStateChange();
      }
    }
  }

  /**
   * Sends a fire-and-forget `tab.new` WS command over the active takeover lease for `(nodeId, sessionId)`.
   */
  sendTabNew(
    nodeId: string,
    sessionId: string,
    url?: string,
    activate?: boolean,
  ): boolean {
    const active = this.activeTakeover;
    if (!active || active.nodeId !== nodeId || active.sessionId !== sessionId) {
      return false;
    }
    const client = this.getClient(nodeId);
    if (!client) {
      return false;
    }
    return client.sendTabNew(active.sessionId, active.leaseId, active.controlEpoch, url, activate);
  }

  /**
   * Sends a fire-and-forget `tab.switch` WS command over the active takeover lease for `(nodeId, sessionId)`.
   */
  sendTabSwitch(nodeId: string, sessionId: string, tabId: string): boolean {
    const active = this.activeTakeover;
    if (!active || active.nodeId !== nodeId || active.sessionId !== sessionId) {
      return false;
    }
    const client = this.getClient(nodeId);
    if (!client) {
      return false;
    }
    return client.sendTabSwitch(active.sessionId, active.leaseId, active.controlEpoch, tabId);
  }

  /**
   * Sends a fire-and-forget `tab.close` WS command over the active takeover lease for `(nodeId, sessionId)`.
   */
  sendTabClose(nodeId: string, sessionId: string, tabId: string): boolean {
    const active = this.activeTakeover;
    if (!active || active.nodeId !== nodeId || active.sessionId !== sessionId) {
      return false;
    }
    const client = this.getClient(nodeId);
    if (!client) {
      return false;
    }
    return client.sendTabClose(active.sessionId, active.leaseId, active.controlEpoch, tabId);
  }

  /**
   * Declaratively reconciles per-node `stream.subscribe` tiers from Global View state:
   * - `!dashboardWindowVisible` => all nodes immediately receive `'none'` / `{}`
   * - `activeTakeoverKey` set => ONLY that `(nodeId, sessionId)` receives `'takeover'`;
   *   ALL other tiles across ALL nodes receive `'none'`
   * - `focusedWatchKey` set (Full-Screen Read-Only Watch Mode, zero lease acquired) =>
   *   ONLY that `(nodeId, sessionId)` receives `'takeover'` (full 1440x1080 @ 30fps q75 clarity);
   *   ALL other tiles across ALL nodes receive `'none'`
   * - Otherwise => `watchedTileKeys` get `'watch'`, `visibleTileKeys` get `'thumb'`,
   *   offscreen tiles get `'none'`.
   *
   * Diffs against the last-sent map per node and transmits `stream.subscribe` only when changed
   * (or when `forceNodeId` is specified, e.g. immediately upon node reconnect).
   */
  reconcileSubscriptions(
    view?: SubscriptionViewState,
    forceNodeId?: string,
  ): Record<string, Record<string, StreamTier>> {
    if (view) {
      this.currentViewState = {
        dashboardWindowVisible: view.dashboardWindowVisible,
        activeTakeoverKey: view.activeTakeoverKey,
        focusedWatchKey: view.focusedWatchKey ?? null,
        visibleTileKeys: toStringSet(view.visibleTileKeys),
        watchedTileKeys: toStringSet(view.watchedTileKeys),
      };
    }

    const { dashboardWindowVisible, activeTakeoverKey, focusedWatchKey } = this.currentViewState;
    const visibleSet = toStringSet(this.currentViewState.visibleTileKeys);
    const watchedSet = toStringSet(this.currentViewState.watchedTileKeys);
    const parsedTakeover = activeTakeoverKey ? parseNodeSessionKey(activeTakeoverKey) : null;
    const parsedFocusedWatch = focusedWatchKey ? parseNodeSessionKey(focusedWatchKey) : null;

    const sentThisCall: Record<string, Record<string, StreamTier>> = {};

    for (const record of this.nodes.values()) {
      const client = record.client;
      if (!client || !client.isConnected()) {
        continue;
      }

      const desired: Record<string, StreamTier> = {};
      const previous = this.lastSentSubscriptions.get(record.nodeId);

      // Include every known non-closed session on this node.
      for (const session of record.sessions.values()) {
        if (session.state === 'closed') {
          continue;
        }
        desired[session.sessionId] = this.computeTierForSession(
          record.nodeId,
          session.sessionId,
          dashboardWindowVisible,
          parsedTakeover,
          parsedFocusedWatch,
          visibleSet,
          watchedSet,
        );
      }

      // If activeTakeover targets this node for a session not yet reflected in sessions map, include it.
      if (
        dashboardWindowVisible &&
        parsedTakeover &&
        parsedTakeover.nodeId === record.nodeId &&
        !(parsedTakeover.sessionId in desired)
      ) {
        desired[parsedTakeover.sessionId] = 'takeover';
      } else if (
        dashboardWindowVisible &&
        !parsedTakeover &&
        parsedFocusedWatch &&
        parsedFocusedWatch.nodeId === record.nodeId &&
        !(parsedFocusedWatch.sessionId in desired)
      ) {
        desired[parsedFocusedWatch.sessionId] = 'takeover';
      }

      // If any previously non-'none' session disappeared from sessions list (e.g. closed),
      // avoid keeping stale keys; desired reflects only current active sessions (or {} if none).
      const forceThisNode = forceNodeId === record.nodeId;
      if (forceThisNode || !mapsEqual(previous, desired)) {
        const ok = client.subscribeStreams(desired);
        if (ok) {
          this.lastSentSubscriptions.set(record.nodeId, { ...desired });
          sentThisCall[record.nodeId] = { ...desired };
        }
      }
    }

    return sentThisCall;
  }

  /**
   * Computes the desired `StreamTier` map for all connected nodes without mutating or sending.
   */
  computeDesiredSubscriptions(
    view: SubscriptionViewState = this.currentViewState,
  ): Record<string, Record<string, StreamTier>> {
    const visibleSet = toStringSet(view.visibleTileKeys);
    const watchedSet = toStringSet(view.watchedTileKeys);
    const parsedTakeover = view.activeTakeoverKey
      ? parseNodeSessionKey(view.activeTakeoverKey)
      : null;
    const parsedFocusedWatch = view.focusedWatchKey
      ? parseNodeSessionKey(view.focusedWatchKey)
      : null;

    const result: Record<string, Record<string, StreamTier>> = {};
    for (const record of this.nodes.values()) {
      const desired: Record<string, StreamTier> = {};
      for (const session of record.sessions.values()) {
        if (session.state === 'closed') {
          continue;
        }
        desired[session.sessionId] = this.computeTierForSession(
          record.nodeId,
          session.sessionId,
          view.dashboardWindowVisible,
          parsedTakeover,
          parsedFocusedWatch,
          visibleSet,
          watchedSet,
        );
      }
      if (
        view.dashboardWindowVisible &&
        parsedTakeover &&
        parsedTakeover.nodeId === record.nodeId &&
        !(parsedTakeover.sessionId in desired)
      ) {
        desired[parsedTakeover.sessionId] = 'takeover';
      } else if (
        view.dashboardWindowVisible &&
        !parsedTakeover &&
        parsedFocusedWatch &&
        parsedFocusedWatch.nodeId === record.nodeId &&
        !(parsedFocusedWatch.sessionId in desired)
      ) {
        desired[parsedFocusedWatch.sessionId] = 'takeover';
      }
      result[record.nodeId] = desired;
    }
    return result;
  }

  closeAll(): void {
    for (const nodeId of [...this.nodes.keys()]) {
      this.removeNode(nodeId, false);
    }
    this.activeTakeover = null;
    this.lastSentSubscriptions.clear();
    this.emitStateChange();
  }

  private computeTierForSession(
    nodeId: string,
    sessionId: string,
    dashboardWindowVisible: boolean,
    parsedTakeover: { nodeId: string; sessionId: string } | null,
    parsedFocusedWatch: { nodeId: string; sessionId: string } | null,
    visibleSet: ReadonlySet<string>,
    watchedSet: ReadonlySet<string>,
  ): StreamTier {
    if (!dashboardWindowVisible) {
      return 'none';
    }
    if (parsedTakeover) {
      return parsedTakeover.nodeId === nodeId && parsedTakeover.sessionId === sessionId
        ? 'takeover'
        : 'none';
    }
    if (parsedFocusedWatch) {
      return parsedFocusedWatch.nodeId === nodeId && parsedFocusedWatch.sessionId === sessionId
        ? 'takeover'
        : 'none';
    }
    const key = makeNodeSessionKey(nodeId, sessionId);
    if (watchedSet.has(key)) {
      return 'watch';
    }
    if (visibleSet.has(key)) {
      return 'thumb';
    }
    return 'none';
  }

  private wireClientEvents(record: InternalNodeRecord, client: FishClient): void {
    let hadOnlineOnce = client.getState() === 'online';

    const on = <K extends keyof import('./fish-client.js').FishClientEventMap>(
      event: K,
      handler: (...args: import('./fish-client.js').FishClientEventMap[K]) => void,
    ): void => {
      const emitter = client as unknown as EventEmitter;
      emitter.on(event, handler as (...args: unknown[]) => void);
      record.cleanupListeners.push(() => {
        emitter.off(event, handler as (...args: unknown[]) => void);
      });
    };

    on('stateChange', (clientState, err) => {
      if (clientState === 'online') {
        hadOnlineOnce = true;
        record.lastError = null;
      } else if (err) {
        record.lastError = err.message;
      }
      record.status = mapClientStateToHubStatus(clientState, hadOnlineOnce);
      if (clientState !== 'online') {
        this.lastSentSubscriptions.delete(record.nodeId);
        record.takeoverStates.clear();
        record.acquireSeqBySession.clear();
        this.emit('agentPointerCleared', {
          nodeId: record.nodeId,
          reason: 'node_disconnected',
        });
      }
      this.emitStateChange();
    });

    on('welcome', (welcome) => {
      hadOnlineOnce = true;
      record.status = 'online';
      record.lastError = null;
      record.nodeInfo = welcome.nodeInfo;

      const prevSessions = new Map(record.sessions);
      record.sessions.clear();
      for (const session of welcome.sessions) {
        record.sessions.set(session.sessionId, session);
        const prev = prevSessions.get(session.sessionId);
        this.clearPointerIfSessionIneligible(record.nodeId, session, prev);
        if (
          session.state === 'needs_human' &&
          (!prev || prev.state !== 'needs_human' || prev.needsHumanReason !== session.needsHumanReason)
        ) {
          this.emit('needsHuman', { nodeId: record.nodeId, session });
        }
      }
      for (const prevSid of prevSessions.keys()) {
        if (!record.sessions.has(prevSid)) {
          record.takeoverStates.delete(prevSid);
          this.emit('agentPointerCleared', {
            nodeId: record.nodeId,
            sessionId: prevSid,
            reason: 'session_closed',
          });
        }
      }

      record.pendingTls.clear();
      for (const approval of welcome.pendingTls) {
        record.pendingTls.set(approval.approvalId, approval);
      }

      record.tlsPins.clear();
      for (const pin of welcome.tlsPins) {
        record.tlsPins.set(pin.origin, pin);
      }

      for (const evt of welcome.recentActivity) {
        this.pushActivity(record.nodeId, evt, false);
      }

      // Force immediate subscription re-sync upon connect / reconnect.
      this.lastSentSubscriptions.delete(record.nodeId);
      this.reconcileSubscriptions(undefined, record.nodeId);
      this.emitStateChange();
    });

    on('frame', (frame) => {
      this.emit('frame', frame);
    });

    on('sessions.snapshot', (msg) => {
      const prevSessions = new Map(record.sessions);
      record.sessions.clear();
      for (const session of msg.sessions) {
        record.sessions.set(session.sessionId, session);
        const prev = prevSessions.get(session.sessionId);
        this.clearPointerIfSessionIneligible(record.nodeId, session, prev);
        if (
          session.state === 'needs_human' &&
          (!prev || prev.state !== 'needs_human' || prev.needsHumanReason !== session.needsHumanReason)
        ) {
          this.emit('needsHuman', { nodeId: record.nodeId, session });
        }
      }
      for (const prevSid of prevSessions.keys()) {
        if (!record.sessions.has(prevSid)) {
          record.takeoverStates.delete(prevSid);
          this.emit('agentPointerCleared', {
            nodeId: record.nodeId,
            sessionId: prevSid,
            reason: 'session_closed',
          });
        }
      }
      this.reconcileSubscriptions();
      this.emitStateChange();
    });

    on('session.updated', (msg) => {
      const prev = record.sessions.get(msg.session.sessionId);
      record.sessions.set(msg.session.sessionId, msg.session);
      this.clearPointerIfSessionIneligible(record.nodeId, msg.session, prev);

      if (
        msg.session.state === 'needs_human' &&
        (!prev ||
          prev.state !== 'needs_human' ||
          prev.needsHumanReason !== msg.session.needsHumanReason)
      ) {
        this.emit('needsHuman', { nodeId: record.nodeId, session: msg.session });
      }

      this.reconcileSubscriptions();
      this.emitStateChange();
    });

    on('session.closed', (msg) => {
      record.sessions.delete(msg.sessionId);
      record.privacyMaskedSessions.delete(msg.sessionId);
      record.takeoverStates.delete(msg.sessionId);
      record.acquireSeqBySession.delete(msg.sessionId);

      for (const [approvalId, approval] of record.pendingTls.entries()) {
        if (approval.sessionId === msg.sessionId) {
          record.pendingTls.delete(approvalId);
        }
      }

      if (
        this.activeTakeover?.nodeId === record.nodeId &&
        this.activeTakeover.sessionId === msg.sessionId
      ) {
        this.activeTakeover = null;
      }

      this.emit('agentPointerCleared', {
        nodeId: record.nodeId,
        sessionId: msg.sessionId,
        reason: 'session_closed',
      });

      this.reconcileSubscriptions();
      this.emitStateChange();
    });

    on('privacy.mask', (msg) => {
      if (msg.active) {
        record.privacyMaskedSessions.set(msg.sessionId, {
          active: true,
          reason: msg.reason,
        });
        this.emit('agentPointerCleared', {
          nodeId: record.nodeId,
          sessionId: msg.sessionId,
          reason: 'privacy_mask',
        });
      } else {
        record.privacyMaskedSessions.delete(msg.sessionId);
      }
      this.emitStateChange();
    });

    on('tls.pending', (msg) => {
      record.pendingTls.set(msg.approval.approvalId, msg.approval);
      this.emit('tlsPending', { nodeId: record.nodeId, approval: msg.approval });
      this.emitStateChange();
    });

    on('tls.resolved', (msg) => {
      record.pendingTls.delete(msg.approvalId);
      if (msg.approved && msg.pin) {
        record.tlsPins.set(msg.pin.origin, msg.pin);
      }
      this.emitStateChange();
    });

    on('dialog.opened', (msg) => {
      const existing = record.sessions.get(msg.sessionId);
      if (existing) {
        record.sessions.set(msg.sessionId, {
          ...existing,
          pendingDialog: msg.dialog,
        });
        this.emitStateChange();
      }
    });

    on('dialog.closed', (msg) => {
      const existing = record.sessions.get(msg.sessionId);
      if (existing) {
        record.sessions.set(msg.sessionId, {
          ...existing,
          pendingDialog: null,
        });
        this.emitStateChange();
      }
    });

    on('auth401.pending', (msg) => {
      const existing = record.sessions.get(msg.sessionId);
      if (existing) {
        const updated: SessionSummary = {
          ...existing,
          pendingAuth: msg.auth,
        };
        record.sessions.set(msg.sessionId, updated);
        this.emitStateChange();
      }
    });

    on('auth401.resolved', (msg) => {
      const existing = record.sessions.get(msg.sessionId);
      if (existing) {
        record.sessions.set(msg.sessionId, {
          ...existing,
          pendingAuth: null,
        });
        this.emitStateChange();
      }
    });

    on('activity.event', (msg) => {
      this.pushActivity(record.nodeId, msg.event, true);
      this.emitStateChange();
    });

    on('takeover.acquired', (lease: ActiveTakeoverLease) => {
      record.takeoverStates.set(lease.sessionId, 'active');
      this.activeTakeover = {
        nodeId: record.nodeId,
        sessionId: lease.sessionId,
        leaseId: lease.leaseId,
        takeoverId: lease.takeoverId,
        controlEpoch: lease.controlEpoch,
        leaseExpiresAt: lease.leaseExpiresAt,
        viewport: lease.viewport,
      };
      this.emit('agentPointerCleared', {
        nodeId: record.nodeId,
        sessionId: lease.sessionId,
        reason: 'human_control',
      });
      this.emitStateChange();
    });

    on('takeover.released', (msg) => {
      record.takeoverStates.delete(msg.sessionId);
      if (
        this.activeTakeover?.nodeId === record.nodeId &&
        this.activeTakeover.sessionId === msg.sessionId &&
        this.activeTakeover.leaseId === msg.leaseId
      ) {
        this.activeTakeover = null;
        this.emitStateChange();
      }
    });

    on('takeover.state', (state) => {
      if (state.status === 'idle') {
        record.takeoverStates.delete(state.sessionId);
      } else {
        record.takeoverStates.set(state.sessionId, state.status);
        if (state.status === 'acquiring') {
          this.emit('agentPointerCleared', {
            nodeId: record.nodeId,
            sessionId: state.sessionId,
            reason: 'takeover_acquiring',
          });
        } else if (state.status === 'active') {
          this.emit('agentPointerCleared', {
            nodeId: record.nodeId,
            sessionId: state.sessionId,
            reason: 'human_control',
          });
        }
      }
      this.emit('takeoverState', { nodeId: record.nodeId, state });
    });

    on('takeover.revoked', (revoked) => {
      record.takeoverStates.delete(revoked.sessionId);
      if (
        this.activeTakeover?.nodeId === record.nodeId &&
        this.activeTakeover.sessionId === revoked.sessionId &&
        this.activeTakeover.leaseId === revoked.leaseId
      ) {
        this.activeTakeover = null;
        this.emitStateChange();
      }
      this.emit('takeoverRevoked', { nodeId: record.nodeId, revoked });
    });

    on('takeover.cursor', (cursor) => {
      this.emit('takeoverCursor', { nodeId: record.nodeId, cursor });
    });

    on('agent.pointer', (pointer) => {
      if (this.shouldSuppressAgentPointer(record, pointer)) {
        return;
      }
      this.emit('agentPointer', { nodeId: record.nodeId, pointer });
    });

    on('takeover.select_opened', (select) => {
      this.emit('selectOpened', { nodeId: record.nodeId, select });
    });

    on('takeover.file_chooser_opened', (fileChooser) => {
      this.emit('fileChooserOpened', { nodeId: record.nodeId, fileChooser });
    });

    on('node.metrics', (metrics) => {
      record.lastMetrics = metrics;
      this.emitStateChange();
    });
  }

  private pushActivity(nodeId: string, event: OpenActivityEvent, emitEvent: boolean): void {
    const dedupKey = `${nodeId}:${event.id}`;
    if (this.seenActivityKeys.has(dedupKey)) {
      return;
    }

    const hubEvent: HubActivityEvent = {
      ...event,
      nodeId,
    };

    this.seenActivityKeys.add(dedupKey);
    this.activityRing.push(hubEvent);

    while (this.activityRing.length > this.maxActivityEvents) {
      const removed = this.activityRing.shift();
      if (removed) {
        this.seenActivityKeys.delete(`${removed.nodeId}:${removed.id}`);
      }
    }

    if (emitEvent) {
      this.emit('activity', hubEvent);
    }
  }

  private shouldSuppressAgentPointer(
    record: InternalNodeRecord,
    pointer: AgentPointerPayload,
  ): boolean {
    if (record.status !== 'online') {
      return true;
    }
    if (record.privacyMaskedSessions.get(pointer.sessionId)?.active === true) {
      return true;
    }
    if (
      this.activeTakeover?.nodeId === record.nodeId &&
      this.activeTakeover.sessionId === pointer.sessionId
    ) {
      return true;
    }
    const takeoverStatus = record.takeoverStates.get(pointer.sessionId);
    if (takeoverStatus === 'acquiring' || takeoverStatus === 'active') {
      return true;
    }
    const session = record.sessions.get(pointer.sessionId);
    if (session) {
      if (
        session.state === 'closed' ||
        session.state === 'keeper_fill' ||
        session.state === 'human_control' ||
        session.state === 'paused'
      ) {
        return true;
      }
      if (session.activeTabId !== undefined && session.activeTabId !== pointer.tabId) {
        return true;
      }
    }
    return false;
  }

  private clearPointerIfSessionIneligible(
    nodeId: string,
    session: SessionSummary,
    prev?: SessionSummary,
  ): void {
    if (session.state === 'closed') {
      this.emit('agentPointerCleared', {
        nodeId,
        sessionId: session.sessionId,
        reason: 'session_closed',
      });
      return;
    }
    if (session.state === 'keeper_fill') {
      this.emit('agentPointerCleared', {
        nodeId,
        sessionId: session.sessionId,
        reason: 'privacy_mask',
      });
      return;
    }
    if (session.state === 'human_control') {
      this.emit('agentPointerCleared', {
        nodeId,
        sessionId: session.sessionId,
        reason: 'human_control',
      });
      return;
    }
    if (session.state === 'paused') {
      this.emit('agentPointerCleared', {
        nodeId,
        sessionId: session.sessionId,
        reason: 'session_paused',
      });
      return;
    }
    if (
      prev &&
      prev.activeTabId !== undefined &&
      session.activeTabId !== undefined &&
      prev.activeTabId !== session.activeTabId
    ) {
      this.emit('agentPointerCleared', {
        nodeId,
        sessionId: session.sessionId,
        reason: 'tab_changed',
      });
    }
  }

  private emitStateChange(): void {
    this.emit('stateChange', this.getSnapshot());
  }
}
