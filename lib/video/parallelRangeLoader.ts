/**
 * hls.js fragment loader that downloads one segment over several connections.
 *
 * Rewind plays the broadcast's VOD through /api/proxy (Twitch sends no CORS
 * headers for VODs), and a single proxied connection delivers a source-quality
 * segment more slowly than it plays back. Splitting the segment into byte
 * ranges fetched side by side roughly doubles the throughput, which is the
 * difference between rewind stalling forever and keeping ahead of playback.
 */

import type {
  FragmentLoaderContext,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderStats,
} from 'hls.js';

// The first request doubles as the size probe, so keep it small: everything
// after it can run in parallel.
const PROBE_BYTES = 256 * 1024;
const PARALLEL_CONNECTIONS = 4;
// Below this, splitting costs more in round trips than it saves.
const MIN_PART_BYTES = 256 * 1024;

function createStats(): LoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

/** Split the bytes after the probe into at most `connections` ranges. */
export function planRanges(
  total: number,
  alreadyLoaded: number,
  connections: number = PARALLEL_CONNECTIONS,
  minPartBytes: number = MIN_PART_BYTES,
): Array<[number, number]> {
  const remaining = total - alreadyLoaded;
  if (remaining <= 0) return [];

  const parts = Math.max(1, Math.min(connections, Math.floor(remaining / minPartBytes) || 1));
  const partSize = Math.ceil(remaining / parts);
  const ranges: Array<[number, number]> = [];
  for (let start = alreadyLoaded; start < total; start += partSize) {
    ranges.push([start, Math.min(start + partSize, total) - 1]);
  }
  return ranges;
}

function parseTotalBytes(contentRange: string | null): number | null {
  const match = contentRange?.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
  return match ? parseInt(match[1], 10) : null;
}

class HttpStatusError extends Error {
  constructor(public status: number, statusText: string) {
    super(`HTTP ${status} ${statusText}`);
  }
}

export class ParallelRangeLoader implements Loader<FragmentLoaderContext> {
  context: FragmentLoaderContext | null = null;
  stats: LoaderStats = createStats();
  private callbacks: LoaderCallbacks<FragmentLoaderContext> | null = null;
  private controller: AbortController | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;

  // hls.js constructs loaders with its config; nothing in it is needed here.
  constructor(_config?: unknown) {}

  destroy(): void {
    this.callbacks = null;
    this.abortInternal();
    this.context = null;
  }

  abort(): void {
    const { callbacks, context } = this;
    const wasLoading = this.controller !== null;
    this.abortInternal();
    if (wasLoading && context) {
      callbacks?.onAbort?.(this.stats, context, null);
    }
  }

  private abortInternal(): void {
    if (this.timeout !== null) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    if (this.controller) {
      this.stats.aborted = true;
      this.controller.abort();
      this.controller = null;
    }
  }

  load(
    context: FragmentLoaderContext,
    config: LoaderConfiguration,
    callbacks: LoaderCallbacks<FragmentLoaderContext>,
  ): void {
    this.context = context;
    this.callbacks = callbacks;
    const stats = this.stats;
    stats.loading.start = performance.now();

    const controller = new AbortController();
    this.controller = controller;
    let timedOut = false;
    this.timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, config.loadPolicy?.maxLoadTimeMs ?? config.timeout);

    const fetchBytes = async (start: number, end: number): Promise<Response> => {
      const response = await fetch(context.url, {
        headers: { Range: `bytes=${start}-${end}` },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new HttpStatusError(response.status, response.statusText);
      }
      return response;
    };

    const run = async (): Promise<ArrayBuffer> => {
      // A segment the playlist addresses as a byte range of a larger file.
      const offset = context.rangeStart ?? 0;
      const limit = context.rangeEnd ? context.rangeEnd - offset : null;

      const probeEnd = offset + (limit === null ? PROBE_BYTES : Math.min(PROBE_BYTES, limit)) - 1;
      const probe = await fetchBytes(offset, probeEnd);
      stats.loading.first = performance.now();
      const head = await probe.arrayBuffer();

      const fileSize = parseTotalBytes(probe.headers.get('content-range'));
      if (probe.status !== 206 || fileSize === null) {
        // No range support on this response: the body is the whole resource.
        stats.loaded = stats.total = head.byteLength;
        return head;
      }

      const total = (limit === null ? fileSize : Math.min(fileSize, offset + limit)) - offset;
      stats.total = total;
      stats.loaded = head.byteLength;
      if (head.byteLength >= total) {
        return head;
      }

      const ranges = planRanges(total, head.byteLength);
      const parts = await Promise.all(ranges.map(async ([start, end]) => {
        const part = await (await fetchBytes(offset + start, offset + end)).arrayBuffer();
        if (part.byteLength !== end - start + 1) {
          throw new Error(`Range ${start}-${end} returned ${part.byteLength} bytes`);
        }
        stats.loaded += part.byteLength;
        return part;
      }));

      const whole = new Uint8Array(total);
      whole.set(new Uint8Array(head), 0);
      ranges.forEach(([start], i) => whole.set(new Uint8Array(parts[i]), start));
      return whole.buffer;
    };

    run().then(data => {
      if (stats.aborted || this.controller !== controller) return;
      this.finish();
      stats.loading.end = performance.now();
      stats.loaded = stats.total = data.byteLength;
      stats.chunkCount = 1;
      const elapsed = Math.max(1, stats.loading.end - stats.loading.first);
      stats.bwEstimate = (data.byteLength * 8000) / elapsed;
      callbacks.onProgress?.(stats, context, data, null);
      callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
    }).catch(error => {
      if (this.controller !== controller) return;
      const wasAborted = stats.aborted;
      controller.abort();
      this.finish();
      if (timedOut) {
        callbacks.onTimeout(stats, context, null);
      } else if (!wasAborted) {
        const code = error instanceof HttpStatusError ? error.status : 0;
        callbacks.onError({ code, text: String(error?.message ?? error) }, context, null, stats);
      }
    });
  }

  private finish(): void {
    if (this.timeout !== null) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    this.controller = null;
  }
}
