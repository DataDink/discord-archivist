// Panel <-> background worker, and panel <-> the Discord page that hosts it.

/** Ask the background worker to do something. Rejects with a readable message. */
export async function rpc(name, args) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ da: name, args: args || {} });
  } catch (error) {
    throw new Error('The Archivist was updated or reloaded. Reload this Discord tab to reconnect.');
  }
  if (!response) throw new Error('No answer from the Archivist background worker. Reload this Discord tab.');
  if (!response.ok) throw new Error(response.error || 'Something went wrong.');
  return response.result;
}

const DISCORD_ORIGIN = 'https://discord.com';

/** Send a message to the content script in the hosting Discord page. */
export function tellHost(message) {
  if (window.parent === window) return;
  window.parent.postMessage({ source: 'discord-archivist-panel', ...message }, DISCORD_ORIGIN);
}

/** Receive messages from the content script. */
export function onHostMessage(handler) {
  window.addEventListener('message', (event) => {
    if (event.origin !== DISCORD_ORIGIN || event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.source !== 'discord-archivist-host') return;
    handler(data);
  });
}
