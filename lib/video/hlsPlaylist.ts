/**
 * Pure M3U8 playlist utilities — no browser dependencies.
 * Safe to import from server-side routes.
 *
 * Twitch injects mid-roll and pre-roll ads into the HLS playlist using
 * EXT-X-DATERANGE tags with CLASS="twitch-stitched-ad" (or similar).
 * The ad content lives inside DISCONTINUITY blocks in the media playlist.
 */

const AD_DATERANGE_PATTERN = /^#EXT-X-DATERANGE:.*(?:CLASS="twitch-stitched-ad"|ID="stitched-ad|CLASS="twitch-ad"|stitched-ad|X-TV-TWITCH-AD-[A-Z0-9-]+|MIDROLL|PREROLL|COMMERCIAL|SCTE35-OUT|X-TV-TWITCH-LIVE-SEQUENCE|X-TV-TWITCH-ELAPSED-SECS)/i;
// Twitch "multi ad format" markers describe ads the official player renders
// client-side (overlays / side-by-side). The segments under them are still the
// live broadcast, so the marker is metadata only: drop the tag, keep the video.
const METADATA_ONLY_AD_DATERANGE_PATTERN = /^#EXT-X-DATERANGE:.*CLASS="twitch-maf-ad"/i;
const AD_SCTE35_PATTERN = /^#EXT-X-(?:SCTE35|SPLICEPOINT-SCTE35|OATCLS-SCTE35)/i;
const AD_SCTE35_OUT_PATTERN = /^#EXT-X-SCTE35-OUT/i;
const AD_SCTE35_IN_PATTERN = /^#EXT-X-SCTE35-IN/i;
const AD_CUE_OUT_PATTERN = /^#EXT-X-CUE-OUT/i;
const AD_CUE_OUT_CONT_PATTERN = /^#EXT-X-CUE-OUT-CONT/i;
const AD_CUE_IN_PATTERN = /^#EXT-X-CUE-IN/i;
const DISCONTINUITY_PATTERN = /^#EXT-X-DISCONTINUITY$/;
const PREFETCH_PATTERN = /^#EXT-X-TWITCH-PREFETCH:/;
const EXTINF_PATTERN = /^#EXTINF:([0-9.]+)/;
const DATERANGE_DURATION_PATTERN = /(?:DURATION|PLANNED-DURATION)=([0-9.]+)/i;
const CUE_OUT_DURATION_PATTERN = /(?:Duration|DURATION)=([0-9.]+)/;
const CUE_OUT_ELAPSED_PATTERN = /(?:ElapsedTime|ELAPSED)=([0-9.]+)/;
const CUE_OUT_INLINE_DURATION_PATTERN = /^#EXT-X-CUE-OUT:([0-9.]+)/i;
const LIVE_EXTINF_PATTERN = /^#EXTINF:[0-9.]+,live\b/i;
// Twitch titles stitched ad segments with the ad source and creative id, e.g.
// `#EXTINF:2.000,Amazon|2474283100495.0`. Broadcast segments are titled `live`
// and VOD segments have no title, so a `source|id` title always means an ad.
const AD_EXTINF_TITLE_PATTERN = /^#EXTINF:[0-9.]+,[^,|\s]+\|\S/;
// Markers Twitch repeats throughout an ad break (progress beacons). They say
// an ad is running but carry their own short DURATION, so they must never
// restart the ad-duration countdown of the break they sit inside.
const AD_PROGRESS_DATERANGE_PATTERN = /^#EXT-X-DATERANGE:.*CLASS="twitch-ad-quartile"/i;
const PROGRAM_DATE_TIME_PATTERN = /^#EXT-X-PROGRAM-DATE-TIME:(.+)$/;
const MEDIA_SEQUENCE_PATTERN = /^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/;
const AD_SEGMENT_HINT_PATTERN = /(?:^|[,/_.?&=-])(?:ad|ads|advert|advertisement|commercial|stitched-ad|stitched_ad|preroll|pre-roll|midroll|mid-roll)(?:$|[,/_.?&=-])/i;
const MAX_READABLE_PATH_PART_LENGTH = 64;
const URI_TAG_PATTERN = /^#EXT-X-(?:MAP|MEDIA|I-FRAME-STREAM-INF):/;
const URI_ATTRIBUTE_PATTERN = /URI="([^"]+)"/;
const AD_RESOURCE_HOSTS = [
  'ads.twitch.tv',
  'twitchads.com',
  'pubads.g.doubleclick.net',
  'googleads.g.doubleclick.net',
  'googlesyndication.com',
  'amazon-adsystem.com',
];
const AD_TRACKING_URL_PATTERNS = [
  /(X-TV-TWITCH-AD-URL=")(?:[^"]*)(")/g,
  /(X-TV-TWITCH-AD-CLICK-TRACKING-URL=")(?:[^"]*)(")/g,
] as const;

