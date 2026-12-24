"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { connectChat } from "@/lib/twitch/chat";
import { Tooltip } from "@/components/ui/Tooltip";
import DOMPurify from "dompurify";
import { useStorageListeners, writeStoredValue } from "@/hooks/useStorageListener";
import { STORAGE_KEYS } from "@/lib/constants/storage";
import { UI_CONSTANTS } from "@/lib/constants/ui";
import type { Client } from "tmi.js";

type Badge = {
  setID: string;
  version: string;
  emoji: string;
  title: string;
};

type Emote = {
  id: string;
  name: string;
  urls: {
    "1": string;
    "2": string;
    "4": string;
  };
};

type Msg = {
  id: string;
  user: string;
  displayName: string;
  text: string;
  color?: string;
  badges: Badge[];
  emotes: { [key: string]: string[] };
  timestamp: Date;
  replyTo?: {
    id: string;
    user: string;
    displayName: string;
    message: string;
  };
  isMention: boolean;
};

// SECURITY: Sanitize all user-generated content to prevent XSS
const sanitizeContent = (content: string): string => {
  if (typeof window === 'undefined') return content; // SSR safety
  return DOMPurify.sanitize(content, {
    ALLOWED_TAGS: [], // No HTML tags allowed
    ALLOWED_ATTR: [],
    FORBID_TAGS: ['script', 'object', 'embed', 'link', 'style'],
    USE_PROFILES: { html: false }
  });
};

// SECURITY: Validate emote URLs to prevent malicious content
const isValidEmoteUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    const allowedDomains = [
      'static-cdn.jtvnw.net',
      'cdn.betterttv.net', 
      'cdn.frankerfacez.com',
      'cdn.7tv.app'
    ];
    return allowedDomains.some(domain => parsed.hostname.endsWith(domain));
  } catch {
    return false;
  }
};

function disconnectChatClient(client: Client): void {
  try {
    void Promise.resolve(client.disconnect()).catch(() => {});
  } catch {
    // The client may already be disconnected or mid-close.
  }
}

