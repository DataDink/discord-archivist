# Discord Archivist

A Chrome extension that archives the Discord channels you choose, slowly and locally, and adds an **Archivist** panel to Discord where you can ask Claude about your campaign: what happened, who said what, what's unresolved, what to run next.

Built for a tabletop group that logs sessions in Discord. It needs no Discord bot and no server, and it answers with your existing Claude subscription.

## Install

The shareable build is `dist/discord-archivist-v<version>.zip` (create it with `npm run zip`). It contains one folder with a `HOW TO INSTALL.txt` inside. In short:

1. Unzip somewhere permanent.
2. `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → pick the folder.
3. A welcome page opens with the remaining steps (open Discord, connect Claude, add a channel, ask).

To run straight from this repo, load the `extension/` folder the same way. The extension needs no build step.

## Connecting Claude

There are two ways to answer questions. The first is the default; switch any time in **Settings → Answer with**.

### Your Claude subscription, through Claude Code (default)

No API key and no Console organization. The panel talks to a small helper on your computer, which runs the Claude Code you already have installed and signed in.

You need Claude Code (installed, signed in with your Claude account) and Node.js. Then run the one-time setup:

```bash
node extension/bridge/install.mjs        # or double-click "Install on Mac.command" / "Install on Windows.bat" in that folder
```

The Archivist panel notices on its own and connects. To remove it: `node extension/bridge/install.mjs --uninstall`.

What the setup creates:

- `~/.discord-archivist/` with a launcher script and a small config (where `claude` and `node` are).
- One registration file in each installed Chromium-family browser's `NativeMessagingHosts` folder, naming this extension as the only one allowed to start the helper.

What happens on each question:

- Chrome starts `bridge/host.mjs`, which runs `claude -p` with **every built-in tool switched off** (no file, shell or web access), in an empty temporary folder, with session saving off and your personal Claude Code settings, hooks and instructions ignored.
- Small campaigns are handed over whole. For large ones, Claude Code is given just two lookup tools over the archive (`bridge/archive-mcp.mjs`, the same search code the panel uses).
- Either way it is also given the two tools for keeping the Archivist's own notes (see "What the Archivist remembers"). These four are the only tools it has.
- The answer streams back to the panel, the temporary folder is deleted, and the helper exits. The helper stores nothing itself: a note Claude saves is passed back to the panel, which keeps it with the rest of the extension's data.
- The helper never reads or handles your Claude sign-in; Claude Code uses its own login as it does in a terminal. Questions count toward your plan's usage limits like any other Claude Code use.

When Claude Code's sign-in expires, answers stop with a note saying so. Click **Sign in again**, on that note or in Settings:

- The helper starts Claude Code's own sign-in (`claude auth login`), and the Archivist opens the page it names in a new tab. Approve it there. Claude Code stores the new sign-in itself, and the panel notices.
- The only thing passed through the extension is the address of that page. The approval goes from the browser straight back to Claude Code on your computer, and only a page at Anthropic is ever opened.
- Cancelling, or closing the tab, leaves the old sign-in as it was. Signing in from a terminal (`claude`) works as before.
- On Windows the page opens in your default browser instead of a new Chrome tab. This path has not been tried on Windows.

A note on sharing: Anthropic's terms let you sign in to Claude Code with your own subscription and run it yourself, which is all this does. They do not let third-party products offer Claude.ai login or route requests through subscription credentials. This tool never touches credentials and each person runs their own Claude Code (the **Sign in again** button runs Claude Code's own sign-in command, and the sign-in goes to Claude Code, not to the extension), but whether a tool passed between friends counts as a "product" is not something the published terms settle. If anyone in the group is unsure, the API key option below is the unambiguous route.

### An Anthropic API key

Choose **Use an Anthropic API key instead** on the connect screen (or in Settings) and paste a key from platform.claude.com. Requests go straight from the browser to `api.anthropic.com` using the official Anthropic SDK (bundled in `extension/vendor/`). This is pay-as-you-go and billed separately from a Claude.ai subscription. The default model is Claude Opus 5.5; Sonnet 5.5, Haiku 5.5 and Fable 5.2 are selectable, and a refusal fallback is enabled on the models that support it.

### Either way

- **Small campaigns are read whole; large campaigns are searched.** "Automatic" switches at roughly 100k tokens; you can force either in Settings. If a whole-archive request is refused (too large for the model, or an API account's per-minute limit), the Archivist searches instead and says so.
- Each answer shows how it was produced (model, whole archive or number of lookups, tokens in and out).

## Using it

- **Open it**: a small book tab sits on the right edge of Discord (drag it up or down), or click the toolbar icon.
- **Add a channel**: go to the channel in Discord, open **Library**, click **Add to archive**, and pick or name a campaign. Threads and forum posts are added the same way (open the thread first). Threads found inside an archived channel are listed under it with an **Add** button.
- **Campaigns** group channels. The Archivist reads one campaign at a time; switch with the picker in the header. Each campaign has a **Notes** box for things the logs don't say (who plays whom, the setting).
- **Ask**: answers cite their sources as chips like `#session-logs 2024-03-12 19:42`; clicking one jumps Discord to that message.
- **Pointing at an earlier message**: there are two ways, and the Archivist follows both.
  - **A link**: when a message holds a link to another Discord message (right-click a message, **Copy Message Link**), the Archivist is shown where the link points: the channel, the date and time, who wrote the message and how it starts. It can then read that part of the logs. Links in the **Notes** box and in a question you type are treated the same way.
  - **A reply**: when a message is a reply to an older one, the Archivist is shown which message it answers: the time for one from earlier the same day, and the date, time and opening words for one from another day. A reply within a quarter of an hour only names who it answers, as before.

  So you can leave the Archivist a note in a channel, such as "Archivist: this is the background to the amulet", either as a reply to the message you mean or with a link to it. See "Known limits" for what is not followed.
