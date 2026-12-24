/**
 * Custom hls.js loader that:
 * 1. Keeps video segments browser-side so the app server is not in the media
 *    path (only playlists, which Twitch will not serve to third-party
 *    origins, are fetched through /api/proxy)
 * 2. Resolves relative M3U8 URLs to absolute upstream URLs
 * 3. Strips ad segments from media playlists
 * 4. Waits out ad breaks that leave nothing else to play (pre-rolls)
 *
 * Pure M3U8 helpers live in ./hlsPlaylist so they can be used server-side
 * without pulling in hls.js.
 */

import Hls from 'hls.js';
import {
  hasAdSegments,
  isEmptyLiveMediaPlaylist,
  isTwitchPlaylistUrl,
  processHlsPlaylist,
  processHlsPlaylistForDirectPlayback,
  proxyUrl,
  proxyUrlKeepingUpstreamUrls,
  stabilizeMediaSequence,
  stripAdSegments,
  type MediaSequenceState,
} from './hlsPlaylist';

export { hasAdSegments, processHlsPlaylist, processHlsPlaylistForDirectPlayback, proxyUrl, stripAdSegments };

/** Fired on `window` with `detail.active` while playback waits for an ad break to end. */
export const AD_BREAK_EVENT = 'solace:ad-break';

// While a pre-roll runs, Twitch's playlist holds only ad segments, so the
// filtered playlist is empty. hls.js treats an empty first playlist as fatal,
// so re-poll here until the broadcast shows up instead of handing it over.
const AD_BREAK_POLL_MS = 2000;
const AD_BREAK_MAX_WAIT_MS = 180_000;
const MAX_TRACKED_PLAYLISTS = 8;

function playlistAlreadyUsesProxyRoutes(playlistText: string): boolean {
  return playlistText.includes('/api/proxy?url=');
}

function announceAdBreak(active: boolean): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AD_BREAK_EVENT, { detail: { active } }));
}

export function createAdFilterLoader(): typeof Hls.DefaultConfig.loader {
  const DefaultLoader = Hls.DefaultConfig.loader;
  // Loaders are created per request, so numbering state lives out here.
  const sequenceStates = new Map<string, MediaSequenceState>();

  function sequenceStateFor(url: string): MediaSequenceState {
    let state = sequenceStates.get(url);
    if (!state) {
      if (sequenceStates.size >= MAX_TRACKED_PLAYLISTS) {
        const oldest = sequenceStates.keys().next().value;
        if (oldest !== undefined) sequenceStates.delete(oldest);
      }
      state = new Map();
      sequenceStates.set(url, state);
    }
    return state;
  }

  class AdFilterProxyLoader extends (DefaultLoader as any) {
    private adBreakTimer: ReturnType<typeof setTimeout> | null = null;
    private waitingOnAdBreak = false;

    private endAdBreakWait(): void {
      if (this.adBreakTimer !== null) {
        clearTimeout(this.adBreakTimer);
        this.adBreakTimer = null;
      }
      if (this.waitingOnAdBreak) {
        this.waitingOnAdBreak = false;
        announceAdBreak(false);
      }
    }

    abort(): void {
      this.endAdBreakWait();
      super.abort();
    }

    destroy(): void {
      this.endAdBreakWait();
      super.destroy();
    }

    load(context: any, config: any, callbacks: any): void {
      // Capture the original (pre-proxy) URL so we can resolve relative
      // playlist URIs against it when rewriting.
      const originalUrl: string = context.url;
      const originalOnSuccess = callbacks.onSuccess;
      const startedAt = Date.now();

      const filteredCallbacks = {
        ...callbacks,
        onSuccess: (response: any, stats: any, ctx: any, networkDetails: any) => {
          // Playlists served by /api/proxy already have nested URIs rewritten.
          // Rewriting them again here produces `/api/proxy?url=http://localhost/...`
          // double-wraps that fail the proxy allowlist in Chromium/Firefox.
          if (typeof response.data === 'string' && response.data.includes('#EXTM3U')) {
            const alreadyProxiedPlaylist = playlistAlreadyUsesProxyRoutes(response.data);
            const hadAds = hasAdSegments(response.data);

            let playlist = alreadyProxiedPlaylist
              ? stripAdSegments(response.data)
              : processHlsPlaylistForDirectPlayback(response.data, originalUrl);

            if (
              hadAds
              && typeof this.loadInternal === 'function'
              && isEmptyLiveMediaPlaylist(playlist)
              && Date.now() - startedAt < AD_BREAK_MAX_WAIT_MS
            ) {
              if (!this.waitingOnAdBreak) {
                this.waitingOnAdBreak = true;
                announceAdBreak(true);
                console.log('[AdFilter] Ad break with no broadcast video yet, waiting it out');
              }
              this.adBreakTimer = setTimeout(() => {
                this.adBreakTimer = null;
                // Re-run the same request. Restart the clock first: the load
                // timeout is measured from it and the wait has used it up.
                this.stats.loading.start = self.performance.now();
                this.loadInternal();
              }, AD_BREAK_POLL_MS);
              return;
            }

            playlist = stabilizeMediaSequence(playlist, sequenceStateFor(originalUrl));
            response.data = playlist;
          }

          this.endAdBreakWait();
          originalOnSuccess(response, stats, ctx, networkDetails);
        },
      };

      // Twitch rejects playlist requests made from a third-party origin, so
      // master and media playlists go through our proxy. They come back with
      // upstream URLs intact, so segments still load straight from Twitch.
      const requestContext = isTwitchPlaylistUrl(originalUrl)
        ? { ...context, url: proxyUrlKeepingUpstreamUrls(originalUrl) }
        : context;

      super.load(requestContext, config, filteredCallbacks);
    }
  }

  return AdFilterProxyLoader as unknown as typeof Hls.DefaultConfig.loader;
}