export default function TwitchChat({ channel, playerMode = "basic" }: { channel: string; playerMode?: "basic" | "enhanced" }) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [replyingTo, setReplyingTo] = useState<Msg | null>(null);
  const [bttvEmotes, setBttvEmotes] = useState<{ [key: string]: Emote }>({});
  const [ffzEmotes, setFfzEmotes] = useState<{ [key: string]: Emote }>({});
  const [seventvEmotes, setSeventvEmotes] = useState<{ [key: string]: Emote }>({});
  const [channelId, setChannelId] = useState<string>("");
  const [isLive, setIsLive] = useState<boolean | null>(null);
  const [scrollPaused, setScrollPaused] = useState(false);
  const scrollPausedRef = useRef(false);
  const [showBadges, setShowBadges] = useState(true);
  const [bttvEnabled, setBttvEnabled] = useState(true);
  const [ffzEnabled, setFfzEnabled] = useState(true);
  const [seventvEnabled, setSeventvEnabled] = useState(true);

  const clientRef = useRef<Client | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollPendingRef = useRef<boolean>(false);
  // Tracks programmatic scrolls so the pause detector ignores them.
  // We match on target scrollTop (with epsilon) plus a sequence id so rapid
  // successive programmatic scrolls don't leave a stale ignore flag set.
  const programmaticScrollTargetRef = useRef<number | null>(null);
  const programmaticScrollSeqRef = useRef<number>(0);
  const lastObservedScrollTopRef = useRef<number>(0);
  // Get credentials from localStorage (set by UserProfile after OAuth)
  const [username, setUsername] = useState<string | undefined>();
  const [oauth, setOauth] = useState<string | undefined>();
  const [credentialsLoaded, setCredentialsLoaded] = useState(false);
  const canSend = !!username && !!oauth;
  // Tokens Twitch has already turned down this session, so a server that
  // keeps handing back the same one cannot cause a reconnect loop.
  const rejectedTokensRef = useRef<Set<string>>(new Set());

  // Load credentials from localStorage
  useEffect(() => {
    const storedUsername = localStorage.getItem(STORAGE_KEYS.TWITCH_USERNAME);
    const storedOauth = localStorage.getItem(STORAGE_KEYS.TWITCH_OAUTH);

    setUsername(storedUsername || undefined);
    setOauth(storedOauth || undefined);
    setCredentialsLoaded(true);
  }, []);

  // Listen for credential changes using custom hook
  useStorageListeners({
    [STORAGE_KEYS.TWITCH_USERNAME]: (value) => setUsername(value || undefined),
    [STORAGE_KEYS.TWITCH_OAUTH]: (value) => setOauth(value || undefined),
  });

  // Load preferences from localStorage
  useEffect(() => {
    const savedShowBadges = localStorage.getItem(STORAGE_KEYS.CHAT_SHOW_BADGES);
    const savedBttv = localStorage.getItem(STORAGE_KEYS.EMOTES_BTTV);
    const savedFfz = localStorage.getItem(STORAGE_KEYS.EMOTES_FFZ);
    const savedSeventv = localStorage.getItem(STORAGE_KEYS.EMOTES_7TV);

    setShowBadges(savedShowBadges !== 'false');
    setBttvEnabled(savedBttv !== 'false');
    setFfzEnabled(savedFfz !== 'false');
    setSeventvEnabled(savedSeventv !== 'false');
  }, []);

  // Listen for preference changes using custom hook
  useStorageListeners({
    [STORAGE_KEYS.CHAT_SHOW_BADGES]: (value) => setShowBadges(value !== 'false'),
    [STORAGE_KEYS.EMOTES_BTTV]: (value) => setBttvEnabled(value !== 'false'),
    [STORAGE_KEYS.EMOTES_FFZ]: (value) => setFfzEnabled(value !== 'false'),
    [STORAGE_KEYS.EMOTES_7TV]: (value) => setSeventvEnabled(value !== 'false'),
  });

  // Enhanced user color - make colors more vibrant
  const enhanceUserColor = (color?: string) => {
    if (!color) return '#e0e6ed';
    
    // Brighten dark colors
    const hex = color.replace('#', '');
    const r = parseInt(hex.substr(0, 2), 16);
    const g = parseInt(hex.substr(2, 2), 16);
    const b = parseInt(hex.substr(4, 2), 16);
    
    // If color is too dark, brighten it
    const brightness = (r * 299 + g * 587 + b * 114) / 1000;
    if (brightness < 120) {
      const factor = 1.8;
      return `rgb(${Math.min(255, r * factor)}, ${Math.min(255, g * factor)}, ${Math.min(255, b * factor)})`;
    }
    
    return color;
  };

  // Enhanced badge mapping with more emojis and descriptions
  const getBadgeInfo = (setID: string, version: string): { emoji: string; title: string; description: string } => {
    const badgeMap: { [key: string]: { emoji: string; title: string; description: string } } = {
      broadcaster: {
        emoji: "👑",
        title: "Broadcaster",
        description: "The channel owner"
      },
      moderator: {
        emoji: "🗡️",
        title: "Moderator",
        description: "Channel moderator"
      },
      subscriber: {
        emoji: "⭐",
        title: "Subscriber",
        description: `Subscriber for ${version} months`
      },
      vip: {
        emoji: "💎",
        title: "VIP",
        description: "Very Important Person"
      },
      premium: {
        emoji: "💜",
        title: "Premium",
        description: "Twitch Premium subscriber"
      },
      turbo: {
        emoji: "⚡",
        title: "Turbo",
        description: "Twitch Turbo subscriber"
      },
      staff: {
        emoji: "🛡️",
        title: "Staff",
        description: "Twitch staff member"
      },
      admin: {
        emoji: "👨‍💼",
        title: "Admin",
        description: "Twitch administrator"
      },
      global_mod: {
        emoji: "🌐",
        title: "Global Moderator",
        description: "Global Twitch moderator"
      },
      founder: {
        emoji: "🏆",
        title: "Founder",
        description: "Channel founder"
      },
      artist: {
        emoji: "🎨",
        title: "Artist",
        description: "Verified artist"
      },
      partner: {
        emoji: "✅",
        title: "Partner",
        description: "Twitch partner"
      },
      verified: {
        emoji: "✔️",
        title: "Verified",
        description: "Verified account"
      },
      bits: {
        emoji: "💰",
        title: "Bits",
        description: "Bits leader"
      },
      "bits-leader": {
        emoji: "🥇",
        title: "Bits Leader",
        description: "Top bits contributor"
      },
      "sub-gifter": {
        emoji: "🎁",
        title: "Sub Gifter",
        description: "Gifted subscriptions"
      },
      "moments": {
        emoji: "📸",
        title: "Moments",
        description: "Featured in moments"
      },
      "clip-champ": {
        emoji: "🏅",
        title: "Clip Champion",
        description: "Top clip creator"
      }
    };

    const badge = badgeMap[setID];
    if (badge) {
      return badge;
    }
    
    // Default subscriber tiers
    if (setID === 'subscriber') {
      const months = parseInt(version) || 0;
      let emoji = "⭐";
      if (months >= 24) emoji = "⭐⭐⭐";
      else if (months >= 12) emoji = "⭐⭐";
      
      return {
        emoji,
        title: "Subscriber",
        description: `Subscriber for ${months} months`
      };
    }
    
    return {
      emoji: "🏷️",
      title: setID,
      description: "Custom badge"
    };
  };

  // Fetch BTTV emotes
  const fetchBttvEmotes = useCallback(async (channelName: string, roomId?: string) => {
    try {
      // Always fetch global emotes with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), UI_CONSTANTS.EMOTE_FETCH_TIMEOUT);
      let globalRes: Response;
      try {
        globalRes = await fetch(
          "https://api.betterttv.net/3/cached/emotes/global",
          { signal: controller.signal }
        );
      } finally {
        clearTimeout(timeoutId);
      }
      
      if (!globalRes.ok) {
        throw new Error(`BTTV global API returned ${globalRes.status}`);
      }
      
      const globalEmotes = await globalRes.json();
      
      if (!Array.isArray(globalEmotes)) {
        throw new Error("BTTV global API returned invalid data format");
      }

      const allBttvEmotes: { [key: string]: Emote } = {};
      
      // Add global emotes
      globalEmotes.forEach((emote: any) => {
        allBttvEmotes[emote.code] = {
          id: emote.id,
          name: emote.code,
          urls: {
            "1": `https://cdn.betterttv.net/emote/${emote.id}/1x`,
            "2": `https://cdn.betterttv.net/emote/${emote.id}/2x`,
            "4": `https://cdn.betterttv.net/emote/${emote.id}/3x`,
          }
        };
      });

      // Try to fetch channel-specific emotes if we have the room ID
      if (roomId) {
        try {
          const channelRes = await fetch(`https://api.betterttv.net/3/cached/users/twitch/${roomId}`);
          if (channelRes.ok) {
            const channelData = await channelRes.json();
            [...(channelData.channelEmotes || []), ...(channelData.sharedEmotes || [])].forEach((emote: any) => {
              allBttvEmotes[emote.code] = {
                id: emote.id,
                name: emote.code,
                urls: {
                  "1": `https://cdn.betterttv.net/emote/${emote.id}/1x`,
                  "2": `https://cdn.betterttv.net/emote/${emote.id}/2x`,
                  "4": `https://cdn.betterttv.net/emote/${emote.id}/3x`,
                }
              };
            });
          }
        } catch (e) {
          // No BTTV channel emotes found
        }
      }
      
      setBttvEmotes(allBttvEmotes);
    } catch (e) {
      // Failed to fetch BTTV emotes
      setBttvEmotes({});
    }
  }, []);

  // Fetch FFZ emotes with fixed CDN URLs
  const fetchFfzEmotes = useCallback(async (channelName: string) => {
    try {
      // Always fetch global emotes with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), UI_CONSTANTS.EMOTE_FETCH_TIMEOUT);
      let globalRes: Response;
      try {
        globalRes = await fetch(
          "https://api.frankerfacez.com/v1/set/global",
          { signal: controller.signal }
        );
      } finally {
        clearTimeout(timeoutId);
      }
      
      if (!globalRes.ok) {
        throw new Error(`FFZ global API returned ${globalRes.status}`);
      }
      
      const globalData = await globalRes.json();
      
      if (!globalData.sets) {
        throw new Error("FFZ global API returned invalid data format");
      }

      const allFfzEmotes: { [key: string]: Emote } = {};
      
      // Add global emotes with fixed CDN URLs
      Object.values(globalData.sets || {}).forEach((set: any) => {
        Object.values(set.emoticons || {}).forEach((emote: any) => {
          allFfzEmotes[emote.name] = {
            id: emote.id.toString(),
            name: emote.name,
            urls: {
              "1": `https://cdn.frankerfacez.com/emoticon/${emote.id}/1`,
              "2": `https://cdn.frankerfacez.com/emoticon/${emote.id}/2`,
              "4": `https://cdn.frankerfacez.com/emoticon/${emote.id}/4`,
            }
          };
        });
      });

      // Try to fetch channel-specific emotes
      try {
        const channelRes = await fetch(`https://api.frankerfacez.com/v1/room/${channelName}`);
        if (channelRes.ok) {
          const channelData = await channelRes.json();
          if (channelData?.sets) {
            Object.values(channelData.sets).forEach((set: any) => {
              Object.values(set.emoticons || {}).forEach((emote: any) => {
                allFfzEmotes[emote.name] = {
                  id: emote.id.toString(),
                  name: emote.name,
                  urls: {
                    "1": `https://cdn.frankerfacez.com/emoticon/${emote.id}/1`,
                    "2": `https://cdn.frankerfacez.com/emoticon/${emote.id}/2`,
                    "4": `https://cdn.frankerfacez.com/emoticon/${emote.id}/4`,
                  }
                };
              });
            });
          }
        }
      } catch (e) {
        // FFZ channel emotes request failed
      }
      
      setFfzEmotes(allFfzEmotes);
    } catch (e) {
      // Failed to fetch FFZ emotes
      setFfzEmotes({});
    }
  }, []);

  // Fetch 7TV emotes
  const fetchSeventvEmotes = useCallback(async (channelName: string, roomId?: string) => {
    try {
      // Always fetch global emotes with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), UI_CONSTANTS.EMOTE_FETCH_TIMEOUT);
      let globalRes: Response;
      try {
        globalRes = await fetch(
          "https://7tv.io/v3/emote-sets/global",
          { signal: controller.signal }
        );
      } finally {
        clearTimeout(timeoutId);
      }
      
      if (!globalRes.ok) {
        throw new Error(`7TV global API returned ${globalRes.status}`);
      }
      
      const globalData = await globalRes.json();
      
      if (!globalData.emotes) {
        throw new Error("7TV global API returned invalid data format");
      }

      const allSeventvEmotes: { [key: string]: Emote } = {};
      
      // Add global emotes
      globalData.emotes.forEach((emote: any) => {
        allSeventvEmotes[emote.name] = {
          id: emote.id,
          name: emote.name,
          urls: {
            "1": `https://cdn.7tv.app/emote/${emote.id}/1x.webp`,
            "2": `https://cdn.7tv.app/emote/${emote.id}/2x.webp`,
            "4": `https://cdn.7tv.app/emote/${emote.id}/3x.webp`,
          }
        };
      });

      // Try to fetch channel-specific emotes if we have the room ID
      if (roomId) {
        try {
          const channelRes = await fetch(`https://7tv.io/v3/users/twitch/${roomId}`);
          if (channelRes.ok) {
            const channelData = await channelRes.json();
            if (channelData?.emote_set?.emotes) {
              channelData.emote_set.emotes.forEach((emote: any) => {
                allSeventvEmotes[emote.name] = {
                  id: emote.id,
                  name: emote.name,
                  urls: {
                    "1": `https://cdn.7tv.app/emote/${emote.id}/1x.webp`,
                    "2": `https://cdn.7tv.app/emote/${emote.id}/2x.webp`,
                    "4": `https://cdn.7tv.app/emote/${emote.id}/3x.webp`,
                  }
                };
              });
            }
          }
        } catch (e) {
          // No 7TV channel emotes found
        }
      }
      
      setSeventvEmotes(allSeventvEmotes);
    } catch (e) {
      // Failed to fetch 7TV emotes
      setSeventvEmotes({});
    }
  }, []);

  // Get channel ID and load emotes (only in enhanced mode)
  useEffect(() => {
    if (playerMode !== "enhanced") {
      return;
    }

    let isMounted = true;
    const abortController = new AbortController();

    const fetchChannelData = async () => {
      try {
        const timeoutId = setTimeout(() => abortController.abort(), 8000);
        let res: Response;
        try {
          res = await fetch(
            `/api/channel/${channel}`,
            { signal: abortController.signal }
          );
        } finally {
          clearTimeout(timeoutId);
        }

        if (!isMounted) return;

        if (res.ok) {
          const data = await res.json();
          const userId = data.user?.id;
          if (isMounted) {
            setChannelId(userId || "");
            setIsLive(data.liveStream !== null);
          }

          // Load emotes based on user preferences
          const emotePromises = [];
          if (bttvEnabled) emotePromises.push(fetchBttvEmotes(channel, userId));
          if (ffzEnabled) emotePromises.push(fetchFfzEmotes(channel));
          if (seventvEnabled) emotePromises.push(fetchSeventvEmotes(channel, userId));

          await Promise.all(emotePromises);
        } else {
          // Channel API returned error status
          throw new Error(`Channel API returned ${res.status}`);
        }
      } catch (e) {
        if (!isMounted) return;
        // Failed to fetch channel data
        setIsLive(false);
        // Fallback: load global emotes based on user preferences
        const fallbackEmotePromises = [];
        if (bttvEnabled) fallbackEmotePromises.push(fetchBttvEmotes(channel));
        if (ffzEnabled) fallbackEmotePromises.push(fetchFfzEmotes(channel));
        if (seventvEnabled) fallbackEmotePromises.push(fetchSeventvEmotes(channel));

        await Promise.all(fallbackEmotePromises);
      }
    };

    fetchChannelData();

    return () => {
      isMounted = false;
      abortController.abort();
    };
  }, [channel, fetchBttvEmotes, fetchFfzEmotes, fetchSeventvEmotes, playerMode, bttvEnabled, ffzEnabled, seventvEnabled]);

  useEffect(() => {
    if (!credentialsLoaded) {
      return;
    }

    // Clean up any existing client first
    if (clientRef.current) {
      disconnectChatClient(clientRef.current);
      clientRef.current = null;
    }
    
    const client = connectChat({
      channel,
      username,
      oauth,
      // Stored token was rejected: swap in a fresh one, or fall back to
      // read-only chat instead of failing to connect at all.
      onAuthFailure: () => {
        if (clientRef.current !== client) return;
        if (oauth) rejectedTokensRef.current.add(oauth);
        // The stored token is usually just an old one: ask the server for the
        // current token before giving up on sending.
        void (async () => {
          let fresh: string | null = null;
          try {
            const res = await fetch('/api/auth/chat-token', { credentials: 'include' });
            if (res.ok) fresh = (await res.json()).oauth ?? null;
          } catch {
            // Offline or server error: treated like having no token.
          }
          if (clientRef.current !== client) return;
          // Storing it notifies the listener above, which reconnects.
          writeStoredValue(
            STORAGE_KEYS.TWITCH_OAUTH,
            fresh && !rejectedTokensRef.current.has(fresh) ? fresh : null,
          );
        })();
      },
    });
    clientRef.current = client;
    
    client.on("message", (_: string, tags: any, msg: string, self: boolean) => {
      if (self) return;
      
      const badges: Badge[] = [];
      if (tags.badges) {
        Object.entries(tags.badges).forEach(([setID, version]: [string, any]) => {
          const { emoji, title, description } = getBadgeInfo(setID, version.toString());
          badges.push({
            setID,
            version: version.toString(),
            emoji,
            title
          });
        });
      }

      // Check for reply
      let replyTo = undefined;
      if (tags["reply-parent-msg-id"]) {
        replyTo = {
          id: tags["reply-parent-msg-id"],
          user: tags["reply-parent-user-login"] || "",
          displayName: tags["reply-parent-display-name"] || "",
          message: tags["reply-parent-msg-body"] || ""
        };
      }

      // Check if message mentions the current user
      const isMention = Boolean(username && msg.toLowerCase().includes(`@${username.toLowerCase()}`));

      const messageId = tags.id || `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${tags.username || 'anon'}`;
      
      setMessages((prevMessages) => {
        // Check if this message already exists to prevent duplicates
        const existingMessage = prevMessages.find(m => m.id === messageId);
        if (existingMessage) {
          // Only log occasionally to avoid spam
          return prevMessages;
        }
        
        return [
          ...prevMessages.slice(-99),
          {
            id: messageId,
            user: tags.username || "",
            displayName: tags["display-name"] || tags.username || "",
            text: msg,
            color: tags.color,
            badges,
            emotes: tags.emotes || {},
            timestamp: new Date(),
            replyTo,
            isMention
          },
        ];
      });
    });

    return () => {
      disconnectChatClient(client);
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    };
  }, [channel, username, oauth, credentialsLoaded]);

  // Auto-scroll to bottom. Marks the scroll as programmatic so the pause
  // detector ignores the resulting scroll event (fixes Firefox race condition).
  const scrollToBottom = useCallback(() => {
    if (!listRef.current || scrollPausedRef.current) {
      scrollPendingRef.current = false;
      return;
    }

    const el = listRef.current;

    requestAnimationFrame(() => {
      if (!scrollPausedRef.current && el) {
        // Record the target position + advance sequence BEFORE assigning
        // scrollTop so the scroll event handler sees it immediately (Firefox
        // fires it synchronously).
        const target = el.scrollHeight - el.clientHeight;
        programmaticScrollTargetRef.current = target;
        programmaticScrollSeqRef.current += 1;
        el.scrollTop = el.scrollHeight;
      }
      scrollPendingRef.current = false;
    });
  }, []);

  // Auto scroll to bottom when new messages arrive (only if not paused)
  useEffect(() => {
    if (scrollPausedRef.current) return;

    // Only schedule a new scroll if one isn't already pending
    // This prevents canceling pending scrolls during rapid message influx
    if (!scrollPendingRef.current) {
      scrollPendingRef.current = true;
      scrollToBottom();
    }
  }, [messages.length, scrollToBottom]);

  // Enhanced scroll detection with better accuracy during rapid messages
  const isNearBottom = useCallback((element: HTMLElement): boolean => {
    const { scrollTop, scrollHeight, clientHeight } = element;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    // More generous tolerance for rapid message influx
    return distanceFromBottom < 50;
  }, []);

  // Handle scroll detection for pausing auto-scroll
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;

    lastObservedScrollTopRef.current = el.scrollTop;

    let scrollTimeout: NodeJS.Timeout;

    const SCROLL_EPSILON = 2;

    const matchesProgrammaticTarget = () => {
      const target = programmaticScrollTargetRef.current;
      if (target == null) return false;
      return Math.abs(el.scrollTop - target) <= SCROLL_EPSILON;
    };

    const handleScroll = () => {
      // Only ignore the scroll event if the current position matches the
      // intended programmatic target. Any other scroll (including one that
      // arrives while a programmatic scroll is pending) is treated as a
      // real user scroll.
      if (matchesProgrammaticTarget()) {
        programmaticScrollTargetRef.current = null;
        lastObservedScrollTopRef.current = el.scrollTop;
        return;
      }

      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(() => {
        if (matchesProgrammaticTarget()) {
          programmaticScrollTargetRef.current = null;
          lastObservedScrollTopRef.current = el.scrollTop;
          return;
        }

        const nearBottom = isNearBottom(el);
        const previousScrollTop = lastObservedScrollTopRef.current;
        const currentScrollTop = el.scrollTop;
        const scrolledUp = currentScrollTop < previousScrollTop - SCROLL_EPSILON;
        lastObservedScrollTopRef.current = currentScrollTop;

        if (nearBottom && scrollPausedRef.current) {
          scrollPausedRef.current = false;
          setScrollPaused(false);
        } else if (!nearBottom && !scrollPausedRef.current && scrolledUp) {
          scrollPausedRef.current = true;
          setScrollPaused(true);
        }
      }, 50);
    };

    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', handleScroll);
      clearTimeout(scrollTimeout);
    };
  }, [isNearBottom]);

  // Handle keyboard events for down arrow to unpause
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' && scrollPausedRef.current) {
        scrollPausedRef.current = false;
        setScrollPaused(false);
        // Immediately scroll to bottom
        scrollToBottom();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [scrollPaused, scrollToBottom]);

  // Keep pinned to bottom when content resizes (e.g., images/emotes load) - only if not paused
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;

    const contentEl = (container.firstElementChild as HTMLElement) || container;

    const ensureBottom = () => {
      if (scrollPausedRef.current) return;
      scrollToBottom();
    };

    const ro = new ResizeObserver(ensureBottom);

    try {
      ro.observe(contentEl);
    } catch {}

    return () => {
      ro.disconnect();
    };
  }, [scrollToBottom]);

  // Removed scroll functions since we always auto-scroll

  // Parse message with emotes
  const parseMessage = useCallback((message: Msg) => {
    // SECURITY: Sanitize message text to prevent XSS
    let text = sanitizeContent(message.text);
    
    // Handle Twitch emotes first
    const twitchEmoteRanges: Array<{ start: number; end: number; id: string }> = [];
    Object.entries(message.emotes).forEach(([emoteId, ranges]) => {
      ranges.forEach((range: string) => {
        const [start, end] = range.split('-').map(Number);
        twitchEmoteRanges.push({ start, end, id: emoteId });
      });
    });
    
    // Sort by start position (reverse to replace from end to start)  
    twitchEmoteRanges.sort((a, b) => b.start - a.start);
    
    // Replace Twitch emotes with placeholders
    twitchEmoteRanges.forEach(({ start, end, id }) => {
      const emoteName = text.substring(start, end + 1);
      const before = text.substring(0, start);
      const after = text.substring(end + 1);
      text = before + ` __TWITCH_${id}__ ` + after;
    });

    // Split by spaces but preserve the structure
    const words = text.split(' ');
    const parts: Array<{ type: 'text' | 'emote'; content: string; emoteUrl?: string }> = [];
    
    words.forEach((word, index) => {
      if (word.trim() === '') {
        // Skip empty strings but preserve single spaces
        if (index < words.length - 1) {
          parts.push({ type: 'text', content: ' ' });
        }
        return;
      }

      if (word.startsWith('__TWITCH_') && word.endsWith('__')) {
        const emoteId = word.match(/__TWITCH_(\d+)__/)?.[1];
        if (emoteId) {
          // Try the modern format first, with fallback
          const emoteUrl = `https://static-cdn.jtvnw.net/emoticons/v2/${emoteId}/default/dark/1.0`;
          parts.push({
            type: 'emote',
            content: word.replace(/__TWITCH_\d+__/, `twitch_emote_${emoteId}`),
            emoteUrl
          });
        }
      } else if (bttvEnabled && bttvEmotes[word]) {
        const emoteUrl = bttvEmotes[word].urls["1"];
        // SECURITY: Validate emote URL before using
        if (isValidEmoteUrl(emoteUrl)) {
          parts.push({
            type: 'emote',
            content: sanitizeContent(word),
            emoteUrl
          });
        } else {
          parts.push({
            type: 'text',
            content: sanitizeContent(word)
          });
        }
        // Reduced logging for emotes
      } else if (ffzEnabled && ffzEmotes[word]) {
        const emoteUrl = ffzEmotes[word].urls["1"];
        // SECURITY: Validate emote URL before using
        if (isValidEmoteUrl(emoteUrl)) {
          parts.push({
            type: 'emote',
            content: sanitizeContent(word),
            emoteUrl
          });
        } else {
          parts.push({
            type: 'text',
            content: sanitizeContent(word)
          });
        }
      } else if (seventvEnabled && seventvEmotes[word]) {
        const emoteUrl = seventvEmotes[word].urls["1"];
        // SECURITY: Validate emote URL before using
        if (isValidEmoteUrl(emoteUrl)) {
          parts.push({
            type: 'emote',
            content: sanitizeContent(word),
            emoteUrl
          });
        } else {
          parts.push({
            type: 'text',
            content: sanitizeContent(word)
          });
        }
      } else {
        parts.push({
          type: 'text',
          content: sanitizeContent(word)
        });
      }
      
      // Add space after each word except the last
      if (index < words.length - 1) {
        parts.push({ type: 'text', content: ' ' });
      }
    });

    return parts;
  }, [bttvEmotes, ffzEmotes, seventvEmotes, bttvEnabled, ffzEnabled, seventvEnabled]);

  const handleReply = (message: Msg) => {
    if (!canSend) return;
    setReplyingTo(message);
    setInput(`@${message.displayName} `);
  };

  const cancelReply = () => {
    setReplyingTo(null);
    setInput("");
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientRef.current || !input.trim()) return;
    
    let messageToSend = input.trim();
    if (replyingTo) {
      messageToSend = `@${replyingTo.displayName} ${messageToSend}`;
    }
    
    void Promise.resolve(clientRef.current.say(channel, messageToSend)).catch((error: unknown) => {
      console.warn('[TwitchChat] Message not sent:', error instanceof Error ? error.message : String(error));
    });
    setInput("");
    setReplyingTo(null);
  };

  return (
    <div className="flex h-full flex-col bg-surface overflow-hidden rounded-xl">
      {/* Header */}
      <div className="bg-surface border-b border-white/10 p-3 rounded-t-xl">
        <div className="flex items-center gap-2">
          <div className={`h-2 w-2 rounded-full ${isLive === true ? 'bg-red-500 animate-pulse' : isLive === false ? 'bg-gray-500' : 'bg-gray-500 animate-pulse'}`}></div>
          <span className="text-sm font-bold text-white tracking-wide">live chat</span>
        </div>
      </div>

      {/* Messages */}
      <div 
        ref={listRef} 
        className="flex-1 overflow-y-auto overflow-x-hidden hide-scrollbar"
      >
        <div className="p-1 space-y-0">
          {messages.map((m, msgIndex) => {
            const messageParts = parseMessage(m);
            
            // Check if this message is from same user as previous (for grouping)
            const prevMsg = messages[msgIndex - 1];
            const sameUser = prevMsg && prevMsg.user === m.user && 
              (m.timestamp.getTime() - prevMsg.timestamp.getTime()) < 60000; // Within 1 minute
            
            return (
              <div 
                key={m.id} 
                className={`group relative px-3 py-1 transition-all duration-150 hover:bg-white/5 ${
                  m.isMention ? 'bg-purple-500/20 border-l-2 border-purple-400' : ''
                } flex items-start gap-2`}
              >
                <div className="flex-1 min-w-0">
                  {/* Reply indicator */}
                  {m.replyTo && (
                    <div className="mb-1 flex items-center gap-1.5 text-xs bg-white/5 rounded-lg px-2 py-1 border-l-2 border-text-muted">
                      <svg className="h-3 w-3 text-text-muted" fill="currentColor" viewBox="0 0 20 20">
                        <path fillRule="evenodd" d="M7.707 3.293a1 1 0 010 1.414L5.414 7H11a7 7 0 017 7v2a1 1 0 11-2 0v-2a5 5 0 00-5-5H5.414l2.293 2.293a1 1 0 11-1.414 1.414L2.586 8l3.707-3.707a1 1 0 011.414 0z" clipRule="evenodd" />
                      </svg>
                      <span className="text-text-muted">replying to</span>
                      <span className="font-semibold text-white">
                        {sanitizeContent(m.replyTo.displayName)}
                      </span>
                      <span className="truncate max-w-32 text-text-muted italic">
                        &quot;{m.replyTo.message.length > 25 ? `${sanitizeContent(m.replyTo.message.substring(0, 25))}...` : sanitizeContent(m.replyTo.message)}&quot;
                      </span>
                    </div>
                  )}

                  {/* Username line (only show if not same user or has reply) */}
                  {(!sameUser || m.replyTo) && (
                    <div className="text-sm">
                      <span className="inline-flex items-center gap-1.5 flex-wrap">
                        {/* Badges */}
                        {showBadges && m.badges.map((badge, idx) => {
                          const { emoji, title, description } = getBadgeInfo(badge.setID, badge.version);
                          return (
                            <Tooltip key={`${m.id}-badge-${badge.setID}-${badge.version}-${idx}`} content={`${title}: ${description}`} delay={200}>
                              <span className="text-xs leading-none cursor-default">
                                {emoji}
                              </span>
                            </Tooltip>
                          );
                        })}

                        {/* Username */}
                        <span 
                          className="font-bold cursor-pointer hover:underline transition-all duration-150" 
                          style={{ color: enhanceUserColor(m.color) }}
                          onClick={() => handleReply(m)}
                          title="Click to reply"
                        >
                          {sanitizeContent(m.displayName)}:
                        </span>
                      </span>
                      
                      {/* Message text on same line */}
                      <span className="leading-relaxed text-text break-words ml-1">
                        {messageParts.map((part, idx) => {
                          const partKey = `${m.id}-part-${idx}-${part.content.slice(0, 10)}`;
                          if (part.type === 'emote' && part.emoteUrl) {
                            return (
                              <Tooltip key={partKey} content={part.content}>
                                <img
                                  src={part.emoteUrl}
                                  alt={part.content}
                                  className="inline-block h-6 w-6 align-middle mx-0.5 cursor-help"
                                  onError={(e) => {
                                    (e.target as HTMLImageElement).style.display = 'none';
                                  }}
                                />
                              </Tooltip>
                            );
                          } else {
                            // Handle mentions highlighting
                            if (part.content.startsWith('@')) {
                              return (
                                <span key={partKey} className="text-purple-300 font-semibold bg-purple-900/30 px-1 rounded-md">
                                  {part.content}
                                </span>
                              );
                            }
                            return <span key={partKey}>{part.content}</span>;
                          }
                        })}
                      </span>
                    </div>
                  )}

                  {/* For grouped messages (same user), show message without username */}
                  {sameUser && !m.replyTo && (
                    <div className="leading-relaxed text-text break-words text-sm ml-6">
                      {messageParts.map((part, idx) => {
                        const partKey = `${m.id}-grouped-part-${idx}-${part.content.slice(0, 10)}`;
                        if (part.type === 'emote' && part.emoteUrl) {
                          return (
                            <Tooltip key={partKey} content={part.content}>
                              <img
                                src={part.emoteUrl}
                                alt={part.content}
                                className="inline-block h-6 w-6 align-middle mx-0.5 cursor-help"
                                onError={(e) => {
                                  (e.target as HTMLImageElement).style.display = 'none';
                                }}
                              />
                            </Tooltip>
                          );
                        } else {
                          // Handle mentions highlighting
                          if (part.content.startsWith('@')) {
                            return (
                              <span key={partKey} className="text-purple-300 font-semibold bg-purple-900/30 px-1 rounded-md">
                                {part.content}
                              </span>
                            );
                          }
                          return <span key={partKey}>{part.content}</span>;
                        }
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Input section */}
      <div className="border-t border-white/10 bg-surface rounded-b-xl">
        {/* Reply indicator */}
        {replyingTo && (
          <div className="flex items-center justify-between bg-white/5 p-3 text-xs">
            <div className="flex items-center gap-2 text-text-muted">
              <svg className="h-3 w-3" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M7.707 3.293a1 1 0 010 1.414L5.414 7H11a7 7 0 017 7v2a1 1 0 11-2 0v-2a5 5 0 00-5-5H5.414l2.293 2.293a1 1 0 11-1.414 1.414L2.586 8l3.707-3.707a1 1 0 011.414 0z" clipRule="evenodd" />
              </svg>
              <span>Replying to</span>
              <span className="font-bold text-white">
                {sanitizeContent(replyingTo.displayName)}
              </span>
            </div>
            <button
              onClick={cancelReply}
              className="rounded-xl hover:bg-white/10 p-1.5 text-text-muted hover:text-white transition-colors"
              title="Cancel reply"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}

        {/* Resume auto-scroll button - shows when scrolled up */}
        {scrollPaused && (
          <div className="absolute bottom-20 right-4 z-10">
            <button
              onClick={() => {
                scrollPausedRef.current = false;
                setScrollPaused(false);
                scrollToBottom();
              }}
              className="w-10 h-10 bg-purple-600 hover:bg-purple-700 text-white rounded-full shadow-lg hover:shadow-xl transition-all duration-200 flex items-center justify-center"
              title="Resume auto-scroll"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
              </svg>
            </button>
          </div>
        )}

        {/* Input form */}
        <form className="p-3" onSubmit={onSubmit}>
          <input
            data-chat-input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.currentTarget.blur();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                onSubmit(e);
              }
            }}
            disabled={!canSend}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="w-full rounded-xl bg-bg border border-white/20 px-4 py-2.5 text-sm text-white outline-none ring-purple-500/50 focus:ring-2 focus:border-purple-500/50 placeholder:text-text-muted transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
            placeholder={canSend ? "type here…" : "sign in to chat"}
            maxLength={500}
          />
        </form>
      </div>
    </div>
  );
}
