// Finds links to Discord messages and channels in text.
//
// "Copy Message Link" in Discord gives an address like
//   https://discord.com/channels/<server>/<channel>/<message>
// which is how people point at something said earlier. Claude can't open an
// address, so wherever archived text is shown to it these links are replaced
// by a description of what they point at (see linkPointer in transcript.js).

const ID = '\\d{15,21}';
// The server part is "@me" for direct messages. A thread opened beside its
// parent channel has the form /channels/<server>/<parent>/threads/<thread>.
// The test builds (ptb, canary) and the old discordapp.com name are accepted.
const ADDRESS = `https?:\\/\\/(?:(?:www|ptb|canary)\\.)?discord(?:app)?\\.com\\/channels\\/(?:@me|${ID})\\/${ID}(?:\\/threads\\/${ID})?(?:\\/${ID})?(?![\\w-])(?:[/?#][^\\s<>()\\[\\]]*)?`;
const PARTS = new RegExp(`\\/channels\\/(?:@me|${ID})\\/(${ID})(?:\\/threads\\/(${ID}))?(?:\\/(${ID}))?(?![\\w-])`);
// As written in a message: [some words](address), <address> (which stops
// Discord from showing a preview), or the bare address.
const WRITTEN = new RegExp(`\\[([^\\]\\n]+)\\]\\(<?(${ADDRESS})>?\\)|<(${ADDRESS})>|(${ADDRESS})`, 'g');

/**
 * @param {string} address
 * @returns {{ channelId: string, messageId: string|null }|null}
 */
export function parseDiscordLink(address) {
  const m = PARTS.exec(String(address || ''));
  if (!m) return null;
  // Inside a thread, the thread is the channel the message lives in.
  return { channelId: m[2] || m[1], messageId: m[3] || null };
}

/** Every Discord message or channel link in a text, in order. */
export function findDiscordLinks(text) {
  if (!text || !text.includes('/channels/')) return [];
  const found = [];
  for (const m of String(text).matchAll(WRITTEN)) {
    const target = parseDiscordLink(m[2] || m[3] || m[4]);
    if (target) found.push(target);
  }
  return found;
}

/**
 * Replace each Discord link in a text.
 * @param {string} text
 * @param {(target: { channelId: string, messageId: string|null }) => string} describe
 *        what to put in place of the address; words a link was attached to are kept in front of it
 */
export function replaceDiscordLinks(text, describe) {
  if (!text || !text.includes('/channels/')) return text || '';
  return text.replace(WRITTEN, (whole, words, masked, angled, bare) => {
    const target = parseDiscordLink(masked || angled || bare);
    if (!target) return whole;
    const pointer = describe(target);
    return words ? `${words} ${pointer}` : pointer;
  });
}
