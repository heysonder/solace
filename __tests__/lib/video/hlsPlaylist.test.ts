import { describe, it, expect } from 'vitest';
import {
  hasAdSegments,
  isEmptyLiveMediaPlaylist,
  isLikelyAdResourceUrl,
  processHlsPlaylist,
  processHlsPlaylistForDirectPlayback,
  proxyUrl,
  rewritePlaylistUrls,
  stabilizeMediaSequence,
  stripAdSegments,
  isTwitchPlaylistUrl,
} from '@/lib/video/hlsPlaylist';

describe('hlsPlaylist', () => {
  describe('hasAdSegments', () => {
    it('detects DATERANGE stitched-ad', () => {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-01-01T00:00:00Z",DURATION=30.0',
        '#EXTINF:2.0,live',
        'segment.ts',
      ].join('\n');
      expect(hasAdSegments(m3u8)).toBe(true);
    });

    it('detects SCTE35-OUT', () => {
      expect(hasAdSegments('#EXTM3U\n#EXT-X-SCTE35-OUT\n')).toBe(true);
    });

    it('detects generic SCTE35 splice markers', () => {
      expect(hasAdSegments('#EXTM3U\n#EXT-X-SCTE35:/DAvAAAAAAAA///wBQb+AAAAAA==\n')).toBe(true);
    });

    it('detects CUE-OUT-CONT when joining during an ad break', () => {
      expect(hasAdSegments('#EXTM3U\n#EXT-X-CUE-OUT-CONT:ElapsedTime=15,Duration=30\n')).toBe(true);
    });

    it('detects ad dateranges that only expose Twitch ad tracking metadata', () => {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="ad-1",START-DATE="2026-01-01T00:00:00Z",X-TV-TWITCH-AD-URL="https://ads.example/ad",X-TV-TWITCH-AD-POD-LENGTH="1"',
        '#EXTINF:2.0,live',
        'segment.ts',
      ].join('\n');
      expect(hasAdSegments(m3u8)).toBe(true);
    });

    it('detects ad dateranges that only expose Twitch live sequence metadata', () => {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="ad-2",START-DATE="2026-01-01T00:00:00Z",X-TV-TWITCH-LIVE-SEQUENCE="9012",X-TV-TWITCH-ELAPSED-SECS="4.5"',
        '#EXTINF:2.0,live',
        'segment.ts',
      ].join('\n');
      expect(hasAdSegments(m3u8)).toBe(true);
    });

    it('returns false for clean playlists', () => {
      const m3u8 = '#EXTM3U\n#EXT-X-VERSION:6\n#EXTINF:2.0,live\nseg.ts\n';
      expect(hasAdSegments(m3u8)).toBe(false);
    });

    it('detects explicit ad resource URLs', () => {
      const m3u8 = '#EXTM3U\n#EXTINF:2.0,\nhttps://video-edge.example.net/path/stitched-ad-1.ts\n';
      expect(hasAdSegments(m3u8)).toBe(true);
    });
  });

  describe('stripAdSegments', () => {
    it('removes DATERANGE-bounded ad segments using DURATION', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-TARGETDURATION:3',
        '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",DURATION=4.0',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,ad',
        'ad-1.ts',
        '#EXTINF:2.0,ad',
        'ad-2.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,live',
        'live-1.ts',
        '#EXTINF:2.0,live',
        'live-2.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad-1.ts');
      expect(out).not.toContain('ad-2.ts');
      expect(out).not.toContain('twitch-stitched-ad');
      expect(out).toContain('live-1.ts');
      expect(out).toContain('live-2.ts');
      expect(out).toContain('#EXTM3U');
    });

    it('exits ad mode on second discontinuity when no DURATION is set', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-2",CLASS="twitch-stitched-ad"',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,ad',
        'ad.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,live',
        'live.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad.ts');
      expect(out).toContain('live.ts');
      expect(out).toContain('#EXT-X-DISCONTINUITY');
    });

    it('exits ad mode on SCTE35-IN', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-SCTE35-OUT',
        '#EXTINF:2.0,ad',
        'ad.ts',
        '#EXT-X-SCTE35-IN',
        '#EXTINF:2.0,live',
        'live.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad.ts');
      expect(out).toContain('live.ts');
    });

    it('strips ad segments when the playlist only contains CUE-OUT-CONT markers', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-CUE-OUT-CONT:ElapsedTime=15,Duration=30',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,ad',
        'ad.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,live',
        'live.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad.ts');
      expect(out).toContain('live.ts');
      expect(out).toContain('#EXT-X-DISCONTINUITY');
    });

    it('preserves unlabeled content segments after an ad range', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-4",CLASS="twitch-stitched-ad"',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,ad',
        'ad.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,',
        'content.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad.ts');
      expect(out).toContain('#EXTINF:2.0,\ncontent.ts');
    });

    it('drops explicit ad resource segments even without cue markers', () => {
      const input = [
        '#EXTM3U',
        '#EXTINF:2.0,',
        'https://video-edge.example.net/path/stitched-ad-1.ts',
        '#EXTINF:2.0,',
        'content.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('stitched-ad-1.ts');
      expect(out).toContain('#EXTINF:2.0,\ncontent.ts');
    });

    it('drops LL-HLS prefetch lines and non-live ad segments after stitched-ad markers', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-3",CLASS="twitch-stitched-ad",X-TV-TWITCH-AD-URL="https://ads.example/ad"',
        '#EXTINF:2.0,ad',
        'ad-1.ts',
        '#EXT-X-TWITCH-PREFETCH:ad-prefetch.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:2.0,live',
        'live-1.ts',
        '#EXT-X-TWITCH-PREFETCH:live-prefetch.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad-1.ts');
      expect(out).not.toContain('ad-prefetch.ts');
      expect(out).not.toContain('live-prefetch.ts');
      expect(out).toContain('live-1.ts');
      expect(out).not.toContain('X-TV-TWITCH-AD-URL');
    });

    it('keeps live segments under client-rendered twitch-maf-ad markers', () => {
      const marker = '#EXT-X-DATERANGE:ID="maf-ad-1794879113-60000000000",CLASS="twitch-maf-ad",START-DATE="2026-11-17T01:31:53.478Z",PLANNED-DURATION=60.000,END-ON-NEXT=YES,X-TTV-MAF-AD-COMMERCIAL-ID="91b1cc6ed5734dd1bd658313a0c91dc0"';
      const segments = Array.from({ length: 14 }, (_, i) => [
        '#EXTINF:2.000,live',
        `https://edge.hls.ttvnw.net/v1/segment/live-${i}.ts`,
      ]).flat();
      const input = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', marker, ...segments].join('\n');

      const out = stripAdSegments(input);
      for (let i = 0; i < 14; i++) {
        expect(out).toContain(`live-${i}.ts`);
      }
      expect(out).not.toContain('twitch-maf-ad');
      expect(hasAdSegments(input)).toBe(false);
    });

    it('never drops live-labelled segments inside a stitched-ad duration window', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-9",CLASS="twitch-stitched-ad",DURATION=30.0',
        '#EXTINF:2.0,Amazon|123',
        'ad-1.ts',
        '#EXTINF:2.0,live',
        'live-1.ts',
        '#EXTINF:2.0,live',
        'live-2.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).not.toContain('ad-1.ts');
      expect(out).toContain('#EXTINF:2.0,live\nlive-1.ts');
      expect(out).toContain('#EXTINF:2.0,live\nlive-2.ts');
    });

    it('does not treat opaque Twitch segment tokens as ad URLs', () => {
      const token = `${'Cv'.repeat(40)}-ad_${'Xy'.repeat(40)}`;
      expect(isLikelyAdResourceUrl(`https://edge.hls.ttvnw.net/v1/segment/${token}.ts`)).toBe(false);
    });

    it('leaves clean playlists untouched (all segments preserved)', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXTINF:2.0,live',
        'a.ts',
        '#EXTINF:2.0,live',
        'b.ts',
      ].join('\n');

      const out = stripAdSegments(input);
      expect(out).toContain('a.ts');
      expect(out).toContain('b.ts');
    });

    it('preserves #EXTM3U header (output remains valid)', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",DURATION=2.0',
        '#EXTINF:2.0,ad',
        'ad.ts',
        '#EXTINF:2.0,live',
        'live.ts',
      ].join('\n');
      const out = stripAdSegments(input);
      expect(out.startsWith('#EXTM3U')).toBe(true);
    });
  });

  describe('rewritePlaylistUrls', () => {
    it('wraps URLs through the app-local proxy route', () => {
      expect(proxyUrl('https://video-edge.twitch.tv/seg.ts')).toBe(
        '/api/proxy?url=https%3A%2F%2Fvideo-edge.twitch.tv%2Fseg.ts',
      );
    });

    it('wraps absolute URLs through the proxy', () => {
      const input = [
        '#EXTM3U',
        '#EXTINF:2.0,',
        'https://video-edge.twitch.tv/seg.ts',
      ].join('\n');
      const out = rewritePlaylistUrls(input);
      expect(out).toContain(proxyUrl('https://video-edge.twitch.tv/seg.ts'));
    });

    it('resolves relative URIs against baseUrl before wrapping', () => {
      const input = '#EXTM3U\n#EXTINF:2.0,\n1.ts\n';
      const out = rewritePlaylistUrls(input, 'https://usher.ttvnw.net/api/channel/hls/foo.m3u8?q=1');
      expect(out).toContain('?url=https%3A%2F%2Fusher.ttvnw.net%2Fapi%2Fchannel%2Fhls%2F1.ts');
    });

    it('leaves relative URLs untouched when no baseUrl is given', () => {
      const input = '#EXTM3U\n#EXTINF:2.0,\nseg.ts\n';
      expect(rewritePlaylistUrls(input)).toBe(input);
    });

    it('rewrites URI attributes on init-segment tags (fMP4 VODs)', () => {
      const input = '#EXTM3U\n#EXT-X-MAP:URI="init-0.mp4"\n#EXTINF:10.000,\n0.mp4';
      const out = rewritePlaylistUrls(input, 'https://d1.cloudfront.net/abc_chan_1/chunked/index-dvr.m3u8');
      expect(out).toContain(`#EXT-X-MAP:URI="/api/proxy?url=${encodeURIComponent('https://d1.cloudfront.net/abc_chan_1/chunked/init-0.mp4')}"`);
      expect(out).toContain(`/api/proxy?url=${encodeURIComponent('https://d1.cloudfront.net/abc_chan_1/chunked/0.mp4')}`);
    });

    it('does not mistake a channel login in a VOD path for an ad', () => {
      expect(isLikelyAdResourceUrl('https://d1.cloudfront.net/abc_ad_guy_123/chunked/12.ts')).toBe(false);
    });

    it('preserves tag and blank lines', () => {
      const input = '#EXTM3U\n#EXT-X-VERSION:6\n\n#EXTINF:2.0,\n1.ts\n';
      const out = rewritePlaylistUrls(input, 'https://host.example/a/b.m3u8');
      expect(out).toContain('#EXT-X-VERSION:6');
      expect(out).toContain('#EXTM3U');
      expect(out).toContain('?url=https%3A%2F%2Fhost.example%2Fa%2F1.ts');
    });
  });

  describe('isLikelyAdResourceUrl', () => {
    it('blocks known ad hosts and explicit ad segment paths', () => {
      expect(isLikelyAdResourceUrl('https://ads.twitch.tv/v1/ad')).toBe(true);
      expect(isLikelyAdResourceUrl('https://video-edge.example.net/path/commercial-1.ts')).toBe(true);
    });

    it('does not block normal Twitch media URLs', () => {
      expect(isLikelyAdResourceUrl('https://video-edge.ord01.hls.ttvnw.net/v1/segment/Cx/abc.ts')).toBe(false);
      expect(isLikelyAdResourceUrl('media-0001.ts')).toBe(false);
    });
  });

  describe('processHlsPlaylist', () => {
    it('strips ad segments before rewriting remaining URLs through the proxy', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-5",CLASS="twitch-stitched-ad",DURATION=2.0',
        '#EXTINF:2.0,ad',
        'ad-1.ts',
        '#EXTINF:2.0,',
        'live-1.ts',
      ].join('\n');

      const out = processHlsPlaylist(input, 'https://usher.ttvnw.net/api/channel/hls/foo.m3u8?token=1');
      expect(out).not.toContain('ad-1.ts');
      expect(out).toContain('/api/proxy?url=https%3A%2F%2Fusher.ttvnw.net%2Fapi%2Fchannel%2Fhls%2Flive-1.ts');
    });
  });

  describe('processHlsPlaylistForDirectPlayback', () => {
    it('strips ads and resolves remaining resources without proxying through Vercel', () => {
      const input = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="stitched-ad-6",CLASS="twitch-stitched-ad",DURATION=2.0',
        '#EXTINF:2.0,ad',
        'ad-1.ts',
        '#EXTINF:2.0,',
        'live-1.ts',
      ].join('\n');

      const out = processHlsPlaylistForDirectPlayback(input, 'https://usher.ttvnw.net/api/channel/hls/foo.m3u8?token=1');
      expect(out).not.toContain('ad-1.ts');
      expect(out).not.toContain('/api/proxy');
      expect(out).toContain('https://usher.ttvnw.net/api/channel/hls/live-1.ts');
    });
  });
  // Shaped like the playlist Twitch serves a viewer who joins on a pre-roll:
  // one stitched-ad marker for the whole break, a progress ("quartile") marker
  // every few segments, ad segments titled `Source|creative-id`, then the
  // broadcast behind a discontinuity.
  describe('Twitch pre-roll playlists', () => {
    const second = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;

    function prerollPlaylist(adSegments: number, liveSegments: number, firstSequence = 0, skipAds = 0): string {
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:5',
        `#EXT-X-MEDIA-SEQUENCE:${firstSequence}`,
      ];
      if (skipAds === 0) {
        lines.push(
          '#EXT-X-DATERANGE:ID="stitched-ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-01-01T00:00:00.000Z",DURATION=15.235,X-TV-TWITCH-AD-POD-LENGTH="1"',
          '#EXT-X-DATERANGE:ID="quartile-1-0",CLASS="twitch-ad-quartile",START-DATE="2026-01-01T00:00:00.000Z",DURATION=2.000,X-TV-TWITCH-AD-QUARTILE="0"',
          '#EXT-X-DISCONTINUITY',
        );
      }
      for (let i = skipAds; i < adSegments; i++) {
        if (i > 0 && i % 2 === 0) {
          lines.push(`#EXT-X-DATERANGE:ID="quartile-1-${i / 2}",CLASS="twitch-ad-quartile",START-DATE="${second(i * 2)}",DURATION=2.000,X-TV-TWITCH-AD-QUARTILE="${i / 2}"`);
        }
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${second(i * 2)}`, '#EXTINF:2.000,Amazon|2474283100495.0', `https://video.ttvnw.net/v1/segment/ad${i}.ts`);
      }
      if (liveSegments > 0) {
        lines.push('#EXT-X-DISCONTINUITY', '#EXT-X-TWITCH-LIVE-SEQUENCE:1544');
      }
      for (let i = 0; i < liveSegments; i++) {
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${second(16 + i * 2)}`, '#EXTINF:2.000,live', `https://video.ttvnw.net/v1/segment/live${i}.ts`);
      }
      return lines.join('\n');
    }

    const segmentsOf = (playlist: string) => playlist.split('\n').filter(line => line.startsWith('https://'));

    it('removes every ad segment even though quartile markers repeat through the break', () => {
      const result = stripAdSegments(prerollPlaylist(8, 0));
      expect(segmentsOf(result)).toEqual([]);
      expect(isEmptyLiveMediaPlaylist(result)).toBe(true);
    });

    it('keeps exactly the broadcast once the pre-roll ends', () => {
      const result = stripAdSegments(prerollPlaylist(8, 3));
      expect(segmentsOf(result)).toEqual([0, 1, 2].map(i => `https://video.ttvnw.net/v1/segment/live${i}.ts`));
      expect(result).toContain('#EXT-X-DISCONTINUITY');
      expect(result).not.toContain('Amazon|');
    });

    it('still removes ad segments after the opening marker scrolls out of the window', () => {
      const result = stripAdSegments(prerollPlaylist(8, 3, 3, 3));
      expect(segmentsOf(result)).toEqual([0, 1, 2].map(i => `https://video.ttvnw.net/v1/segment/live${i}.ts`));
      expect(result).not.toContain('Amazon|');
    });

    it('does not report a VOD or a playlist with segments as empty', () => {
      expect(isEmptyLiveMediaPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:2.0,live\nseg.ts\n')).toBe(false);
      expect(isEmptyLiveMediaPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-ENDLIST\n')).toBe(false);
      expect(isEmptyLiveMediaPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://x/v.m3u8\n')).toBe(false);
    });

    it('gives each broadcast segment the same sequence number on every refresh', () => {
      const state = new Map<string, number>();
      const numbering = (raw: string) => {
        const playlist = stabilizeMediaSequence(stripAdSegments(raw), state);
        const first = parseInt(playlist.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)![1], 10);
        return Object.fromEntries(segmentsOf(playlist).map((url, i) => [url.split('/').pop(), first + i]));
      };

      // Break still fully in the window, then scrolling out one segment at a
      // time, then gone: upstream renumbers the stripped playlist each step.
      const first = numbering(prerollPlaylist(8, 2));
      const refreshes = [
        numbering(prerollPlaylist(8, 4)),
        numbering(prerollPlaylist(8, 5, 3, 3)),
        numbering(prerollPlaylist(8, 6, 8, 8)),
      ];

      for (const refresh of refreshes) {
        expect(refresh['live0.ts']).toBe(first['live0.ts']);
        expect(refresh['live1.ts']).toBe(first['live1.ts']);
      }
      expect(refreshes[2]['live5.ts']).toBe(first['live0.ts'] + 5);
    });

    it('leaves a playlist that never had ads numbered exactly as upstream', () => {
      const state = new Map<string, number>();
      const clean = (sequence: number, from: number) => [
        '#EXTM3U', '#EXT-X-TARGETDURATION:5', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
        ...[0, 1, 2].flatMap(i => [`#EXT-X-PROGRAM-DATE-TIME:${second(from + i * 2)}`, '#EXTINF:2.000,live', `https://video.ttvnw.net/v1/segment/${from + i}.ts`]),
      ].join('\n');

      expect(stabilizeMediaSequence(clean(100, 0), state)).toBe(clean(100, 0));
      expect(stabilizeMediaSequence(clean(101, 2), state)).toBe(clean(101, 2));
    });
  });
});

describe('isTwitchPlaylistUrl', () => {
  it('matches master and media playlists on Twitch hosts', () => {
    expect(isTwitchPlaylistUrl('https://usher.ttvnw.net/api/channel/hls/foo.m3u8?token=1')).toBe(true);
    expect(isTwitchPlaylistUrl('https://use21.playlist.ttvnw.net/v1/playlist/abc.m3u8')).toBe(true);
  });

  it('leaves segments, proxied routes and other hosts alone', () => {
    expect(isTwitchPlaylistUrl('https://abc.j.cloudfront.hls.ttvnw.net/v1/segment/abc.ts')).toBe(false);
    expect(isTwitchPlaylistUrl('/api/proxy?url=https%3A%2F%2Fusher.ttvnw.net%2Fapi%2Fchannel%2Fhls%2Ffoo.m3u8')).toBe(false);
    expect(isTwitchPlaylistUrl('https://example.com/live.m3u8')).toBe(false);
  });
});