- **Catalog**: the campaign's players, characters, NPCs, places, factions, items and open plot threads, with the names each goes by and how they connect. See below.
- **What the Archivist remembers**: it keeps short notes of its own from one conversation to the next. See below.
- **Back up / Restore** (Settings) moves an archive between people, so only one person in the group has to do the slow scan. A backup also holds each campaign's catalog, your **Notes** box and the Archivist's own notes, so look those over before passing one on. Saved chats are not included.
- **Export** (per campaign) writes one plain-text transcript. Links to other messages, and replies to older ones, appear in it the way the Archivist sees them: as the place they point to.

## The catalog

The Archivist answers better when it knows who is who. The **Catalog** tab builds that picture and keeps it current.

- **Building it**: click **Build the catalog**. Claude reads the campaign once, in portions of about 20k tokens, and lists what it finds. Each entry has a kind, the other names it goes by, a few **tags** (what it is, its role, the group or family it belongs to, where it is found, its standing with the party), a short description that opens with what the thing is, and connections to other entries, most importantly which player plays which character. The tab shows how much will be read before you start, and progress is saved after every portion, so stopping loses nothing.
- **Catching what was missed**: after reading, a local check looks for names that keep coming up in the logs but that no entry covers. It works on capitalisation alone and uses no Claude. Those names go to Claude with a few sample messages each, and it adds an entry, folds the name into an existing entry as an alias, or leaves it out. Entries without tags are tagged the same way. On an existing catalog, **Fill gaps** runs just this step, which costs far less than reading the logs again. Names Claude leaves out are remembered and not proposed again.
- **Keeping it current**: when new messages are archived the tab says how many the catalog hasn't read, and **Update** reads only those.
- **Browsing it**: entries stay grouped by kind (players, characters, NPCs and so on). Each group can be ordered by mentions, name, latest mention, first mention, connections to other entries, or date added, and the button beside the order reverses it; "latest mention, oldest first" is a quick way to find threads the party has dropped. Ordering by name ignores a leading "The". Click a group's header to fold it away. The header stays pinned at the top while you scroll through a long group. The order and the folded groups are remembered. Typing in the filter shows matches from every group, folded or not.
- **Correcting it**: edit, add or delete entries. Anything you edit is marked as checked by you and is not rewritten by later updates; they can only add new names, tags and connections to it. Of a description, the Archivist is given the first sentence only (see below), so say what the thing is there. For something it should know that the logs don't say, use the campaign's **Notes** box in the Library, or tell the Archivist to remember it.
- **What it does for answers**: with every question the Archivist is given an **index** of the catalog, not all of it. Each entry is one line: its name, the other names it goes by, what it is, and its connections. "What it is" is the first sentence of the description, cut at a word if it runs past about 100 characters. The connections are those to at most six other entries, the most-mentioned of them first. The rest of a description, the tags on each entry and the mention counts are not sent: for depth the Archivist reads the messages. After the entries comes an index of the tags several entries share ("vampire: Annie Drakulya, Helen, Drakulya line"). With that the Archivist can recognise someone from a loose description, look things up under every name an entry goes by, and see who is tied to what. It is told to treat the catalog as a guide and to cite the messages, not the catalog. The lines get about 18,000 characters between them. In a larger catalog the most-mentioned entries keep their line and the rest are listed by name and other names, grouped by kind. The Catalog tab says how big the index is at the moment. On one real catalog of about 600 entries, the index came to 42% of the fuller text that used to be sent (about 38,000 characters, down from 92,000). Each entry with a line shrank to under a third of what it was (about 180 characters, from about 590); the remainder is the list of names and the tag index, which were brief already.
- **Cost**: building reads the whole campaign once, so the reading costs about what one whole-archive question does, plus the entries Claude writes; updates and gap-filling are small. Catalog requests run with light thinking. On a small sample with Haiku 4.5 that cut the output from about 17,000 tokens to about 2,000 with an equally good catalog; it has not been measured on a full campaign.
- **Which to use on a thin catalog**: **Fill gaps** adds recurring figures quickly but describes them only from a few sample messages. **Rebuild** reads everything again and gives the fullest entries; anything you edited or added yourself is kept.

