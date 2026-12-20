import {
  FRAME_PORT_IPC_CHANNEL,
  FRAME_PORT_WINDOW_MARKER,
  type InboundFramePacket,
  type OutboundFrameAck,
} from '../preload/types.js';

export interface MessagePortLike {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
}

export interface ImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface DecodedFrameSize {
  readonly width: number;
  readonly height: number;
}

export type ImageBitmapDecoder = (blob: Blob) => Promise<ImageBitmapLike>;

export interface FrameCanvasConsumer {
  readonly canvas: HTMLCanvasElement;
  readonly onFrameRendered?: (frame: InboundFramePacket, decodedSize: DecodedFrameSize) => void;
  readonly onDecodeError?: (err: unknown, frame: InboundFramePacket) => void;
}

export interface FrameBusOptions {
  readonly decodeImageBitmap?: ImageBitmapDecoder;
  readonly autoListenWindow?: boolean;
}

interface PendingFrameEntry {
  readonly frame: InboundFramePacket;
  readonly shouldAck: boolean;
}

interface ConsumerSlot {
  consumer: FrameCanvasConsumer;
  decoding: boolean;
  pendingLatestFrame: PendingFrameEntry | null;
  disposed: boolean;
}

export function makeTileKey(nodeId: string, sessionId: string): string {
  return `${nodeId}:${sessionId}`;
}

function isInboundFramePacket(raw: unknown): raw is InboundFramePacket {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.nodeId === 'string' &&
    obj.nodeId.length > 0 &&
    typeof obj.sessionId === 'string' &&
    obj.sessionId.length > 0 &&
    typeof obj.seq === 'number' &&
    typeof obj.width === 'number' &&
    typeof obj.height === 'number' &&
    typeof obj.flags === 'number' &&
    obj.jpegBytes instanceof Uint8Array
  );
}

/**
 * Imperative Main-World FrameBus receiving binary JPEG frames directly over the
 * transferred `MessagePort` (zero React state churn, zero `contextBridge` copy).
 *
 * Per-canvas decoding guarantees:
 * - Single-in-flight `createImageBitmap` decode gating (`decoding` boolean).
 * - Depth-1 drop-oldest latest-frame coalescing (`pendingLatestFrame` slot).
 * - Immediate `bitmap.close()` after `ctx.drawImage(...)` to prevent GPU/RAM leaks.
 * - Guaranteed post-draw `{ type: 'frameAck', nodeId, sessionId, seq }` inside `finally`
 *   even on decode failure so upstream credit windows never stall.
 */
export class FrameBus {
  private readonly decodeImageBitmap: ImageBitmapDecoder;
  private readonly consumers = new Map<string, ConsumerSlot>();
  private readonly lastFrameByKey = new Map<string, InboundFramePacket>();
  private port: MessagePortLike | null = null;
  private windowListener: ((event: MessageEvent) => void) | null = null;

  constructor(options: FrameBusOptions = {}) {
    this.decodeImageBitmap =
      options.decodeImageBitmap ??
      ((blob: Blob) => {
        if (typeof globalThis.createImageBitmap !== 'function') {
          return Promise.reject(new Error('createImageBitmap is unavailable in this environment'));
        }
        return globalThis.createImageBitmap(blob);
      });

    if (options.autoListenWindow !== false && typeof window !== 'undefined') {
      this.windowListener = (event: MessageEvent) => {
        if (event.source !== window) {
          return;
        }
        const data = event.data as Record<string, unknown> | null;
        if (
          !data ||
          data.type !== FRAME_PORT_IPC_CHANNEL ||
          data.marker !== FRAME_PORT_WINDOW_MARKER
        ) {
          return;
        }
        const transferred = event.ports?.[0];
        if (transferred) {
          this.attachPort(transferred);
        }
      };
      window.addEventListener('message', this.windowListener);
    }
  }

  hasPort(): boolean {
    return this.port !== null;
  }

  attachPort(port: MessagePortLike): void {
    if (this.port && this.port !== port) {
      try {
        this.port.onmessage = null;
        this.port.close?.();
      } catch {
        // Ignore teardown errors on replaced port
      }
    }

    this.port = port;
    port.onmessage = (event) => {
      if (isInboundFramePacket(event.data)) {
        this.handleInboundFrame(event.data);
      }
    };
    port.start?.();
  }

  subscribe(key: string, consumer: FrameCanvasConsumer): () => void {
    const existing = this.consumers.get(key);
    if (existing) {
      existing.disposed = true;
      this.discardPendingFrame(existing);
    }

    const slot: ConsumerSlot = {
      consumer,
      decoding: false,
      pendingLatestFrame: null,
      disposed: false,
    };
    this.consumers.set(key, slot);

    // Repaint last cached clean frame immediately when switching views or remounting tiles.
    const cached = this.lastFrameByKey.get(key);
    if (cached) {
      this.enqueueDecode(key, slot, cached, false);
    }

    return () => {
      slot.disposed = true;
      this.discardPendingFrame(slot);
      if (this.consumers.get(key) === slot) {
        this.consumers.delete(key);
      }
    };
  }

