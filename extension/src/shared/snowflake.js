// Discord IDs ("snowflakes") are 64-bit numbers sent as strings. The top bits
// encode the creation time, so sorting by ID is sorting by time.

export const DISCORD_EPOCH_MS = 1420070400000;

export function isSnowflake(value) {
  return typeof value === 'string' && /^\d{15,21}$/.test(value);
}

/** Creation time of a snowflake in Unix milliseconds, or null if it isn't one. */
export function snowflakeToMs(id) {
  if (!isSnowflake(String(id))) return null;
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

/**
 * Fixed-width form of an ID. Plain string comparison of padded IDs matches
 * numeric (and therefore chronological) order, which is what IndexedDB keys need.
 */
export function padId(id) {
  return String(id).padStart(20, '0');
}

export function compareIds(a, b) {
  const x = padId(a);
  const y = padId(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function maxId(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  return compareIds(a, b) >= 0 ? a : b;
}