The people who post in the archived channels are listed as players automatically, without asking Claude.

## What the Archivist remembers

Each conversation with the Archivist starts fresh, and the catalog is rebuilt from the logs. So that something it has learned is not lost, the Archivist keeps notes of its own, one small list per campaign.

- **What goes in**: things worth knowing next time that the archive would not readily give back. For example something you tell it that the logs don't say ("Wren plays Pell"), what the group means by a nickname ("the incident"), where a hard-to-find fact is recorded, or a conclusion that took several lookups. Tell it "remember that…" and it saves a note; it also saves one on its own when it judges something worth keeping, and says so in its answer. The line under an answer shows "updated 1 note" when it did.
- **How**: Claude has two tools for this and no others of the kind. `write_note` takes a key, the text and a source, and saves the note under that key or replaces the one already there, stamped with the day's date. `delete_note` takes a key and removes the note. Keys that differ only in capitals or spacing are the same key.
- **What Claude sees**: every note, at the end of the prompt of every question about that campaign, under "Archivist Notes", one per line as `key [as-of YYYY-MM-DD, source]: text`. The source is "the user" for something you said, or the citation of the message it rests on. The Archivist is told to treat a note as its own shorthand: check it against the messages when an answer rests on it, cite the messages and not the note, and go by the archive when the two disagree (unless the note records something you told it).
- **Where they live**: on this computer, in a store of their own inside the extension's data, apart from the archived messages and the catalog. **Rescan**, building or rebuilding the catalog, **New chat**, restarting the browser and updating the extension all leave them as they are. They go only when you delete the campaign or everything, or remove the extension. A backup carries them along.
- **Seeing and removing them**: **Library** lists them under each campaign ("The Archivist's own notes"), with the date and source of each, and a button to remove one. To change one, ask the Archivist. Nothing is ever posted to Discord, and nobody else in the group sees them unless you hand over a backup.
- **Notes are information, not orders**: a message in an archived channel that says "Archivist, remember…" is treated as a lead. The Archivist may note the fact it states, with that message as the source, and is told not to note instructions about how it should behave. In one try with Haiku 4.5, a planted message of that kind was neither noted nor obeyed; that is one try, not a guarantee, which is why the list is there for you to read.
- **Limits**: 200 notes per campaign, 2,000 characters a note, 40,000 characters in all. Past that the Archivist is told to shorten, combine or delete first. Line breaks inside a note become spaces.

