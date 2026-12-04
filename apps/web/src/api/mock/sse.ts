import type { MockSseStream } from "./types";

/** One subscriber's queue of framed server-sent events. */
export interface FrameQueue extends MockSseStream {
  push(frame: string): void;
  /** Ends the stream: queued frames are still delivered, then the reader sees `done`. */
  close(): void;
  readonly closed: boolean;
}

export function createFrameQueue(): FrameQueue {
  const frames: string[] = [];
  const waiters: Array<(result: IteratorResult<string>) => void> = [];
  let closed = false;

  const close = () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter({ value: undefined, done: true });
  };

  return {
    get closed() {
      return closed;
    },
    push(frame) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: frame, done: false });
      else frames.push(frame);
    },
    close,
    async next() {
      const frame = frames.shift();
      if (frame !== undefined) return { value: frame, done: false };
      if (closed) return { value: undefined, done: true };
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    cancel: close,
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

/** An OpenCode server event as it travels over SSE: the type rides inside the JSON payload. */
export function sseEvent(type: string, payload: unknown): string {
  return `data: ${JSON.stringify({ type, payload })}\n\n`;
}
