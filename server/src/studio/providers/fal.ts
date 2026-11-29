/**
 * fal.ai text-to-video (LTX 2.3 fast): one synchronous request per scene, then a download of
 * the rendered MP4.
 */
import { writeFile } from 'node:fs/promises';
import { Agent } from 'undici';
import { CLIP_ASPECT_RATIO, CLIP_RESOLUTION } from '../prompts.ts';
import { asRecord } from '../text.ts';
import {
  ContentPolicyError,
  errorMessage,
  isAbortError,
  isConnectError,
  isNetworkError,
  ProviderError,
  RETRYABLE_STATUSES,
} from './errors.ts';
import { parseRetryAfter, withRetry, type RetryPolicy, type Sleep } from './retry.ts';
import type { CallContext, ClipRequest, VideoModel } from './types.ts';

const PROVIDER = 'fal.ai';

export const FAL_LTX_FAST_ENDPOINT = 'https://fal.run/fal-ai/ltx-2.3/text-to-video/fast';
export const CLIP_FPS = 25;
/** How long one render request may take before the scene fails: 15 minutes. */
export const DEFAULT_RENDER_TIMEOUT_MS = 15 * 60_000;

export interface FalVideoOptions {
  apiKey: string;
  endpoint?: string;
  /** Longest wait for the answer to one render request. Default: DEFAULT_RENDER_TIMEOUT_MS. */
  renderTimeoutMs?: number;
  fetch?: typeof fetch;
  retryPolicy?: RetryPolicy;
  sleep?: Sleep;
}

export class FalVideoModel implements VideoModel {
  readonly label = 'LTX 2.3 Fast (fal.ai)';
  readonly #apiKey: string;
  readonly #endpoint: string;
  readonly #renderTimeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #renderFetch: typeof fetch;
  readonly #retryPolicy: RetryPolicy | undefined;
  readonly #sleep: Sleep | undefined;

  constructor(options: FalVideoOptions) {
    this.#apiKey = options.apiKey;
    this.#endpoint = options.endpoint ?? FAL_LTX_FAST_ENDPOINT;
    this.#renderTimeoutMs = options.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
    this.#fetch = options.fetch ?? fetch;
    this.#renderFetch = options.fetch ?? fetchWithoutResponseTimeouts();
    this.#retryPolicy = options.retryPolicy;
    this.#sleep = options.sleep;
  }