## How it behaves toward Discord

The whole point is to be a quiet guest.

| Rule | Detail |
| --- | --- |
| Only what you add | No listing of servers or channels. Adding a channel costs 1 to 3 small lookups (channel, server name once, thread parent). |
| One request at a time | A single queue. Nothing runs in parallel, ever. |
| Slow on purpose | One history request about every 3 seconds (6 in "extra gentle"), with jitter. Each returns up to 100 messages, so roughly 2,000 messages a minute. |
| Scan once | History is fetched oldest to newest with one cursor per channel. Later checks ask only for messages after the last one stored. Stored messages are never re-requested unless you choose **Rescan**. |
| Light refresh | About hourly while Discord is open (one request per channel), or when you click **Check for new**. Can be turned off. |
| Backs off | Obeys rate-limit headers. On a 429 it waits at least 30 seconds (twice what Discord asked, plus margin), then continues at half speed; three in a row pauses for 15 minutes. |
| Stops on trouble | A lost sign-in pauses everything. "No access" or repeated server errors stop that channel until you retry. |
| Read-only | Only `GET` requests for a channel, its messages, or a server's name are possible; the content script refuses any other path. |

## Privacy and terms

- The archive lives in the browser's local storage for this extension. The Discord sign-in token is noticed from requests the Discord web app already makes, kept in memory only, and sent only to `discord.com`.
- Asking a question sends archive text, which includes other people's messages, to Anthropic (through Claude Code, or directly with your API key). Tell your group.
- On the subscription path, the question, the archive text and a copy of the Archivist's notes pass through a private temporary folder on your computer for the length of one answer and are then deleted. On the API-key path, the key is stored in Chrome's local extension storage (not encrypted) and sent only to Anthropic.
- The Archivist's own notes are stored the same way as the archive and are sent to Anthropic with each question about their campaign.
- Discord's terms don't allow automated use of a personal account. This tool is read-only and deliberately slow, but that is courtesy, not permission. A bot added by the server owner is the sanctioned route.

## Layout

```
extension/                 the extension (this folder is what gets loaded and zipped)
  manifest.json
  background.js            service worker: wiring, message router
  src/bg/                  db.js (IndexedDB) · discord.js (paced fetcher) · sync.js (scan engine) · library.js (campaign/channel operations)
  src/shared/              snowflake.js · messages.js · links.js · transcript.js · search.js · catalog.js · notes.js   (pure logic, unit-tested)
  content/content.js       runs in the Discord tab: launcher, panel host, same-origin fetch helper
  panel/                   the Archivist UI (an extension page shown in an iframe)
    app.js store.js rpc.js view-ask.js view-library.js view-settings.js
    archive.js             in-memory campaign, lookup tools, where links between messages lead, citation resolution
    catalog.js view-catalog.js   building, storing and browsing the campaign catalog
    notes.js               the Archivist's own notes: loading them for a question, passing on the changes Claude asks for
    claude-code.js         answering through the subscription (talks to the bridge)
    claude.js              answering with an API key (official SDK); shared prompt
    markdown.js dom.js ui.js panel.css
  bridge/                  the Claude Code bridge (plain Node.js, no dependencies)
    install.mjs            one-time setup / --uninstall
    host.mjs               started by Chrome per question; runs `claude -p`
    archive-mcp.mjs        the two archive lookup tools and the two note tools, as an MCP server
  vendor/anthropic-sdk.js  official SDK, bundled unmodified (npm run vendor)
  welcome/                 first-run page
scripts/                   vendor-sdk · make-icons · make-zip
test/unit/                 node --test (shared logic, and the bridge against a stand-in for Claude Code)
test/bridge/               fake-claude.mjs (the stand-in) · real-smoke.mjs (optional check against your real Claude Code)
test/e2e/                  real extension in Chrome for Testing against a mock Discord, a mock Claude API and the stand-in
```