function sanitizeAdMetadata(line: string): string {
  let sanitized = line;
  for (const pattern of AD_TRACKING_URL_PATTERNS) {
    sanitized = sanitized.replace(pattern, '$1https://twitch.tv$2');
  }
  return sanitized;
}

function isMetadataOnlyAdMarker(line: string): boolean {
  return METADATA_ONLY_AD_DATERANGE_PATTERN.test(line);
}

function isAdStartMarker(line: string): boolean {
  if (isMetadataOnlyAdMarker(line)) {
    return false;
  }

  return AD_DATERANGE_PATTERN.test(line) ||
    AD_SCTE35_OUT_PATTERN.test(line) ||
    AD_CUE_OUT_PATTERN.test(line) ||
    AD_CUE_OUT_CONT_PATTERN.test(line) ||
    (AD_SCTE35_PATTERN.test(line) && !AD_SCTE35_IN_PATTERN.test(line));
}

function isAdEndMarker(line: string): boolean {
  return AD_SCTE35_IN_PATTERN.test(line) || AD_CUE_IN_PATTERN.test(line);
}

function isMediaResourceLine(line: string): boolean {
  return !line.startsWith('#') && line.trim().length > 0;
}

function getAdDurationTarget(line: string): number {
  const daterangeDuration = line.match(DATERANGE_DURATION_PATTERN);
  if (daterangeDuration) {
    return parseFloat(daterangeDuration[1]);
  }

  const cueDuration = line.match(CUE_OUT_DURATION_PATTERN) || line.match(CUE_OUT_INLINE_DURATION_PATTERN);
  if (!cueDuration) {
    return 0;
  }

  const duration = parseFloat(cueDuration[1]);
  const elapsed = parseFloat(line.match(CUE_OUT_ELAPSED_PATTERN)?.[1] || '0');
  return Math.max(duration - elapsed, 0);
}

export function isLikelyAdResourceUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#')) {
    return false;
  }

  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();
    if (AD_RESOURCE_HOSTS.some(host => hostname === host || hostname.endsWith(`.${host}`))) {
      return true;
    }
    // Twitch segment URLs carry long opaque base64url tokens that contain
    // "-ad_"-style substrings by chance, so they cannot be used as hints.
    // Directory names are no better: VOD paths embed the channel login.
    // So only a short, readable file name counts as a hint.
    const fileName = url.pathname.split('/').pop() || '';
    return fileName.length <= MAX_READABLE_PATH_PART_LENGTH
      && AD_SEGMENT_HINT_PATTERN.test(`/${fileName}`);
  } catch {
    return AD_SEGMENT_HINT_PATTERN.test(trimmed);
  }
}

