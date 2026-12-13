import type { Response } from 'express';

export interface ParsedSseFrame {
  type: 'data' | 'error' | 'done';
  event?: string;
  data?: string;
}

export const MAX_SSE_BUFFER_BYTES = 1024 * 1024; // 1 MB hard cap against memory exhaustion

/**
 * Streaming SSE parser that decodes arbitrary UTF-8 byte boundaries losslessly via
 * `TextDecoder('utf-8', { stream: true })`, enforces a 1 MB buffer ceiling, and extracts
 * complete SSE events separated by blank lines (handling CRLF split across chunks).
 */
export class SseFrameParser {
  private readonly decoder = new TextDecoder('utf-8');
  private readonly maxBufferBytes: number;
  private buffer = '';

  constructor(maxBufferBytes = MAX_SSE_BUFFER_BYTES) {
    this.maxBufferBytes = Math.max(4096, maxBufferBytes);
  }

  push(chunk: Uint8Array): ParsedSseFrame[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxBufferBytes) {
      this.buffer = '';
      throw Object.assign(
        new Error(`SSE frame buffer exceeded maximum limit (${this.maxBufferBytes} bytes).`),
        { statusCode: 502, code: 'upstream_stream_error' },
      );
    }
    return this.drainBuffer(false);
  }

  flush(): ParsedSseFrame[] {
    this.buffer += this.decoder.decode();
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxBufferBytes) {
      this.buffer = '';
      throw Object.assign(
        new Error(`SSE frame buffer exceeded maximum limit (${this.maxBufferBytes} bytes).`),
        { statusCode: 502, code: 'upstream_stream_error' },
      );
    }
    return this.drainBuffer(true);
  }

  private drainBuffer(flushFinal: boolean): ParsedSseFrame[] {
    const frames: ParsedSseFrame[] = [];
    // Normalize CRLF -> LF on the accumulated buffer so \r at chunk end + \n at next chunk start combines cleanly
    if (this.buffer.includes('\r\n')) {
      this.buffer = this.buffer.replace(/\r\n/g, '\n');
    }

    let boundaryIdx = this.buffer.indexOf('\n\n');
    while (boundaryIdx !== -1) {
      const rawBlock = this.buffer.slice(0, boundaryIdx);
      this.buffer = this.buffer.slice(boundaryIdx + 2);
      const parsed = this.parseBlock(rawBlock);
      if (parsed) frames.push(parsed);
      boundaryIdx = this.buffer.indexOf('\n\n');
    }

    if (flushFinal && this.buffer.trim().length > 0) {
      const parsed = this.parseBlock(this.buffer.replace(/\r/g, ''));
      if (parsed) frames.push(parsed);
      this.buffer = '';
    }

    return frames;
  }

  private parseBlock(rawBlock: string): ParsedSseFrame | null {
    const lines = rawBlock.split('\n');
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue; // SSE comment / keep-alive
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    if (dataLines.length === 0) return null;
    const data = dataLines.join('\n');
    if (data === '[DONE]') {
      return { type: 'done' };
    }
    if (eventName === 'error') {
      return { type: 'error', event: eventName, data };
    }
    return { type: 'data', event: eventName, data };
  }
}

/**
 * Writes an SSE frame to an Express response while respecting downstream backpressure.
 */
export async function writeSseFrameWithBackpressure(
  res: Response,
  frame: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted || res.destroyed || res.writableEnded) {
    return false;
  }
  const canContinue = res.write(frame);
  if (canContinue) return true;

  return new Promise<boolean>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Only transient upstream failures are eligible for bounded gateway retry BEFORE first byte.
 * Client errors (400/401/403/404/422) and aborts are never retried.
 */
export function isRetryableUpstreamStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode === 502 || statusCode === 503 || statusCode === 504;
}

export function computeRetryBackoffMs(
  baseMs: number,
  attempt: number,
  remainingDeadlineMs: number,
): number {
  const exp = Math.min(2000, Math.max(20, baseMs) * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * Math.max(10, Math.round(exp * 0.25)));
  return Math.max(0, Math.min(exp + jitter, Math.max(0, remainingDeadlineMs - 50)));
}
