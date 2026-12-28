// IndexedDB storage for the archive. Everything stays on this computer.
//
// Stores:
//   channels   { id, ... }                         one row per archived channel
//   messages   { channelId, key, ... }             key = zero-padded message id
//   campaigns  { id, name, notes, createdAt }
//   chats      { campaignId, turns, updatedAt }    the saved conversation per campaign
//   catalogs   { campaignId, entities, through }   the catalog of people, places and things per campaign
//   notes      { campaignId, notes, updatedAt }    what the Archivist has noted for itself per campaign
//
// The notes have a store of their own on purpose: nothing that rescans a
// channel or rebuilds a catalog goes near it.

const DB_NAME = 'discord-archivist';
const DB_VERSION = 3; // 2 added "catalogs", 3 added "notes"; existing data is kept

let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('channels')) db.createObjectStore('channels', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: ['channelId', 'key'] });
        if (!db.objectStoreNames.contains('campaigns')) db.createObjectStore('campaigns', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('chats')) db.createObjectStore('chats', { keyPath: 'campaignId' });
        if (!db.objectStoreNames.contains('catalogs')) db.createObjectStore('catalogs', { keyPath: 'campaignId' });
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'campaignId' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        reject(request.error);
      };
    });
  }
  return dbPromise;
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function channelRange(channelId) {
  return IDBKeyRange.bound([channelId, ''], [channelId, '￿']);
}

export async function getAll(store) {
  const db = await open();
  return wrap(db.transaction(store).objectStore(store).getAll());
}

export async function get(store, key) {
  const db = await open();
  return wrap(db.transaction(store).objectStore(store).get(key));
}

export async function put(store, value) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await done(tx);
  return value;
}

export async function remove(store, key) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  await done(tx);
}

/**
 * Read-modify-write one row of any store inside a single transaction. `mutate`
 * gets the current row (undefined if there is none) and returns the row to
 * store, or null to leave things as they are. Returns what `mutate` returned.
 */
export async function update(store, key, mutate) {
  const db = await open();
  const tx = db.transaction(store, 'readwrite');
  const objectStore = tx.objectStore(store);
  const next = mutate(await wrap(objectStore.get(key)));
  if (next) objectStore.put(next);
  await done(tx);
  return next;
}

/**
 * Read-modify-write one channel row inside a single transaction, so concurrent
 * updates (the sync loop and a click in the panel) can't overwrite each other.
 * Returns the updated row, or null if the channel no longer exists.
 */
export async function updateChannel(id, mutate) {
  const db = await open();
  const tx = db.transaction('channels', 'readwrite');
  const store = tx.objectStore('channels');
  const row = await wrap(store.get(id));
  if (!row) {
    await done(tx);
    return null;
  }
  const next = mutate(row) || row;
  store.put(next);
  await done(tx);
  return next;
}

/**
 * Store a page of messages and update the channel row atomically.
 * `mutate` gets the current row and returns the updated row, or null to discard
 * the whole page (used when the channel was removed or reset mid-request).
 */
export async function putMessagesAndUpdateChannel(channelId, messages, mutate) {
  const db = await open();
  const tx = db.transaction(['messages', 'channels'], 'readwrite');
  const channelStore = tx.objectStore('channels');
  const row = await wrap(channelStore.get(channelId));
  const next = row ? mutate(row) : null;
  if (next) {
    const messageStore = tx.objectStore('messages');
    for (const m of messages) messageStore.put(m);
    channelStore.put(next);
  }
  await done(tx);
  return next;
}

export async function putMessages(messages) {
  const db = await open();
  const tx = db.transaction('messages', 'readwrite');
  const store = tx.objectStore('messages');
  for (const m of messages) store.put(m);
  await done(tx);
}

/** Messages of one channel in chronological order, `limit` at a time. */
export async function getMessages(channelId, afterKey, limit) {
  const db = await open();
  const range = afterKey
    ? IDBKeyRange.bound([channelId, afterKey], [channelId, '￿'], true, false)
    : channelRange(channelId);
  return wrap(db.transaction('messages').objectStore('messages').getAll(range, limit));
}

/** The oldest ('next') or newest ('prev') stored message of a channel, or null. */
export async function edgeMessage(channelId, direction) {
  const db = await open();
  const cursor = await wrap(db.transaction('messages').objectStore('messages').openCursor(channelRange(channelId), direction));
  return cursor ? cursor.value : null;
}

export async function countMessages(channelId) {
  const db = await open();
  return wrap(db.transaction('messages').objectStore('messages').count(channelRange(channelId)));
}

export async function deleteMessages(channelId) {
  const db = await open();
  const tx = db.transaction('messages', 'readwrite');
  tx.objectStore('messages').delete(channelRange(channelId));
  await done(tx);
}

export async function wipeAll() {
  const db = await open();
  const stores = ['channels', 'messages', 'campaigns', 'chats', 'catalogs', 'notes'];
  const tx = db.transaction(stores, 'readwrite');
  for (const s of stores) tx.objectStore(s).clear();
  await done(tx);
}
