/**
 * Literoute Zero-Dependency Backend TypeScript Client (v1)
 *
 * Designed for server-side backends (Terminal, StratLab).
 * - NEVER retries POST /v1/chat/completions (bounded retries live exclusively in the gateway).
 * - Preserves SSE framing, multi-byte UTF-8, tool_calls deltas, finish_reason, and usage.
 * - Propagates AbortSignal cancellation directly to the gateway HTTP stream.
 */

export interface LiterouteClientOptions {
  /** Base URL of the Literoute inference listener, e.g. http://127.0.0.1:18440 */
  baseUrl: string;
  /** Scoped non-admin app API key (lgw_...) */
  apiKey: string;
  /** Optional default request timeout in ms (default 60000) */
  defaultTimeoutMs?: number;
}

export interface LiterouteModelInfo {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  privacy_class?: 'private-no-cache' | 'standard';
  max_context_tokens?: number;
  max_output_tokens?: number;
  capabilities?: {
    streaming: boolean;
    tools: boolean;
    structured_output: boolean;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: 'function';
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface ResponseFormat {
  type: 'text' | 'json_object' | 'json_schema';
  json_schema?: {
    name: string;
    description?: string;
    schema: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  tools?: ToolDefinition[];
  tool_choice?: 'none' | 'auto' | 'required' | { type: 'function'; function: { name: string } };
  response_format?: ResponseFormat;
  /** Backend-authenticated end-user ID sent via X-App-User-Id (namespaced by gateway) */
  appUserId?: string;
  /** Optional caller correlation ID sent via X-Request-Id */
  requestId?: string;
  /** Optional idempotency key for non-streaming calls */
  idempotencyKey?: string;
}

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: string | null;
  }>;
  usage?: ChatCompletionUsage;
  x_litegate?: Record<string, unknown>;
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant';
      content?: string | null;
      tool_calls?: ToolCallDelta[];
    };
    finish_reason: string | null;
  }>;
  usage?: ChatCompletionUsage;
  x_litegate?: Record<string, unknown>;
}

export class LiterouteError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly requestId?: string;

  constructor(
    message: string,
    opts: { status: number; code?: string; type?: string; requestId?: string },
  ) {
    super(message);
    this.name = 'LiterouteError';
    this.status = opts.status;
    this.code = opts.code;
    this.type = opts.type;
    this.requestId = opts.requestId;
  }
}

