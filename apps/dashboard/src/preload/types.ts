import type {
  AdblockPolicyUpdate,
  AdblockStats,
  AgentPointerPayload,
  ConsumerPairStatus,
  LanTlsPin,
  OwnerSessionCreateRequest,
  RemoteKeyEvent,
  RemoteMouseEvent,
  RemoteNavigateEvent,
  RemoteViewportEvent,
  SessionSummary,
  TakeoverCursorPayload,
  TakeoverFileChooserOpenedPayload,
  TakeoverRevokedPayload,
  TakeoverSelectOpenedPayload,
  TlsPinDecision,
} from '@fish/protocol';
import type {
  AgentPointerClearReason,
  GlobalViewSnapshot,
  HubActiveTakeover,
} from '@fishtank/node-client';

export type GridDensity = '2x2' | '3x2' | '3x3' | '4x3';

export interface DashboardPreferences {
  density: GridDensity;
  pinnedTileKeys: string[];
}

export interface DashboardConfigSummary {
  allowedNodeCidrs: string[];
  discoveryEnabled: boolean;
  registryUrl?: string;
  staticNodeIds: string[];
  safeStorageAvailable: boolean;
}

export type AddNodeTlsInput =
  | {
      mode: 'pinned_sha256';
      leafSha256: string;
    }
  | {
      mode: 'fish_server_ca';
      caCertPath: string;
      requireFishNodeOu?: boolean;
    };

export type AddNodeAuthInput =
  | {
      mode: 'bearer';
      token: string;
    }
  | {
      mode: 'token_file';
      tokenFilePath: string;
    }
  | {
      mode: 'mtls';
      certPath: string;
      keyPath: string;
      passphrase?: string;
    };

export interface AddNodeInput {
  nodeId: string;
  name: string;
  url: string;
  tls: AddNodeTlsInput;
  auth: AddNodeAuthInput;
}

export interface ApproveDiscoveredNodeInput {
  nodeId: string;
  name?: string;
  leafSha256: string;
  auth:
    | {
        mode: 'bearer';
        token: string;
      }
    | {
        mode: 'mtls';
        certPath: string;
        keyPath: string;
        passphrase?: string;
      };
}

export interface DashboardViewStateInput {
  activeTakeoverKey: string | null;
  focusedWatchKey?: string | null;
  visibleTileKeys: string[];
  watchedTileKeys: string[];
}

export interface InboundFramePacket {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly width: number;
  readonly height: number;
  readonly flags: number;
  readonly jpegBytes: Uint8Array;
}

export interface OutboundFrameAck {
  readonly type: 'frameAck';
  readonly nodeId: string;
  readonly sessionId: string;
  readonly seq: number;
}

export interface TakeoverCursorEvent {
  readonly nodeId: string;
  readonly cursor: TakeoverCursorPayload;
}

export interface AgentPointerEvent {
  readonly nodeId: string;
  readonly pointer: AgentPointerPayload;
}

export interface AgentPointerClearedEvent {
  readonly nodeId: string;
  readonly sessionId?: string;
  readonly reason: AgentPointerClearReason;
}

export interface TakeoverSelectOpenedEvent {
  readonly nodeId: string;
  readonly select: TakeoverSelectOpenedPayload;
}

export interface TakeoverFileChooserOpenedEvent {
  readonly nodeId: string;
  readonly fileChooser: TakeoverFileChooserOpenedPayload;
}

export interface TakeoverRevokedEvent {
  readonly nodeId: string;
  readonly revoked: TakeoverRevokedPayload;
}

export interface DashboardFocusSessionEvent {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly reason?: string;
}

export type Unsubscribe = () => void;

export const FRAME_PORT_IPC_CHANNEL = 'fishtank:frame-port' as const;
export const FRAME_PORT_WINDOW_MARKER = 'fishtank-frame-port-v1' as const;

export interface FishtankDashboardBridgeApi {
  getSnapshot(): Promise<GlobalViewSnapshot>;
  refreshNodes(): Promise<{ snapshot: GlobalViewSnapshot; warnings: string[] }>;
  getPreferences(): Promise<DashboardPreferences>;
  setPreferences(patch: Partial<DashboardPreferences>): Promise<DashboardPreferences>;
  getConfigSummary(): Promise<DashboardConfigSummary>;

