import type { FishClientFrameEvent } from '@fishtank/node-client';
import {
  FRAME_PORT_IPC_CHANNEL,
  type InboundFramePacket,
  type OutboundFrameAck,
} from './types.js';

export interface MessagePortMainLike {
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  removeAllListeners?(): void;
}

export interface MessageChannelPairLike<P extends MessagePortMainLike = MessagePortMainLike> {
  readonly port1: P;
  readonly port2: P;
}

export interface FrameTargetWebContentsLike {
  isDestroyed(): boolean;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
}

export interface FrameChannelBridgeOptions {
  readonly createChannel: () => MessageChannelPairLike;
  readonly onFrameAck: (nodeId: string, sessionId: string, seq: number) => void;
}

function parseFrameAck(raw: unknown): OutboundFrameAck | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type !== 'frameAck') {
    return null;
  }
  if (
    typeof obj.nodeId !== 'string' ||
    obj.nodeId.length === 0 ||
    typeof obj.sessionId !== 'string' ||
    obj.sessionId.length === 0 ||
    typeof obj.seq !== 'number' ||
    !Number.isInteger(obj.seq) ||
    obj.seq < 1
  ) {
    return null;
  }
  return {
    type: 'frameAck',
    nodeId: obj.nodeId,
    sessionId: obj.sessionId,
    seq: obj.seq,
  };
}

/**
 * Direct-Port `MessageChannelMain` frame pipeline between Main and Renderer.
 *
 * Security & Electron 35.7.5 invariants:
 * - Transfers `port2` ONCE via `webContents.postMessage('fishtank:frame-port', null, [port2])`.
 * - Explicitly calls `port1.start()` so incoming `frameAck` messages are delivered.
 * - Calls `port1.postMessage(packet)` with **1 argument ONLY** (never passing `ArrayBuffer`
 *   as a second transferable argument; Electron's `MessagePortMain.postMessage` accepts only
 *   `MessagePortMain[]` in `transfer`, and Mojo `BigBuffer` handles the unpooled `Uint8Array`).
 */
export class MainFrameChannelBridge {
  private readonly createChannel: () => MessageChannelPairLike;
  private readonly onFrameAck: (nodeId: string, sessionId: string, seq: number) => void;
  private activePort: MessagePortMainLike | null = null;

  constructor(options: FrameChannelBridgeOptions) {
    this.createChannel = options.createChannel;
    this.onFrameAck = options.onFrameAck;
  }

  hasActivePort(): boolean {
    return this.activePort !== null;
  }

  /**
   * Creates a fresh `MessageChannelMain` pair, attaches `port1` listeners, calls `port1.start()`,
   * and transfers `port2` ONCE to the renderer via `webContents.postMessage`.
   */
  attachToWebContents(webContents: FrameTargetWebContentsLike): boolean {
    if (webContents.isDestroyed()) {
      return false;
    }

    this.close();

    const { port1, port2 } = this.createChannel();
    this.activePort = port1;

    port1.on('message', (msgEvent) => {
      const ack = parseFrameAck(msgEvent.data);
      if (ack) {
        this.onFrameAck(ack.nodeId, ack.sessionId, ack.seq);
      }
    });

    port1.on('close', () => {
      if (this.activePort === port1) {
        this.activePort = null;
      }
    });

    // Mandatory in Electron MessagePortMain when attaching `on('message', ...)`.
    port1.start();

    webContents.postMessage(FRAME_PORT_IPC_CHANNEL, null, [port2]);
    return true;
  }

  /**
   * Forwards a decoded frame from `MultiNodeHub` directly over `port1` using 1-argument
   * `postMessage` (Mojo `BigBuffer` zero-slab-leak handoff).
   */
  forwardFrame(frame: FishClientFrameEvent): boolean {
    if (!this.activePort) {
      // No renderer port ready yet; ack immediately so Fish credit window does not stall.
      this.onFrameAck(frame.nodeId, frame.sessionId, frame.seq);
      return false;
    }

    const packet: InboundFramePacket = {
      nodeId: frame.nodeId,
      sessionId: frame.sessionId,
      seq: frame.seq,
      width: frame.viewportWidth,
      height: frame.viewportHeight,
      flags: frame.flags,
      jpegBytes: frame.jpegBytes,
    };

    try {
      // STRICT 1-ARGUMENT CALL: never pass ArrayBuffer in transfer list on MessagePortMain.
      this.activePort.postMessage(packet);
      return true;
    } catch {
      this.onFrameAck(frame.nodeId, frame.sessionId, frame.seq);
      return false;
    }
  }

  close(): void {
    if (this.activePort) {
      const port = this.activePort;
      this.activePort = null;
      try {
        port.removeAllListeners?.();
        port.close();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