function stripResidualAdSegments(lines: string[]): string[] {
  const output: string[] = [];
  let pendingExtinf: string | null = null;

  for (const rawLine of lines) {
    const line = sanitizeAdMetadata(rawLine);

    if (PREFETCH_PATTERN.test(line)) {
      continue;
    }

    if (AD_DATERANGE_PATTERN.test(line) || isMetadataOnlyAdMarker(line)) {
      continue;
    }

    if (isAdStartMarker(line) || isAdEndMarker(line)) {
      continue;
    }

    if (EXTINF_PATTERN.test(line)) {
      pendingExtinf = line;
      continue;
    }

    if (isMediaResourceLine(line)) {
      if (pendingExtinf) {
        if (!AD_SEGMENT_HINT_PATTERN.test(pendingExtinf) && !isLikelyAdResourceUrl(line)) {
          output.push(pendingExtinf);
          output.push(line);
        }
        pendingExtinf = null;
      } else {
        output.push(line);
      }
      continue;
    }

    if (pendingExtinf) {
      output.push(pendingExtinf);
      pendingExtinf = null;
    }

    output.push(line);
  }

  if (pendingExtinf) {
    output.push(pendingExtinf);
  }

  return output;
}

/**
 * Strip ad segments from a Twitch HLS media playlist.
 * Returns the cleaned playlist text.
 *
 * Strategy: when an ad-marker tag is seen (DATERANGE stitched-ad, SCTE35-OUT,
 * CUE-OUT, CUE-OUT-CONT), enter ad mode. Exit on any of:
 *   - explicit close tag (SCTE35-IN, CUE-IN)
 *   - a segment labelled `live` (Twitch titles stitched ad segments otherwise)
 *   - accumulated EXTINF durations meeting/exceeding a DATERANGE DURATION=
 *   - a second DISCONTINUITY after entering ad mode (bounds the ad region)
 */
export function stripAdSegments(playlistText: string): string {
  const normalizedText = playlistText.replace(/\r/g, '');
  const lines = normalizedText.split('\n');
  const output: string[] = [];
  let sawAdMarkers = false;

  let inAd = false;
  let adDurationTarget = 0;
  let adDurationElapsed = 0;
  let discontinuitiesSeen = 0;
  let droppedAdSegments = 0;
  let pendingAdSegmentDuration = 0;

  const exitAd = () => {
    inAd = false;
    adDurationTarget = 0;
    adDurationElapsed = 0;
    discontinuitiesSeen = 0;
    droppedAdSegments = 0;
    pendingAdSegmentDuration = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = sanitizeAdMetadata(lines[i]);

    if (isMetadataOnlyAdMarker(line)) {
      continue;
    }

    if (inAd && AD_PROGRESS_DATERANGE_PATTERN.test(line)) {
      continue;
    }

    if (isAdStartMarker(line)) {
      sawAdMarkers = true;
      inAd = true;
      adDurationTarget = getAdDurationTarget(line);
      adDurationElapsed = 0;
      discontinuitiesSeen = 0;
      droppedAdSegments = 0;
      pendingAdSegmentDuration = 0;
      continue;
    }

    if (isAdEndMarker(line)) {
      exitAd();
      continue;
    }

    if (!inAd && isMediaResourceLine(line) && isLikelyAdResourceUrl(line)) {
      sawAdMarkers = true;
      continue;
    }

    // An ad segment outside a marked ad region: the break's opening marker has
    // scrolled out of the live window, or its duration estimate ran short.
    if (!inAd && AD_EXTINF_TITLE_PATTERN.test(line)) {
      sawAdMarkers = true;
      if (PROGRAM_DATE_TIME_PATTERN.test(output[output.length - 1] ?? '')) {
        output.pop();
      }
      while (i + 1 < lines.length && !isMediaResourceLine(lines[i + 1])) i++;
      i++;
      continue;
    }

    if (inAd) {
      if (PREFETCH_PATTERN.test(line)) continue;
      if (line.startsWith('#EXT-X-DATERANGE:') || line.startsWith('#EXT-X-CUE-')) continue;

      if (DISCONTINUITY_PATTERN.test(line)) {
        discontinuitiesSeen++;
        if (discontinuitiesSeen >= 2 || droppedAdSegments > 0) {
          exitAd();
          output.push(line);
        }
        continue;
      }

      const extinf = line.match(EXTINF_PATTERN);
      if (extinf) {
        // A segment Twitch labels `live` is never ad content, whatever the
        // surrounding markers claim. Dropping these empties the playlist.
        if (LIVE_EXTINF_PATTERN.test(line)) {
          exitAd();
          output.push(line);
          continue;
        }
        pendingAdSegmentDuration = parseFloat(extinf[1]);
        continue;
      }

      // Segment URL line: drop
      if (isMediaResourceLine(line)) {
        droppedAdSegments++;
        adDurationElapsed += pendingAdSegmentDuration;
        pendingAdSegmentDuration = 0;

        if (adDurationTarget && adDurationElapsed >= adDurationTarget) {
          exitAd();
        }
        continue;
      }

      // Any other tag while in ad: drop
      continue;
    }

    if (PREFETCH_PATTERN.test(line)) {
      continue;
    }

    output.push(line);
  }

  return (sawAdMarkers ? stripResidualAdSegments(output) : output).join('\n');
}

