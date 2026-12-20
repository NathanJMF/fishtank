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

export interface DashboardFocusSessionEvent {
  readonly nodeId: string;
  readonly sessionId: string;
  readonly reason?: string;
}

export const FRAME_PORT_IPC_CHANNEL = 'fishtank:frame-port' as const;
