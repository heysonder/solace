import tmi from "tmi.js";

interface TmiOptions {
  connection?: { secure?: boolean; reconnect?: boolean };
  channels: string[];
  identity?: { username: string; password: string };
}

export function connectChat({ channel, username, oauth, onAuthFailure }: {
  channel: string;
  username?: string;
  oauth?: string;
  /** Twitch rejected the stored login (expired or revoked token). */
  onAuthFailure?: () => void;
}) {
  console.log('Chat connection attempt:', { channel, username, hasOauth: !!oauth });
  
  const opts: TmiOptions = {
    connection: { secure: true, reconnect: true },
    channels: [channel],
  };
  const hasIdentity = Boolean(username && oauth);
  if (username && oauth) {
    opts.identity = { username, password: oauth };
    console.log('Chat connecting with identity:', username);
  } else {
    console.log('Chat connecting anonymously - no credentials');
  }
  const client = new tmi.Client(opts);

  const handleConnectionError = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[TwitchChat] Unable to connect:', message);
    // A rejected token never recovers by retrying, and leaves the chat blank.
    // Let the caller drop it and reconnect read-only.
    if (hasIdentity && /authentication failed|improperly formatted auth/i.test(message)) {
      onAuthFailure?.();
    }
  };

  try {
    void Promise.resolve(client.connect()).catch(handleConnectionError);
  } catch (error) {
    handleConnectionError(error);
  }

  return client;
}