/**
 * Check if a playlist contains ad segments.
 */
export function hasAdSegments(playlistText: string): boolean {
  // Line-anchored patterns are single-line; scan each line of the playlist.
  const lines = playlistText.split('\n');
  for (const line of lines) {
    if (
      isAdStartMarker(line) ||
      isLikelyAdResourceUrl(line)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Wrap a URL through the proxy endpoint to bypass CORS.
 * The custom player must use the app-local route so HLS manifests and
 * resources pass through the same ad-filtering pipeline end to end.
 */
export function proxyUrl(url: string): string {
  return `/api/proxy?url=${encodeURIComponent(url)}`;
}

/**
 * Proxy URL for fetching one playlist whose own host refuses cross-origin
 * requests, without pulling everything it references through the proxy too:
 * the playlist comes back with its upstream URLs intact.
 */
export function proxyUrlKeepingUpstreamUrls(url: string): string {
  return `${proxyUrl(url)}&raw=1`;
}

/**
 * Twitch's master playlist endpoint. It only answers cross-origin requests
 * from twitch.tv, while the media playlists and segments it points at are
 * open to any origin.
 */
export function isUsherChannelMasterUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === 'usher.ttvnw.net'
      && /^\/api(?:\/v2)?\/channel\/hls\/[^/]+\.m3u8$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * True for a Twitch playlist the browser has to fetch through our proxy.
 *
 * Twitch refuses playlist requests whose Origin is a third-party site: the
 * master endpoint sends no CORS headers at all, and media playlists answer
 * 403 for origins such as a self-hosted domain. Video segments are served to
 * any origin, so only playlists need the detour.
 */
export function isTwitchPlaylistUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:'
      && (parsed.hostname === 'ttvnw.net' || parsed.hostname.endsWith('.ttvnw.net'))
      && /\.m3u8$/i.test(parsed.pathname);
  } catch {
    // Relative URLs (already-proxied routes) land here.
    return false;
  }
}

/**
 * Rewrite URLs inside an M3U8 playlist so sub-requests go through the proxy.
 *
 * Twitch variant/segment URIs can be absolute (https://...) or relative
 * (e.g. `1.ts`). Relative URIs would resolve against /api/proxy in the
 * browser (broken), so we resolve them against `baseUrl` — the URL of the
 * manifest itself — before wrapping. If baseUrl is omitted, only absolute
 * URLs are rewritten (legacy behavior; relative lines are left untouched).
 */
export function rewritePlaylistUrls(
  playlistText: string,
  baseUrl?: string,
  wrap: (url: string) => string = proxyUrl,
): string {
  const lines = playlistText.split('\n');
  const out: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();

    // Tags that point at a resource (fMP4 init segments, alternate renditions)
    // carry it in a URI attribute, which needs the same treatment as URL lines.
    if (URI_TAG_PATTERN.test(trimmed)) {
      out.push(line.replace(URI_ATTRIBUTE_PATTERN, (match, uri: string) => {
        try {
          const resolved = /^https?:\/\//i.test(uri)
            ? uri
            : baseUrl ? new URL(uri, baseUrl).toString() : null;
          return resolved ? `URI="${wrap(resolved)}"` : match;
        } catch {
          return match;
        }
      }));
      continue;
    }

    // Tags and blanks pass through
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }

    // Absolute URL — always wrap
    if (/^https?:\/\//i.test(trimmed)) {
      out.push(wrap(trimmed));
      continue;
    }

    // Relative URI — resolve against baseUrl if provided
    if (baseUrl) {
      try {
        const resolved = new URL(trimmed, baseUrl).toString();
        out.push(wrap(resolved));
        continue;
      } catch {
        // Fall through and leave the line untouched
      }
    }

    out.push(line);
  }

  return out.join('\n');
}

