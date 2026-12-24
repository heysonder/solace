import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParallelRangeLoader, planRanges } from '@/lib/video/parallelRangeLoader';

const originalFetch = global.fetch;

function bytes(length: number, step: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * step + (i >> 8)) & 0xff;
  return out;
}

function rangeServer(file: Uint8Array, { supportsRanges = true } = {}) {
  const requested: string[] = [];
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const range = new Headers(init?.headers).get('range') ?? '';
    requested.push(range);
    const match = range.match(/^bytes=(\d+)-(\d+)$/);
    if (!supportsRanges || !match) {
      return new Response(file.slice(), { status: 200 });
    }
    const start = parseInt(match[1], 10);
    const end = Math.min(parseInt(match[2], 10), file.length - 1);
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${file.length}` },
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return requested;
}

function loadWith(loader: ParallelRangeLoader, context: Record<string, unknown> = {}) {
  return new Promise<{ data?: ArrayBuffer; error?: { code: number } }>(resolve => {
    loader.load(
      { url: 'https://app.test/api/proxy?url=seg.ts', responseType: 'arraybuffer', ...context } as any,
      { loadPolicy: { maxLoadTimeMs: 5000 }, timeout: 5000 } as any,
      {
        onSuccess: (response: any) => resolve({ data: response.data as ArrayBuffer }),
        onError: (error: any) => resolve({ error }),
        onTimeout: () => resolve({ error: { code: -1 } }),
      } as any,
    );
  });
}

describe('ParallelRangeLoader', () => {
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('reassembles a segment fetched as several byte ranges', async () => {
    const file = bytes(3_000_000, 31);
    const requested = rangeServer(file);

    const { data } = await loadWith(new ParallelRangeLoader());

    expect(requested.length).toBeGreaterThan(2);
    expect(Buffer.from(data!).equals(Buffer.from(file))).toBe(true);
  });

  it('uses the body as-is when the server ignores range requests', async () => {
    const file = bytes(700_000, 1);
    const requested = rangeServer(file, { supportsRanges: false });

    const { data } = await loadWith(new ParallelRangeLoader());

    expect(requested).toHaveLength(1);
    expect(Buffer.from(data!).equals(Buffer.from(file))).toBe(true);
  });

  it('loads only the byte range the playlist asks for', async () => {
    const file = bytes(2_000_000, 7);
    rangeServer(file);

    const { data } = await loadWith(new ParallelRangeLoader(), { rangeStart: 500_000, rangeEnd: 1_500_000 });

    expect(Buffer.from(data!).equals(Buffer.from(file.slice(500_000, 1_500_000)))).toBe(true);
  });

  it('reports an HTTP failure with its status code', async () => {
    global.fetch = vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;

    const { error } = await loadWith(new ParallelRangeLoader());

    expect(error?.code).toBe(500);
  });

  it('plans contiguous ranges that cover exactly the remaining bytes', () => {
    const ranges = planRanges(8_000_000, 262_144);
    expect(ranges).toHaveLength(4);
    expect(ranges[0][0]).toBe(262_144);
    expect(ranges[ranges.length - 1][1]).toBe(7_999_999);
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i][0]).toBe(ranges[i - 1][1] + 1);
    }
    expect(planRanges(300_000, 262_144)).toEqual([[262_144, 299_999]]);
    expect(planRanges(262_144, 262_144)).toEqual([]);
  });
});