  clearSession(key: string): void {
    this.lastFrameByKey.delete(key);
    const slot = this.consumers.get(key);
    if (slot) {
      this.discardPendingFrame(slot);
    }
  }

  dispose(): void {
    if (this.windowListener && typeof window !== 'undefined') {
      window.removeEventListener('message', this.windowListener);
      this.windowListener = null;
    }
    for (const slot of this.consumers.values()) {
      slot.disposed = true;
      this.discardPendingFrame(slot);
    }
    this.consumers.clear();
    this.lastFrameByKey.clear();
    if (this.port) {
      try {
        this.port.onmessage = null;
        this.port.close?.();
      } catch {
        // Ignore close errors
      }
      this.port = null;
    }
  }

  private handleInboundFrame(frame: InboundFramePacket): void {
    const key = makeTileKey(frame.nodeId, frame.sessionId);
    this.lastFrameByKey.set(key, frame);

    const slot = this.consumers.get(key);
    if (!slot || slot.disposed) {
      this.postAck(frame.nodeId, frame.sessionId, frame.seq);
      return;
    }

    this.enqueueDecode(key, slot, frame, true);
  }

  private enqueueDecode(
    key: string,
    slot: ConsumerSlot,
    frame: InboundFramePacket,
    shouldAck: boolean,
  ): void {
    if (slot.decoding) {
      // Depth-1 drop-oldest slot: ACK any unacked pending frame before overwriting with the newest frame.
      this.discardPendingFrame(slot);
      slot.pendingLatestFrame = { frame, shouldAck };
      return;
    }

    slot.decoding = true;
    void this.drainSlot(key, slot, frame, shouldAck);
  }

  private discardPendingFrame(slot: ConsumerSlot): void {
    const pending = slot.pendingLatestFrame;
    if (!pending) {
      return;
    }
    slot.pendingLatestFrame = null;
    if (pending.shouldAck) {
      this.postAck(pending.frame.nodeId, pending.frame.sessionId, pending.frame.seq);
    }
  }

  private async drainSlot(
    key: string,
    slot: ConsumerSlot,
    initialFrame: InboundFramePacket,
    initialShouldAck: boolean,
  ): Promise<void> {
    let currentFrame: InboundFramePacket | null = initialFrame;
    let shouldAckCurrent = initialShouldAck;

    while (currentFrame !== null) {
      const frame = currentFrame;
      const ackThis = shouldAckCurrent;
      let bitmap: ImageBitmapLike | null = null;

      try {
        if (!slot.disposed) {
          const blob = new Blob([frame.jpegBytes as BlobPart], { type: 'image/jpeg' });
          bitmap = await this.decodeImageBitmap(blob);

          if (!slot.disposed) {
            const canvas = slot.consumer.canvas;
            const targetW =
              Number.isFinite(bitmap.width) && bitmap.width > 0 ? bitmap.width : frame.width;
            const targetH =
              Number.isFinite(bitmap.height) && bitmap.height > 0 ? bitmap.height : frame.height;
            if (targetW > 0 && targetH > 0) {
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
              }
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(bitmap as unknown as CanvasImageSource, 0, 0, targetW, targetH);
              }
            }
            slot.consumer.onFrameRendered?.(frame, { width: targetW, height: targetH });
          }
        }
      } catch (err) {
        if (!slot.disposed) {
          slot.consumer.onDecodeError?.(err, frame);
        }
      } finally {
        if (bitmap) {
          try {
            bitmap.close();
          } catch {
            // Ignore close errors
          }
        }
        if (ackThis) {
          this.postAck(frame.nodeId, frame.sessionId, frame.seq);
        }
      }

      if (slot.disposed || this.consumers.get(key) !== slot) {
        this.discardPendingFrame(slot);
        break;
      }

      if (slot.pendingLatestFrame) {
        const next = slot.pendingLatestFrame;
        slot.pendingLatestFrame = null;
        currentFrame = next.frame;
        shouldAckCurrent = next.shouldAck;
      } else {
        currentFrame = null;
      }
    }

    slot.decoding = false;
  }

  private postAck(nodeId: string, sessionId: string, seq: number): void {
    if (!this.port) {
      return;
    }
    const ack: OutboundFrameAck = {
      type: 'frameAck',
      nodeId,
      sessionId,
      seq,
    };
    try {
      this.port.postMessage(ack);
    } catch {
      // Ignore postMessage failure on closed port
    }
  }
}

export const sharedFrameBus = new FrameBus();