export class LiterouteClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultTimeoutMs: number;

  constructor(options: LiterouteClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  async listModels(opts?: { signal?: AbortSignal }): Promise<LiterouteModelInfo[]> {
    const res = await fetch(`${this.baseUrl}/v1/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: opts?.signal,
    });
    if (!res.ok) {
      throw await this.parseError(res);
    }
    const payload = (await res.json()) as { data?: LiterouteModelInfo[] };
    return payload.data ?? [];
  }

  /**
   * Executes a single non-streaming completion request.
   * Performs ZERO client-side retries to prevent duplicate billing; retries are gateway-owned.
   */
  async chatCompletion(
    req: ChatCompletionRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ChatCompletionResponse> {
    const { headers, body } = this.buildRequestPayload(req, false);
    const signal = this.combineSignal(opts?.signal, opts?.timeoutMs);

    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw await this.parseError(res);
    }

    return (await res.json()) as ChatCompletionResponse;
  }

  /**
   * Streams OpenAI-compatible SSE chunks from Literoute.
   * Performs ZERO client-side retries. Aborting `opts.signal` closes the HTTP stream and propagates cancellation upstream.
   */
  async *streamChatCompletion(
    req: ChatCompletionRequest,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): AsyncGenerator<ChatCompletionChunk, void, void> {
    const { headers, body } = this.buildRequestPayload(req, true);
    const signal = this.combineSignal(opts?.signal, opts?.timeoutMs);

    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...headers, Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      throw await this.parseError(res);
    }
    if (!res.body) {
      throw new LiterouteError('Gateway returned empty response stream.', { status: 502, code: 'empty_stream' });
    }

    const MAX_CLIENT_SSE_BUFFER_BYTES = 1024 * 1024;
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let sawDone = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_CLIENT_SSE_BUFFER_BYTES) {
            throw new LiterouteError('SSE stream buffer exceeded 1 MB safety limit.', {
              status: 502,
              code: 'upstream_stream_error',
            });
          }
          if (buffer.includes('\r\n')) {
            buffer = buffer.replace(/\r\n/g, '\n');
          }
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const rawBlock = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const parsed = this.parseSseBlock(rawBlock);
            if (parsed) {
              if (parsed.kind === 'done') {
                sawDone = true;
                return;
              }
              if (parsed.kind === 'error') {
                throw new LiterouteError(parsed.message, {
                  status: parsed.status ?? 502,
                  code: parsed.code ?? 'upstream_stream_error',
                });
              }
              yield parsed.chunk;
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      }

      buffer += decoder.decode();
      if (buffer.includes('\r\n')) {
        buffer = buffer.replace(/\r\n/g, '\n');
      }
      if (buffer.trim()) {
        const parsed = this.parseSseBlock(buffer.replace(/\r/g, ''));
        if (parsed?.kind === 'done') {
          sawDone = true;
        } else if (parsed?.kind === 'error') {
          throw new LiterouteError(parsed.message, {
            status: parsed.status ?? 502,
            code: parsed.code ?? 'upstream_stream_error',
          });
        } else if (parsed?.kind === 'chunk') {
          yield parsed.chunk;
        }
      }

      if (!sawDone) {
        throw new LiterouteError('Stream ended unexpectedly before [DONE].', {
          status: 502,
          code: 'upstream_stream_error',
        });
      }
    } finally {
      reader.releaseLock();
    }
  }

  private buildRequestPayload(
    req: ChatCompletionRequest,
    stream: boolean,
  ): { headers: Record<string, string>; body: Record<string, unknown> } {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (req.appUserId) headers['X-App-User-Id'] = req.appUserId;
    if (req.requestId) headers['X-Request-Id'] = req.requestId;
    if (req.idempotencyKey && !stream) headers['Idempotency-Key'] = req.idempotencyKey;

    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages,
      stream,
      ...(typeof req.max_tokens === 'number' ? { max_tokens: req.max_tokens } : {}),
      ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.tool_choice !== undefined ? { tool_choice: req.tool_choice } : {}),
      ...(req.response_format ? { response_format: req.response_format } : {}),
    };

    return { headers, body };
  }

  private combineSignal(userSignal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs;
    const timeoutSignal =
      effectiveTimeout > 0 && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(effectiveTimeout)
        : undefined;

    if (userSignal && timeoutSignal && typeof AbortSignal.any === 'function') {
      return AbortSignal.any([userSignal, timeoutSignal]);
    }
    return userSignal ?? timeoutSignal;
  }

  private parseSseBlock(
    rawBlock: string,
  ):
    | { kind: 'done' }
    | { kind: 'chunk'; chunk: ChatCompletionChunk }
    | { kind: 'error'; message: string; code?: string; status?: number }
    | null {
    const lines = rawBlock.split('\n');
    let eventName = '';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }

    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n');
    if (payload === '[DONE]') return { kind: 'done' };

    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (eventName === 'error' || parsed.error) {
        const errObj = (parsed.error ?? parsed) as { message?: string; code?: string; status?: number };
        return {
          kind: 'error',
          message: errObj.message || 'Upstream stream error',
          code: errObj.code,
          status: errObj.status,
        };
      }
      return { kind: 'chunk', chunk: parsed as unknown as ChatCompletionChunk };
    } catch {
      return {
        kind: 'error',
        message: 'Malformed JSON received in SSE stream.',
        code: 'malformed_sse_frame',
        status: 502,
      };
    }
  }

  private async parseError(res: Response): Promise<LiterouteError> {
    const requestId = res.headers.get('x-request-id') ?? res.headers.get('x-litegate-request-id') ?? undefined;
    try {
      const json = (await res.json()) as {
        error?: { message?: string; code?: string; type?: string };
      };
      return new LiterouteError(json.error?.message || `HTTP ${res.status}`, {
        status: res.status,
        code: json.error?.code,
        type: json.error?.type,
        requestId,
      });
    } catch {
      return new LiterouteError(`HTTP ${res.status}`, { status: res.status, requestId });
    }
  }
}