  async renderClip(request: ClipRequest, context: CallContext = {}): Promise<void> {
    const scene = `scene ${String(request.scene.index + 1)}`;
    const retry = { ...context, policy: this.#retryPolicy, sleep: this.#sleep };
    const renderRetry = { ...retry, retryIf: isSafeToResend };
    const videoUrl = await withRetry(
      `Render ${scene}`,
      () => this.#requestClip(request, context.signal),
      renderRetry,
    );
    await withRetry(
      `Download ${scene}`,
      () => this.#download(videoUrl, request.outputPath, context.signal),
      retry,
    );
  }

  async #requestClip(request: ClipRequest, signal?: AbortSignal): Promise<string> {
    const deadline = AbortSignal.timeout(this.#renderTimeoutMs);
    try {
      const response = await this.#send(this.#renderFetch, this.#endpoint, {
        method: 'POST',
        headers: { Authorization: `Key ${this.#apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: request.prompt,
          duration: request.durationSeconds,
          resolution: CLIP_RESOLUTION,
          aspect_ratio: CLIP_ASPECT_RATIO,
          fps: CLIP_FPS,
          generate_audio: true,
          // The provider's default; sent explicitly so the intent is visible. Never disabled.
          enable_safety_checker: true,
        }),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      const body = await readJson(response);
      if (!response.ok) throw falError(response.status, response.headers, body);

      const url = asRecord(asRecord(body).video).url;
      if (typeof url !== 'string' || !url) {
        throw new ProviderError('fal.ai returned no video URL.', { provider: PROVIDER, retryable: false });
      }
      return url;
    } catch (error) {
      // A cancelled job keeps its abort error; only the deadline becomes a timeout.
      if (isAbortError(error) && deadline.aborted && !signal?.aborted) {
        throw renderTimeoutError(this.#renderTimeoutMs, error);
      }
      throw error;
    }
  }

  async #download(url: string, outputPath: string, signal?: AbortSignal): Promise<void> {
    const response = await this.#send(this.#fetch, url, { signal });
    if (!response.ok) {
      throw new ProviderError(`Clip download failed with HTTP ${String(response.status)}.`, {
        provider: PROVIDER,
        status: response.status,
        retryable: RETRYABLE_STATUSES.has(response.status),
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
      });
    }
    await writeFile(outputPath, Buffer.from(await response.arrayBuffer()));
  }

  async #send(send: typeof fetch, url: string, init: RequestInit): Promise<Response> {
    try {
      return await send(url, init);
    } catch (error) {
      if (isAbortError(error) || !isNetworkError(error)) throw error;
      throw new ProviderError(`Could not reach fal.ai: ${errorMessage(error)}`, {
        provider: PROVIDER,
        retryable: true,
        cause: error,
      });
    }
  }
}

/**
 * Node's fetch stops waiting 300 seconds after the request when no response headers have
 * arrived (undici's default), whatever the caller's deadline. A render answers only when the
 * clip is ready, so render requests go through an agent without that limit and the render
 * timeout is the only deadline. The request itself is unchanged.
 */
function fetchWithoutResponseTimeouts(): typeof fetch {
  const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  // The agent comes from undici; fetch is typed with the copy of undici's types that ships with
  // @types/node. Passing an undici agent to Node's fetch is the documented way to configure it.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  return (input, init) => fetch(input, { ...init, dispatcher });
}

/**
 * The render request got no answer in time. It is not sent again (see isSafeToResend): fal.ai
 * may still finish and bill the clip.
 */
function renderTimeoutError(timeoutMs: number, cause: unknown): ProviderError {
  return new ProviderError(
    `fal.ai did not answer the render request within ${String(timeoutMs / 1000)} s (STUDIO_RENDER_TIMEOUT_SECONDS). The clip may still have been rendered and billed, so the request was not sent again.`,
    { provider: PROVIDER, retryable: false, cause },
  );
}

/**
 * Whether a failed render request may be sent again. The render is paid and not idempotent:
 * after a timeout, a dropped connection or a 5xx, fal.ai may already be rendering (and billing)
 * the clip. So only a rate limit or a connection that never opened is retried; anything else
 * fails the scene, and the film can be resumed. The download is free and keeps every retry.
 */
export function isSafeToResend(error: unknown): boolean {
  return (error instanceof ProviderError && error.rateLimited) || isConnectError(error);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { detail: text.slice(0, 500) };
  }
}

/**
 * Classifies a fal.ai error response. Model errors carry a `detail` array whose items have a
 * machine-readable `type`; `content_policy_violation` (HTTP 422) means the request was
 * refused by the provider's moderation and must not be retried.
 */
export function falError(status: number, headers: Headers, body: unknown): ProviderError {
  const payload = asRecord(body);
  const details = Array.isArray(payload.detail) ? payload.detail.map(asRecord) : [];
  const policy = details.find((item) => item.type === 'content_policy_violation');
  if (policy) {
    const categories = Array.isArray(policy.categories)
      ? policy.categories.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return new ContentPolicyError(
      `fal.ai rejected the prompt under its content policy${categories.length > 0 ? ` (flagged: ${categories.join(', ')})` : ''}.`,
      { provider: PROVIDER, status, categories },
    );
  }

  const messages = details
    .map((item) => (typeof item.msg === 'string' ? item.msg : null))
    .filter((message): message is string => message !== null);
  const summary =
    messages.join('; ') ||
    (typeof payload.detail === 'string' ? payload.detail : '') ||
    `HTTP ${String(status)}`;
  return new ProviderError(`fal.ai request failed (HTTP ${String(status)}): ${summary.slice(0, 500)}`, {
    provider: PROVIDER,
    status,
    retryable: RETRYABLE_STATUSES.has(status),
    retryAfterMs: parseRetryAfter(headers.get('retry-after')),
  });
}
