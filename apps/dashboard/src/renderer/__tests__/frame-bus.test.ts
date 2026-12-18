// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  FrameBus,
  makeTileKey,
  type ImageBitmapLike,
  type MessagePortLike,
} from '../frame-bus.js';
import type { InboundFramePacket } from '../../preload/types.js';

function createFakePort(): {
  port: MessagePortLike;
  sentAcks: unknown[];
  deliver: (packet: InboundFramePacket) => void;
} {
  const sentAcks: unknown[] = [];
  const port: MessagePortLike = {
    onmessage: null,
    postMessage(msg: unknown) {
      sentAcks.push(msg);
    },
    start: vi.fn(),
    close: vi.fn(),
  };

  return {
    port,
    sentAcks,
    deliver(packet: InboundFramePacket) {
      port.onmessage?.({ data: packet } as MessageEvent);
    },
  };
}

function makePacket(seq: number, sessionId = 'sess-1'): InboundFramePacket {
  return {
    nodeId: 'node-alpha',
    sessionId,
    seq,
    width: 640,
    height: 400,
    flags: 0,
    jpegBytes: new Uint8Array([0xff, 0xd8, 0x00, seq & 0xff]),
  };
}

function createCanvasWithMockContext(): {
  canvas: HTMLCanvasElement;
  drawImageSpy: ReturnType<typeof vi.fn>;
} {
  const canvas = document.createElement('canvas');
  const drawImageSpy = vi.fn();
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    drawImage: drawImageSpy,
  } as unknown as CanvasRenderingContext2D);
  return { canvas, drawImageSpy };
}

describe('FrameBus', () => {
  it('enforces single-in-flight decode gating, depth-1 drop-oldest coalescing, bitmap.close(), and post-draw frameAck', async () => {
    const deferredDecodes: Array<{
      resolve: (bm: ImageBitmapLike) => void;
      reject: (err: Error) => void;
    }> = [];
    const closedBitmaps: number[] = [];
    let decodeCallCount = 0;

    const bus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: () => {
        const callIndex = ++decodeCallCount;
        return new Promise<ImageBitmapLike>((resolve, reject) => {
          deferredDecodes.push({
            resolve: (bm) => resolve(bm),
            reject,
          });
          void callIndex;
        });
      },
    });

    const { port, sentAcks, deliver } = createFakePort();
    bus.attachPort(port);

    const { canvas, drawImageSpy } = createCanvasWithMockContext();
    const renderedSeqs: number[] = [];
    bus.subscribe(makeTileKey('node-alpha', 'sess-1'), {
      canvas,
      onFrameRendered: (f) => renderedSeqs.push(f.seq),
    });

    // Deliver 3 frames rapidly while frame 1 is still decoding.
    deliver(makePacket(1));
    deliver(makePacket(2));
    deliver(makePacket(3));

    // Only frame 1 should be decoding right now (single-in-flight!).
    expect(decodeCallCount).toBe(1);
    expect(sentAcks).toHaveLength(0);

    // Resolve frame 1 decode.
    deferredDecodes[0]!.resolve({
      width: 640,
      height: 400,
      close: () => closedBitmaps.push(1),
    });

    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(1);
    });

    expect(closedBitmaps).toEqual([1]);
    expect(renderedSeqs).toEqual([1]);
    expect(sentAcks[0]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 1,
    });

    // Frame 2 must have been dropped by depth-1 coalescing; decode #2 is frame 3!
    await vi.waitFor(() => {
      expect(decodeCallCount).toBe(2);
    });

    deferredDecodes[1]!.resolve({
      width: 640,
      height: 400,
      close: () => closedBitmaps.push(3),
    });

    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(2);
    });

    expect(closedBitmaps).toEqual([1, 3]);
    expect(renderedSeqs).toEqual([1, 3]);
    expect(drawImageSpy).toHaveBeenCalledTimes(2);
    expect(sentAcks[1]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 3,
    });

    bus.dispose();
  });

  it('always emits frameAck in finally even when createImageBitmap rejects', async () => {
    const errorSpy = vi.fn();
    const bus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: () => Promise.reject(new Error('corrupt jpeg')),
    });

    const { port, sentAcks, deliver } = createFakePort();
    bus.attachPort(port);

    const { canvas } = createCanvasWithMockContext();
    bus.subscribe(makeTileKey('node-alpha', 'sess-1'), {
      canvas,
      onDecodeError: errorSpy,
    });

    deliver(makePacket(42));

    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(1);
    });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(sentAcks[0]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 42,
    });

    bus.dispose();
  });

  it('immediately acks frames for unsubscribed sessions so upstream credits never stall', () => {
    const bus = new FrameBus({ autoListenWindow: false });
    const { port, sentAcks, deliver } = createFakePort();
    bus.attachPort(port);

    deliver(makePacket(9, 'sess-unmounted'));

    expect(sentAcks).toEqual([
      {
        type: 'frameAck',
        nodeId: 'node-alpha',
        sessionId: 'sess-unmounted',
        seq: 9,
      },
    ]);

    bus.dispose();
  });
});