export function processHlsPlaylist(
  playlistText: string,
  baseUrl?: string,
  wrap: (url: string) => string = proxyUrl,
): string {
  return rewritePlaylistUrls(stripAdSegments(playlistText), baseUrl, wrap);
}

export function processHlsPlaylistForDirectPlayback(
  playlistText: string,
  baseUrl?: string,
): string {
  return rewritePlaylistUrls(stripAdSegments(playlistText), baseUrl, url => url);
}

/** True for a live media playlist that currently lists no segments at all. */
export function isEmptyLiveMediaPlaylist(playlistText: string): boolean {
  if (!playlistText.includes('#EXT-X-TARGETDURATION') || playlistText.includes('#EXT-X-ENDLIST')) {
    return false;
  }
  return !playlistText.split('\n').some(isMediaResourceLine);
}

/**
 * Remembers which sequence number each segment of a playlist was given, keyed
 * by its EXT-X-PROGRAM-DATE-TIME.
 */
export type MediaSequenceState = Map<string, number>;

/**
 * Keep segment sequence numbers stable across refreshes of an ad-stripped
 * playlist.
 *
 * A player identifies a segment by EXT-X-MEDIA-SEQUENCE plus its position.
 * Removing ad segments shifts every later position, and the shift changes
 * again as the removed segments scroll out of the live window, so the same
 * broadcast segment would be renumbered from one refresh to the next and the
 * player would re-download or skip video. This pins each segment to the number
 * it was first given and rewrites EXT-X-MEDIA-SEQUENCE to match.
 *
 * `state` is updated in place; pass the same object for every refresh of one
 * playlist URL. Playlists without program date-times are returned untouched.
 */
export function stabilizeMediaSequence(playlistText: string, state: MediaSequenceState): string {
  const lines = playlistText.split('\n');
  let sequenceLine = -1;
  let upstreamSequence = 0;
  let pendingDate: string | null = null;
  const segmentDates: (string | null)[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sequence = line.match(MEDIA_SEQUENCE_PATTERN);
    if (sequence) {
      sequenceLine = i;
      upstreamSequence = parseInt(sequence[1], 10);
      continue;
    }
    const date = line.match(PROGRAM_DATE_TIME_PATTERN);
    if (date) {
      pendingDate = date[1].trim();
      continue;
    }
    if (isMediaResourceLine(line)) {
      segmentDates.push(pendingDate);
      pendingDate = null;
    }
  }

  if (sequenceLine === -1 || segmentDates.length === 0 || segmentDates.some(date => !date)) {
    return playlistText;
  }

  let first: number | null = null;
  for (let i = 0; i < segmentDates.length && first === null; i++) {
    const known = state.get(segmentDates[i] as string);
    if (known !== undefined && known - i >= 0) {
      first = known - i;
    }
  }

  if (first === null) {
    // Nothing in common with the previous refresh: number from upstream, but
    // never reuse a number that was already handed out.
    let highest = -1;
    state.forEach(value => { highest = Math.max(highest, value); });
    first = Math.max(upstreamSequence, highest + 1);
  }

  state.clear();
  segmentDates.forEach((date, i) => state.set(date as string, (first as number) + i));

  if (first === upstreamSequence) {
    return playlistText;
  }
  lines[sequenceLine] = `#EXT-X-MEDIA-SEQUENCE:${first}`;
  return lines.join('\n');
}
