import { NextRequest, NextResponse } from "next/server";
import {
  isLikelyAdResourceUrl,
  processHlsPlaylist,
  proxyUrl,
  rewritePlaylistUrls,
} from "@/lib/video/hlsPlaylist";

// Ad stripping is on unless a deployment opts out with ENABLE_AD_BLOCKER=false.
function isAdBlockerEnabled(): boolean {
  return process.env.ENABLE_AD_BLOCKER !== 'false';
}

// SECURITY: Only allow same-origin requests or configured origins.
// Returns null when the origin is cross-origin and not on the allowlist —
// callers should omit ACAO entirely (browsers then reject the response).
// Returns '*' only for the opaque 'null' origin (blob: / data: / sandboxed
// iframe contexts such as hls.js blob workers on Firefox). Missing Origin
// header means the request is same-origin or server-to-server — CORS doesn't
// apply, so we also return null there.
function getAllowedOrigin(request: NextRequest): string | null {
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');

  if (!origin) return null;
  if (origin === 'null') return '*';

  // Same-origin: reflect
  try {
    const originUrl = new URL(origin);
    if (originUrl.host === host) {
      return origin;
    }
  } catch {
    return null;
  }

  const allowedOrigins = process.env.ALLOWED_CORS_ORIGINS?.split(',').map(o => o.trim()) || [];
  if (allowedOrigins.includes(origin)) {
    return origin;
  }

  if (process.env.NODE_ENV === 'development' && origin.includes('localhost')) {
    return origin;
  }

  return null;
}

function corsHeadersFor(request: NextRequest): Record<string, string> {
  const allowedOrigin = getAllowedOrigin(request);
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  return headers;
}

// SECURITY: Allowlist of permitted domains to prevent SSRF attacks
const ALLOWED_DOMAINS = [
  'twitch.tv',
  'ttvnw.net',
  'jtvnw.net',
  'cloudfront.net',
  'akamaized.net',
  'akamaihd.net',
];

function validateUrl(urlString: string): boolean {
  try {
    const url = new URL(urlString);
    
    // Only allow HTTPS
    if (url.protocol !== 'https:') {
      return false;
    }
    
    // Check against allowlist
    const hostname = url.hostname.toLowerCase();
    const isAllowed = ALLOWED_DOMAINS.some(domain => 
      hostname === domain || hostname.endsWith('.' + domain)
    );
    
    if (!isAllowed) {
      return false;
    }
    
    // Block private/internal networks
    if (hostname === 'localhost' || 
        hostname.startsWith('127.') ||
        hostname.startsWith('10.') ||
        hostname.startsWith('192.168.') ||
        hostname.includes('internal') ||
        hostname.includes('local')) {
      return false;
    }
    
    return true;
  } catch {
    return false;
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const target = searchParams.get('url');
  
  if (!target) {
    return NextResponse.json({ error: 'Missing target URL' }, { status: 400 });
  }

  if (isAdBlockerEnabled() && isLikelyAdResourceUrl(target)) {
    return new NextResponse(null, {
      status: 204,
      headers: {
        ...corsHeadersFor(request),
        'Cache-Control': 'no-store',
      },
    });
  }

  // SECURITY: Validate URL before making request
  if (!validateUrl(target)) {
    console.error('[proxy] Blocked URL:', target);
    try {
      const parsed = new URL(target);
      console.error('[proxy] Hostname:', parsed.hostname, 'Protocol:', parsed.protocol);
    } catch {
      console.error('[proxy] Could not parse URL');
    }
    return NextResponse.json({ error: 'Invalid or unauthorized URL', blocked: target }, { status: 403 });
  }

  try {
    const upstreamHeaders: Record<string, string> = {
      'User-Agent': 'Mozilla/5.0 (compatible; Twitch-Alt-Proxy/1.0)',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
    };
    // Rewind playback downloads each VOD segment as several byte ranges in
    // parallel, so pass range requests through.
    const range = request.headers.get('range');
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      upstreamHeaders['Range'] = range;
    }

    const response = await fetch(target, { headers: upstreamHeaders });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const contentType = response.headers.get('content-type') || '';

    const corsHeaders = corsHeadersFor(request);

    // Determine if content is text (playlists) or binary (video segments)
    const isText = contentType.includes('mpegurl') ||
      contentType.includes('text/') ||
      contentType.includes('json') ||
      contentType.includes('xml') ||
      target.includes('.m3u8');

    // Don't cache live HLS playlists — they change every few seconds
    const isHls = target.includes('.m3u8') || contentType.includes('mpegurl');
    const cacheControl = isHls ? 'no-cache, no-store' : 'public, max-age=3600';

    if (isText) {
      let content = await response.text();

      // Strip ads and rewrite sub-URLs so nested fetches stay in the proxy.
      // Only touch HLS manifests (identified by #EXTM3U). We emit origin-
      // relative proxy URLs: behind a reverse proxy or tunnel the request's
      // own origin is the internal one (e.g. localhost:3000), which must not
      // leak into the playlist.
      if (content.includes('#EXTM3U')) {
        const stripAds = isAdBlockerEnabled();
        // `raw=1`: the caller only needs this one playlist proxied and will
        // load what it references directly, so leave upstream URLs in place.
        // Ads are left in too: the player strips them itself and needs to
        // see them to know when a pre-roll is running.
        if (searchParams.get('raw') === '1') {
          content = rewritePlaylistUrls(content, target, u => u);
        } else {
          content = stripAds
            ? processHlsPlaylist(content, target, proxyUrl)
            : rewritePlaylistUrls(content, target, proxyUrl);
        }
      }

      return new NextResponse(content, {
        status: 200,
        headers: {
          'Content-Type': contentType || 'text/plain',
          ...corsHeaders,
          'Cache-Control': cacheControl,
        },
      });
    } else {
      // Binary content (video segments, etc.) — pass through as-is
      // Streamed, not buffered: rewind playback pulls multi-megabyte segments.
      const passthrough: Record<string, string> = {};
      for (const name of ['content-length', 'content-range', 'accept-ranges']) {
        const value = response.headers.get(name);
        if (value) passthrough[name] = value;
      }

      return new NextResponse(response.body, {
        status: response.status === 206 ? 206 : 200,
        headers: {
          'Content-Type': contentType || 'application/octet-stream',
          ...passthrough,
          ...corsHeaders,
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length',
          'Cache-Control': cacheControl,
        },
      });
    }
  } catch (error) {
    if (process.env.NODE_ENV === 'development') {
      console.error('Proxy error:', error);
    }
    return NextResponse.json(
      { error: 'Failed to fetch resource' },
      { status: 500 }
    );
  }
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, {
    status: 200,
    headers: corsHeadersFor(request),
  });
}
