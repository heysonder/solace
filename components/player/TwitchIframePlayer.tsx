"use client";

import { useEffect, useState } from 'react';

interface TwitchIframePlayerProps {
  channel: string;
  parent: string;
}

export default function TwitchIframePlayer({ channel, parent }: TwitchIframePlayerProps) {
  // Twitch only embeds when `parent` is the host the page is actually served
  // from, which a build-time setting cannot know for every deployment.
  const [parentDomain, setParentDomain] = useState('');

  useEffect(() => {
    setParentDomain(window.location.hostname || parent.split(',')[0] || 'localhost');
  }, [parent]);

  if (!parentDomain) {
    return <div className="w-full h-full bg-black" />;
  }

  const iframeSrc = `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=${encodeURIComponent(parentDomain)}&muted=false&autoplay=true&theme=dark&controls=true&quality=1080p60`;

  return (
    <iframe
      src={iframeSrc}
      className="w-full h-full"
      allow="autoplay; fullscreen; picture-in-picture; encrypted-media; storage-access"
      style={{ visibility: 'visible' }}
      referrerPolicy="no-referrer-when-downgrade"
      scrolling="no"
      frameBorder="0"
    />
  );
}
