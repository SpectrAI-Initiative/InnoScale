/**
 * Transport-neutral request and response of the mock API. The Vite dev server
 * adapts Node's request and response objects to these; tests call `handle` directly.
 */
export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** Parsed JSON body, or null. */
  body: unknown;
}

/** Server-sent events, already framed. Ends when the server closes the stream. */
export interface MockSseStream {
  next(): Promise<IteratorResult<string>>;
  cancel(): void;
  [Symbol.asyncIterator](): AsyncIterator<string>;
}

export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  /** Server-sent events for `GET …/event`; the dev server pipes them to the client. */
  stream?: MockSseStream;
  /** Simulates a gateway that is down: the dev server drops the connection without answering. */
  hangup?: boolean;
}
