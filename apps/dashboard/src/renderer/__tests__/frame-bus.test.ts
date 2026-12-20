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
    // Frame 2 was overwritten in the depth-1 pending slot by frame 3, so frame 2 must be
    // ACKed immediately to prevent upstream credit-window leaks!
    expect(decodeCallCount).toBe(1);
    expect(sentAcks).toEqual([
      {
        type: 'frameAck',
        nodeId: 'node-alpha',
        sessionId: 'sess-1',
        seq: 2,
      },
    ]);

    // Resolve frame 1 decode.
    deferredDecodes[0]!.resolve({
      width: 640,
      height: 400,
      close: () => closedBitmaps.push(1),
    });

    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(2);
    });

    expect(closedBitmaps).toEqual([1]);
    expect(renderedSeqs).toEqual([1]);
    expect(sentAcks[1]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-1',
      seq: 1,
    });

    // Frame 2 was dropped by depth-1 coalescing; decode #2 is frame 3!
    await vi.waitFor(() => {
      expect(decodeCallCount).toBe(2);
    });

    deferredDecodes[1]!.resolve({
      width: 640,
      height: 400,
      close: () => closedBitmaps.push(3),
    });

    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(3);
    });

    expect(closedBitmaps).toEqual([1, 3]);
    expect(renderedSeqs).toEqual([1, 3]);
    expect(drawImageSpy).toHaveBeenCalledTimes(2);
    expect(sentAcks[2]).toEqual({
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

  it('acks discarded unacked pendingLatestFrame on unsubscribe, consumer replacement, clearSession, and dispose without double-acking', async () => {
    const deferredDecodes: Array<{ resolve: (bm: ImageBitmapLike) => void }> = [];
    const bus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: () =>
        new Promise<ImageBitmapLike>((resolve) => {
          deferredDecodes.push({ resolve });
        }),
    });

    const { port, sentAcks, deliver } = createFakePort();
    bus.attachPort(port);

    const key = makeTileKey('node-alpha', 'sess-credit');

    // 1. Unsubscribe while seq 11 is pending behind in-flight seq 10.
    const sub1 = bus.subscribe(key, { canvas: createCanvasWithMockContext().canvas });
    deliver(makePacket(10, 'sess-credit'));
    deliver(makePacket(11, 'sess-credit'));
    expect(sentAcks).toHaveLength(0);

    sub1();
    expect(sentAcks).toEqual([
      { type: 'frameAck', nodeId: 'node-alpha', sessionId: 'sess-credit', seq: 11 },
    ]);

    // Resolving in-flight seq 10 ACKs seq 10 once and does NOT re-ACK seq 11.
    deferredDecodes[0]!.resolve({ width: 640, height: 400, close: vi.fn() });
    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(2);
    });
    expect(sentAcks[1]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 10,
    });

    // 2. Replace consumer via subscribe() while seq 21 is pending behind in-flight seq 20.
    bus.subscribe(key, { canvas: createCanvasWithMockContext().canvas });
    // Cached frame 11 replay is decoding first (shouldAck = false).
    expect(deferredDecodes).toHaveLength(2);
    deliver(makePacket(20, 'sess-credit'));
    // seq 20 is queued behind cached replay -> overwrite with seq 21 ACKs seq 20 immediately!
    deliver(makePacket(21, 'sess-credit'));
    expect(sentAcks).toHaveLength(3);
    expect(sentAcks[2]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 20,
    });

    // Replacing consumer immediately ACKs pending seq 21!
    const sub3 = bus.subscribe(key, { canvas: createCanvasWithMockContext().canvas });
    expect(sentAcks).toHaveLength(4);
    expect(sentAcks[3]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 21,
    });

    // Finish cached replay of old slot (shouldAck = false -> zero extra ACKs) and new slot cached replay.
    deferredDecodes[1]!.resolve({ width: 640, height: 400, close: vi.fn() });
    deferredDecodes[2]!.resolve({ width: 640, height: 400, close: vi.fn() });
    await Promise.resolve();
    await Promise.resolve();
    expect(sentAcks).toHaveLength(4);

    // 3. clearSession() while seq 31 is pending behind in-flight seq 30.
    deliver(makePacket(30, 'sess-credit'));
    deliver(makePacket(31, 'sess-credit'));
    bus.clearSession(key);
    expect(sentAcks).toHaveLength(5);
    expect(sentAcks[4]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 31,
    });

    // Finish seq 30 so slot becomes idle.
    deferredDecodes[3]!.resolve({ width: 640, height: 400, close: vi.fn() });
    await vi.waitFor(() => {
      expect(sentAcks).toHaveLength(6);
    });
    expect(sentAcks[5]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 30,
    });

    // 4. dispose() while seq 41 is pending behind in-flight seq 40.
    deliver(makePacket(40, 'sess-credit'));
    deliver(makePacket(41, 'sess-credit'));
    bus.dispose();
    expect(sentAcks).toHaveLength(7);
    expect(sentAcks[6]).toEqual({
      type: 'frameAck',
      nodeId: 'node-alpha',
      sessionId: 'sess-credit',
      seq: 41,
    });
    sub3();
  });

  it('passes decoded bitmap dimensions to onFrameRendered even when bitmap aspect differs from packet header', async () => {
    const bitmaps: ImageBitmapLike[] = [
      { width: 1280, height: 752, close: vi.fn() },
      { width: 0, height: 0, close: vi.fn() },
    ];
    let idx = 0;

    const bus = new FrameBus({
      autoListenWindow: false,
      decodeImageBitmap: async () => bitmaps[idx++]!,
    });
    const { port, deliver } = createFakePort();
    bus.attachPort(port);

    const { canvas } = createCanvasWithMockContext();
    const observed: Array<{ headerW: number; headerH: number; decodedW: number; decodedH: number }> =
      [];

    bus.subscribe(makeTileKey('node-alpha', 'sess-aspect'), {
      canvas,
      onFrameRendered: (frame, decodedSize) => {
        observed.push({
          headerW: frame.width,
          headerH: frame.height,
          decodedW: decodedSize.width,
          decodedH: decodedSize.height,
        });
      },
    });

    // 1. Clamped 1280x752 JPEG arriving with 1280x800 header.
    deliver({
      nodeId: 'node-alpha',
      sessionId: 'sess-aspect',
      seq: 1,
      width: 1280,
      height: 800,
      flags: 0,
      jpegBytes: new Uint8Array([0xff, 0xd8, 0x01]),
    });

    await vi.waitFor(() => {
      expect(observed).toHaveLength(1);
    });
    expect(observed[0]).toEqual({
      headerW: 1280,
      headerH: 800,
      decodedW: 1280,
      decodedH: 752,
    });
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(752);

    // 2. Zero-sized bitmap falls back cleanly to packet header dimensions.
    deliver({
      nodeId: 'node-alpha',
      sessionId: 'sess-aspect',
      seq: 2,
      width: 1280,
      height: 800,
      flags: 0,
      jpegBytes: new Uint8Array([0xff, 0xd8, 0x02]),
    });

    await vi.waitFor(() => {
      expect(observed).toHaveLength(2);
    });
    expect(observed[1]).toEqual({
      headerW: 1280,
      headerH: 800,
      decodedW: 1280,
      decodedH: 800,
    });

    bus.dispose();
  });
});
