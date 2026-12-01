/**
 * The one answer to "is this host on this machine?".
 *
 * Two callers ask it for the same reason — a local TTS server is one process
 * and must not be sent the whole prefetch queue at once — but their checks had
 * drifted: one knew `localhost` and `127.0.0.1`, the other `*.localhost` and
 * `[::1]`, so the same endpoint could be classified as local by the provider and
 * remote by the audio worker (or the other way round). One predicate, one set
 * of names.
 *
 * Covered:
 * - `localhost` and any `*.localhost` name. RFC 6761 reserves the whole
 *   `localhost.` name for loopback, and Docker/Chrome resolve names ending in
 *   `.localhost` to this machine as well.
 * - The whole `127.0.0.0/8` block, not just `127.0.0.1`: any of those addresses
 *   is this machine (Linux and macOS bind them all to `lo`).
 * - IPv6 loopback, `::1`, with or without the brackets a URL host carries.
 *
 * Not covered, deliberately: `0.0.0.0` (a bind address, not a destination) and
 * an IPv4-mapped IPv6 address such as `[::ffff:127.0.0.1]`. Both are unusual
 * enough that treating them as remote is the safe default.
 */

/** True when `hostname` names this machine. Case-insensitive. */
export function isLoopbackHost(hostname: string): boolean {
  // `URL.hostname` keeps the brackets around an IPv6 literal, while a caller
  // that already parsed the address has none.
  let host = hostname.trim().toLowerCase();
  // A single trailing dot spells the same fully qualified name.
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  if (host === '::1') return true;
  if (host === 'localhost') return true;
  // `.localhost` needs a label in front: the bare suffix is not a name.
  if (host.length > '.localhost'.length && host.endsWith('.localhost')) return true;

  const octets = host.split('.');
  if (octets.length !== 4 || octets[0] !== '127') return false;
  return octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

/** True when `url` parses and points at this machine. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    // An unparsable URL is not a local one; the provider reports the bad URL.
    return false;
  }
}