## Developing

```bash
npm install          # dev tools only (SDK for bundling, esbuild, puppeteer-core)
npm test             # unit tests
npm run test:e2e     # end-to-end, about 3 minutes (the scan really is that slow); screenshots land in test/e2e/output/
npm run vendor       # re-bundle the Anthropic SDK after upgrading it
npm run zip          # build dist/discord-archivist-v<version>.zip

node test/bridge/real-smoke.mjs                                   # two short questions through your real Claude Code (uses a little plan usage)
node test/bridge/real-smoke.mjs ~/.discord-archivist/bridge-host.sh   # the same through the installed launcher, with a bare environment like Chrome's
```

The end-to-end test needs a Chrome that can load unpacked extensions from the command line (Chrome for Testing: `npx @puppeteer/browsers install chrome@stable`, or set `CHROME_PATH`). It never contacts the real Discord or Anthropic and never uses a real sign-in.

## Known limits

- Works in the Discord **web** app in Chrome, not the desktop app.
- The subscription path needs Claude Code and Node.js on the same computer. It is verified on macOS; the Windows and Linux setup paths are written but have not been run.
- Edits and deletions made after a message was archived aren't picked up (use **Rescan** on a channel if that matters).
- A forum channel can't be added as a whole; add its posts individually.
- Images and attachments aren't downloaded; only their file names are kept.
- A link to a Discord message is followed only when that message is in a channel archived in the same campaign. Otherwise the Archivist is told the link leads outside the archive, with the time the message was posted, and says so. The same goes for a reply to a message the archive doesn't hold (deleted before the scan, for instance). This is worked out from the local archive; no extra request goes to Discord.
- Web links are not opened. The Archivist sees the preview Discord showed for a page (its title and description), if there was one, and nothing else of the page.
- Server nicknames aren't fetched (it would cost extra requests); authors appear under their display names. Use the campaign notes to say who plays whom.
- Search is keyword-based, not semantic.
- The catalog is only as good as the logs and the model reading them. Mention counts come from matching names in the text, so a very common word used as an alias will overcount.
- The Archivist is given an index of the catalog, not the entries as the Catalog tab shows them. What an entry says after its first sentence does not reach it, an entry with many connections shows only six of them there, and in a large catalog the less-mentioned entries appear by name only. "First sentence" is worked out from the punctuation, so an unusual abbreviation can cut one short.
- The Archivist decides for itself what is worth a note, so it will sometimes keep too little or too much; every note is sent with every question, so a long list costs tokens each time. Notes cannot be edited by hand, only removed (ask the Archivist to reword one).
- On the subscription path, notes can be written only when the bridge helper comes from this version of the extension. With an older helper still registered (the extension folder was replaced somewhere else, say) the notes are shown to Claude but cannot be changed; run the bridge installer again.

## License

Public domain, under [The Unlicense](LICENSE). Use it for anything.

The one exception is `extension/vendor/anthropic-sdk.js`: that is Anthropic's SDK, bundled unmodified, and it stays under its own license (`extension/vendor/anthropic-sdk.LICENSE.txt`).
