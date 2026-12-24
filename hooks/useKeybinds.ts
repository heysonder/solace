import { useEffect, useRef } from 'react';

export type KeybindMap = Record<string, (event: KeyboardEvent) => void>;

/** True when the keystroke belongs to something the user is typing into. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Page-level single-key shortcuts. Keys are matched case-insensitively against
 * `event.key` (use ' ' for space). Shortcuts never fire while typing in a
 * field or while a modifier is held, so browser and OS shortcuts keep working.
 */
export function useKeybinds(bindings: KeybindMap, enabled = true): void {
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  useEffect(() => {
    if (!enabled) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;

      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const handler = bindingsRef.current[key];
      if (!handler) return;

      // Space on a focused button or link should press that control instead.
      if (key === ' ' && event.target instanceof HTMLElement && event.target.closest('button, a, [role="button"]')) {
        return;
      }

      event.preventDefault();
      handler(event);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