  addNode(input: AddNodeInput): Promise<GlobalViewSnapshot>;
  removeNode(nodeId: string): Promise<GlobalViewSnapshot>;
  approveDiscoveredNode(input: ApproveDiscoveredNodeInput): Promise<GlobalViewSnapshot>;
  reconnectNode(nodeId: string): Promise<{ ok: boolean }>;
  keeperAutoPair(nodeId: string): Promise<ConsumerPairStatus>;
  keeperClear(nodeId: string): Promise<ConsumerPairStatus>;
  updateAdblockPolicy(nodeId: string, update: AdblockPolicyUpdate): Promise<AdblockStats>;

  openSession(
    nodeId: string,
    req?: Partial<OwnerSessionCreateRequest>,
  ): Promise<SessionSummary>;
  closeSession(nodeId: string, sessionId: string): Promise<{ ok: boolean }>;
  pauseSession(nodeId: string, sessionId: string, reason?: string): Promise<SessionSummary>;
  resumeSession(nodeId: string, sessionId: string): Promise<SessionSummary>;

  decideTls(
    nodeId: string,
    decision: TlsPinDecision,
  ): Promise<{ approved: boolean; pin?: LanTlsPin | null }>;
  revokeTlsPin(nodeId: string, origin: string): Promise<{ ok: boolean }>;

  acquireTakeover(
    nodeId: string,
    sessionId: string,
    opts?: { force?: boolean },
  ): Promise<HubActiveTakeover>;
  releaseTakeover(opts?: {
    humanNote?: string;
    keepViewport?: boolean;
    pause?: boolean;
  }): Promise<{ ok: boolean }>;

  sendInputMouse(
    nodeId: string,
    sessionId: string,
    event: Omit<RemoteMouseEvent, 'kind'>,
  ): Promise<{ ok: boolean }>;
  sendInputKey(
    nodeId: string,
    sessionId: string,
    event: Omit<RemoteKeyEvent, 'kind'>,
  ): Promise<{ ok: boolean }>;
  sendInputInsertText(nodeId: string, sessionId: string, text: string): Promise<{ ok: boolean }>;
  sendInputNavigate(
    nodeId: string,
    sessionId: string,
    nav: Omit<RemoteNavigateEvent, 'kind'>,
  ): Promise<{ ok: boolean }>;
  sendInputViewport(
    nodeId: string,
    sessionId: string,
    viewport: Omit<RemoteViewportEvent, 'kind'>,
  ): Promise<{ ok: boolean }>;
  selectChoose(nodeId: string, sessionId: string, values: string[]): Promise<{ ok: boolean }>;

  tabNew(
    nodeId: string,
    sessionId: string,
    opts?: { url?: string; activate?: boolean },
  ): Promise<{ ok: boolean }>;
  tabSwitch(nodeId: string, sessionId: string, tabId: string): Promise<{ ok: boolean }>;
  tabClose(nodeId: string, sessionId: string, tabId: string): Promise<{ ok: boolean }>;

  handleDialog(
    nodeId: string,
    sessionId: string,
    accept: boolean,
    promptText?: string,
  ): Promise<{ ok: boolean }>;
  respondAuth401(
    nodeId: string,
    sessionId: string,
    username: string,
    password: string,
  ): Promise<{ ok: boolean }>;
  cancelAuth401(nodeId: string, sessionId: string): Promise<{ ok: boolean }>;

  setViewState(view: DashboardViewStateInput): Promise<{ ok: boolean }>;
  requestFramePort(): Promise<{ ok: boolean }>;
  setFullscreen?(fullscreen: boolean): Promise<{ fullscreen: boolean }>;

  onStateChange(callback: (snapshot: GlobalViewSnapshot) => void): Unsubscribe;
  onTakeoverCursor(callback: (event: TakeoverCursorEvent) => void): Unsubscribe;
  onAgentPointer?(callback: (event: AgentPointerEvent) => void): Unsubscribe;
  onAgentPointerCleared?(callback: (event: AgentPointerClearedEvent) => void): Unsubscribe;
  onSelectOpened(callback: (event: TakeoverSelectOpenedEvent) => void): Unsubscribe;
  onFileChooserOpened(callback: (event: TakeoverFileChooserOpenedEvent) => void): Unsubscribe;
  onTakeoverRevoked(callback: (event: TakeoverRevokedEvent) => void): Unsubscribe;
  onFocusSession(callback: (event: DashboardFocusSessionEvent) => void): Unsubscribe;
  onFullscreenChange?(callback: (fullscreen: boolean) => void): Unsubscribe;
}

declare global {
  interface Window {
    fishtankDashboard?: FishtankDashboardBridgeApi;
  }
}
