/** Escapes RegExp metacharacters so user input is matched literally, never run as a pattern. */
export const escapeRegex = (s: string) =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
