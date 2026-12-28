# Minecraft module — code & function review

> **Spot-checked against the code on 2026-12-27.** The main findings are still open, including `/status` relying on `backend_ip`, which the add-server commands don't save, `/rcon` lowercasing its input, and `/tps` doing nothing. What has changed:
>
> - `servermanager.js` was rewritten in November 2026, so its section no longer applies.
> - `package.json` is tracked in git and `rcon` is a declared package, so item 4 in section 4 is fixed apart from the missing tests.
>
> Line numbers may have moved.

**Scope:** all 17 files in `modules/minecraft/` (`bot_module.json`, `events.js`, 15 commands).
**Method:** full read of the module plus the core dispatch path it depends on (`core/js/module_handler.js`, `core/js/interaction_adapter.js`, `core/js/APIClient.js`), git history of the two failing commands, and an offline harness that loads the real command files with a mocked `minecraft-ping-js` / `axios` / API.

I could not call the live API from this checkout (`../../../api_token.txt`, `../palworld_password.txt` are not present), so anything that depends on the real `minecraft_server` rows is marked **verify on prod**.

---

## TL;DR — the two symptoms

| Symptom | Most likely cause | Confidence |
|---|---|---|
| `/status` "doesn't work" | It pings `server.backend_ip` + `server.port`, while `/statusall` pings `server.server_ip`. Records created by the add-server GUI carry **no `backend_ip`**, so the pinger is handed `hostname = undefined` and silently connects to **127.0.0.1**, which fails → always ❌ OFFLINE. | High (mechanism verified; the DB value needs one log line to confirm) |
| `/status` looks dead even when it runs | The final embed is sent **without `await`** and its thumbnail points at `attachment://server-icon.png` although no file is ever attached. On slash the "Checking server status..." placeholder is the deferred reply; the real embed is a separate follow-up. If that follow-up fails, the user sees only "Checking server status..." forever. | Medium-High |
| `/statusall` slow | Every invocation pings **all** servers with the library's hard-coded **10 s** timeout, plus Palworld with a **10 s** axios timeout, with no cache. Because they run in parallel the wall clock is *max*, not sum — but one dead/hung target makes the whole command take ~10–12 s, and usually at least one is hung. | High (measured 1.0 s vs 11.1 s) |

---

## 1. `/status` — `modules/minecraft/commands/status.js`

### 1.1 Wrong ping target (primary suspect)

```js
// line 57
const response = await pinger.pingWithPromise(server.backend_ip, server.port);
```

`/statusall` deliberately moved off the numeric/backend address in `b80c54fd` ("pointing statusall at the server IP and not numeric due to proxying"):

```js
// status_all.js:56
const item = await pinger.pingWithPromise(server.server_ip).catch(() => "OFFLINE");
```

`/status` was later changed (`b9e967de`, May 2025) to `backend_ip` + `port`. Two problems:

1. **`backend_ip` is not written by the code that creates servers.** `events.js:144-154` POSTs `display_name`, `short_name`, `server_ip`, `port`, `status_api_port`, `numeric_ip: "PROXIED"`, `mc_version`, `pack_version`, `rcon_port` — no `backend_ip`. Same for `add_server.js:39-48`. So for anything added through the bot, `server.backend_ip` is `null`/absent.
2. **A missing hostname is not an error.** `minecraft-ping-js` → `net.createConnection(port, undefined)` connects to **localhost** (verified: a local listener receives it from `127.0.0.1`). So the command happily reports OFFLINE for a healthy server, with no log line saying why.

Harness output for a row with `backend_ip: undefined`:

```
[pinger] called with host=undefined port="25565"
Status: ❌ **OFFLINE**
Error: Failed to connect: Timed out (10 seconds passed)
```

**Fix:** one shared helper used by `status` and `statusall`, with a target fallback and an explicit failure when there is nothing to connect to:

```js
// modules/minecraft/lib/ping_server.js  (new)
const pinger = require('minecraft-ping-js');

function isUsableHost(h) {
  return typeof h === 'string' && h.trim() !== '' && h.toUpperCase() !== 'PROXIED' && h !== 'none';
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Ping a minecraft_server row. Tries the backend first (when present), then the
 * public/proxied address, then the proxied address with the default port so an
 * SRV record or the proxy's 25565 listener can answer.
 * @returns {Promise<object>} the raw server-list JSON (version/players/description/favicon)
 */
async function pingServer(server, { timeoutMs = 5000 } = {}) {
  const targets = [];
  if (isUsableHost(server.backend_ip)) targets.push([server.backend_ip, server.port]);
  if (isUsableHost(server.server_ip)) {
    if (server.port) targets.push([server.server_ip, server.port]);
    targets.push([server.server_ip]);            // SRV / proxy default (25565)
  }
  const seen = new Set();
  const errors = [];
  for (const [host, port] of targets) {
    const key = `${host}:${port ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      return await withTimeout(pinger.pingWithPromise(host, port), timeoutMs, key);
    } catch (err) {
      errors.push(`${key} → ${err.message}`);
    }
  }
  throw new Error(errors.length ? errors.join('; ') : 'no usable host configured on this server row');
}

module.exports = { pingServer, isUsableHost };
```

Note: `Promise.race` does not cancel the losing socket; the library's own 10 s timer destroys it. That is acceptable for a handful of servers, but see the cache suggestion in §2.4.

### 1.2 MOTD never renders — wrong field name

```js
// line 69
if (response.motd && response.motd.clean) {
```

`minecraft-ping-js` v1.0.2 returns the **raw** server-list JSON (`index.js` → `packet.js:96-108`): `{ version, players, description, favicon, ping }`. There is no `motd` and no `.clean`. The harness confirms the field is simply absent:

```
Fields: Notice | Status | Players | Version | Players Online      ← no MOTD
```

**Fix:** use `description`, which can be a string, an array, or a chat-component object, and strip `§` codes:

```js
function flattenMotd(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(flattenMotd).join('');
  return [node.text ?? '', ...(node.extra ?? []).map(flattenMotd)].join('');
}
const motd = flattenMotd(response.description)
  .replace(/§[0-9a-fk-or]/gi, '')
  .replace(/\s+/g, ' ')
  .trim();
if (motd) ListEmbed.addFields({ name: 'MOTD:', value: motd.slice(0, 1024) });
```

### 1.3 Broken thumbnail

```js
// lines 93-95
if (response.favicon) {
    ListEmbed.setThumbnail("attachment://server-icon.png");
}
```

No file is ever attached, so the reference resolves to nothing: the thumbnail is blank/broken, and depending on the API version the whole send can be rejected as an invalid attachment URL. Either drop the thumbnail or actually attach the icon:

```js
const { AttachmentBuilder } = require('discord.js');
const files = [];
if (response.favicon && response.favicon.startsWith('data:image/png;base64,')) {
  const buf = Buffer.from(response.favicon.split(',')[1], 'base64');
  files.push(new AttachmentBuilder(buf, { name: 'server-icon.png' }));
  ListEmbed.setThumbnail('attachment://server-icon.png');
}
await message.channel.send({ embeds: [ListEmbed], files });
```

### 1.4 Message handling

* Line 39 `message.channel.send({ content: 'Checking server status...' });` is **not awaited** and never deleted. In text mode it lingers forever; in slash mode it becomes the deferred reply (via `InteractionAdapter._respond` → `editReply`), so the status arrives as a *second* message and the first one stays on "Checking server status...".
* Line 113 `message.channel.send({ embeds: [ListEmbed] });` is **not awaited**, so a rejected send becomes an unhandled rejection and the command still "succeeds". This is how you get "nothing happens".
* Same for lines 115 and 121.

```js
const placeholder = await message.channel.send({ content: 'Checking server status...' });
// ... later
await message.channel.send({ embeds: [ListEmbed] });
if (placeholder && typeof placeholder.delete === 'function') await placeholder.delete().catch(() => {});
```

(`InteractionAdapter.delete()` is a no-op, so this is safe for slash too. On slash, consider `await placeholder.edit(...)` instead of a second message.)

### 1.5 Offline path destroys the IP

Lines 97-99 / 101-108 call `setDescription("Server appears to be offline or not responding")`, which **overwrites** `IP: \`...\`` from line 51. The offline embed therefore loses the address. Put the notice in a field, or append to the existing description.

### 1.6 Lookup only handles exact `short_name`

`args_to_lower` is `true`, so the query is lower-cased before it hits the API. `get_ip.js:42-51` and `delete_server.js:55-64` fall back to `display_name`; `status.js` does not. If any `short_name` in the DB has uppercase characters, `/status` reports "couldn't find a server" while the autocomplete happily offers the exact value (which then gets lower-cased). Add the same `display_name` fallback, or drop `args_to_lower` and do a case-insensitive match client-side.

### 1.7 Minor

* Line 42-44 assumes `respServer.minecraft_servers` exists; a malformed API response throws into the outer catch and yields "Error getting server information: Cannot read properties of undefined".
* `perfStart` is taken before the API call, so "Response time" is API + ping, not ping.
* Autocomplete (`line 19-21`) assumes `short_name`/`display_name` are non-null; one bad row makes it respond `[]`.
* `_limit: 25` then `.slice(0, 25)` — the slice is redundant.

---

## 2. `/statusall` — `modules/minecraft/commands/status_all.js`

### 2.1 Where the time goes (measured)

Harness: 20 servers, mocked pinger, mocked Palworld.

| Scenario | Wall clock |
|---|---|
| all servers answer immediately | **1.04 s** |
| one server hangs (the library's 10 s timeout) | **11.07 s** |
| Palworld unreachable (axios 10 s timeout, real network) | **11.95 s** |

So the cost is `max(slowest ping, Palworld request)`, not a sum — but with ~20 targets the chance that at least one is hung is high, and the floor is 10 s. Two independent 10 s timeouts are stacked in one command, with no cache.

Contributing factors:

* `minecraft-ping-js` hard-codes a 10 s packet timeout (`node_modules/minecraft-ping-js/index.js:65-68`) and there is no per-call override.
* Palworld uses `timeout: 10000` (`lines 100-101`) and is awaited before anything is sent (`line 109`).
* Every invocation re-pings every server; no caching of a 5-second-old result.
* Debug logging (`lines 39-42`) writes 21 log lines per invocation — that is synchronous file I/O on every call.

### 2.2 It can crash instead of replying

The harness reproduced two hard failures:

1. **>24 servers** → `ListEmbed.addFields` throws `Invalid number value` on the 25th field (Discord caps at 25; Palworld takes one). `_limit: 20` is the only thing preventing this — if the API ignores `_limit`, or someone raises it, the command dies.
2. **A field longer than 1024 chars** → `CombinedPropertyError … lengthLessThanOrEqual … Invalid string length`. Measured with 40 players whose names contain `_` (the escaper doubles every `_`): the field was **1417** chars and the command threw before sending anything. Roughly 45 plain names, or ~30 underscore-heavy names, is enough.

Both throws happen **after** `message.channel.send('Let me get that for you...')`, so the user gets the placeholder plus `handle_command`'s generic "Sorry, an internal error occurred." — which reads exactly like "slow / broken".

**Fix:** clamp everything.

```js
const MAX_FIELD = 1024;
function clamp(value, max = MAX_FIELD) {
  if (value.length <= max) return value;
  return value.slice(0, max - 20) + '\n… (truncated)';
}

// one field per server, but never exceed the embed limit
const MAX_SERVER_FIELDS = 24;                     // 24 + 1 Palworld
if (serverFields.length > MAX_SERVER_FIELDS) { /* fold the rest into one summary field */ }
ListEmbed.addFields({ name: field.name.slice(0, 256), value: clamp(field.value), inline: field.inline });
```

### 2.3 Silent failures

* `line 27-29`: if the API call rejects, `respServer` is `undefined`, then `line 31` throws on `.minecraft_servers`. `this.logger.error(error.response)` logs `undefined` for non-axios errors.
* `line 31`: if there are simply no servers, the function `return`s silently — after sending "Let me get that for you...".
* `line 20`: `fs.readFileSync('../palworld_password.txt')` runs **before** the `try` and before any message is sent. A missing/renamed file makes the whole command throw with no feedback at all — and it takes Minecraft status down with it, even though the two are unrelated.

### 2.4 Recommended shape

```js
// 1. never let Palworld break Minecraft status
const palworldPromise = (async () => {
  try {
    const [m, p] = await Promise.all([
      axios.get(`${PALWORLD_API}/metrics`, { auth, timeout: 3000 }),
      axios.get(`${PALWORLD_API}/players`, { auth, timeout: 3000 }),
    ]);
    return { metrics: m.data, players: p.data.players };
  } catch (err) {
    return { error: err.message };
  }
})();

// 2. read credentials lazily, inside a try
let password;
try { password = fs.readFileSync(path.join(__dirname, '../../../palworld_password.txt'), 'utf8').trim(); }
catch { /* palworld disabled, Minecraft still works */ }

// 3. cache ping results so repeat calls are instant
const cache = new Map();          // short_name -> { at, result }
const TTL = 60_000;

// 4. no need to await Palworld before sending the Minecraft embed
```

Even without the cache, dropping the Palworld timeout to 3 s and never awaiting it before the Minecraft embed removes ~10 s from the worst case, and fixing the ping target (§1.1) makes dead servers fail fast (`ECONNREFUSED`) instead of hanging for 10 s.

### 2.5 Minor

* `line 56` pings `server.server_ip` **without** `server.port`; `status` pings `backend_ip` **with** `port`. The two commands can disagree about the same server. Pick one helper.
* Palworld is always rendered, and a failure to reach `192.168.1.4:8212` from the bot host is presented as "❌ OFFLINE", which may be a network problem on the bot, not the game server.
* Palworld player names (`line 138`) are neither escaped nor clamped — same 1024 crash risk.
* `this.logger.info` per server on every call should be `debug` at most.
* No `await` on `message.channel.send` at line 25.

---

## 3. The rest of the module

### `rcon.js`

| Line | Issue |
|---|---|
| 10 | `args_to_lower: true` — **every RCON command and argument is lower-cased**. `,rcon srv say Hello World` sends `say hello world`; `give @p minecraft:diamond_sword` still works, but player names, `tellraw` JSON, messages, `ban <Player>` etc. do not. This is the biggest functional bug in the module. |
| 42 | `fs.readFileSync('../rcon_password.txt')` is resolved against `process.cwd()`, not the module. Works only if the bot is started from `ModBot/`. |
| 98 | `new Rcon(server.backend_ip, …)` — same missing-`backend_ip` problem as `/status`. |
| 103-122 | No connection timeout. If the server is offline/firewalled, `connect()` can hang and the command produces **no message at all**. The connection is only closed in the `end` handler, so an `error` leaves it dangling. |
| 107 | One channel message per `response` packet; multi-packet replies post several messages and the first ones are unedited. |

Suggested: `args_to_lower: false`, `new Rcon(host, port, password, { tcpTimeout: 5000 })`, `conn.on('error', …)` → `conn.disconnect()`, and a single edited reply.

### `players_online.js`

* `line 64` builds `http://${server.numeric_ip}:${status_api_port}/player-list`. For proxied rows `numeric_ip` is `"PROXIED"` (`events.js:150`), so this URL can never resolve → the command throws into the outer `catch` at `line 83`, which only does `console.error`. **The user gets no message at all.** Since `/statusall` shows these servers as online, `,players` looks broken.
  Use `server.server_ip` / `status_api_host`, and reply on failure.
* `line 52` `getStatus(server.server_ip)` (from `mc-server-status`) is used only as an online/offline gate; `line 36` and the unused `getServerState` at `line 91` are dead weight.
* `line 48` assumes `status_api_port` is a non-null string. `null.toLowerCase()` throws.
* `line 41-46`: if the API call fails, `respServer` is `undefined` and line 48 throws — again with no user feedback.

### `all_players_online.js` (`whoison`)

* `line 34` hard-codes `http://192.168.1.4:${status_api_port}/player-list` instead of using the row's host. This is the only module file that ignores the row entirely.
* `line 59` depends on **`http://mcapi.us/...`**, a third-party service that has been unreliable/offline for years. If it is down, `online` is never true and the embed comes back with a title and **zero fields** — indistinguishable from "nobody is online".
* `line 31` passes `display_name` into the `server` parameter (unused) and `port`/`numeric_ip` into `port`/`ip`. Works by accident; reads like a bug.
* `line 50-52` swallows everything into `console.error` — no user feedback.
* No axios timeouts anywhere.

### `add_server.js`

* **`line 35`: `if (!Number.isInteger(args[5])) args[5] = "none";`** — `args` entries are always strings (both the text path and `handle_slash_command` stringify INTEGER options), so `Number.isInteger` is always `false` and `status_api_port` is **always stored as `"none"`**, whatever the user typed. Verified: `Number.isInteger('8123') === false`. Should be `if (!/^\d+$/.test(args[5]))`.
* `line 39-48`: no `backend_ip`, no `rcon_port`, no `whitelist`, no `url` — so servers added here (and via the GUI) cannot be used by `/status` or `/rcon`.
* `line 33`: if the initial `api.get` throws, `respServer` is `undefined` → `respServer.minecraft_servers` throws → generic internal error.
* Success is never confirmed; the only output is the "here we goooooooo" message.
* Permission check is by role ID only, whereas the GUI also allows two hard-coded user IDs.

### `update_serverlist.js`

* `line 79` `const [shortName, fieldToUpdate, newValue] = args.slice(1)` — only the **first word** of a multi-word value is used: `,updatesl srv display_name My Cool Server` sets `My`.
* `args_to_lower: true` lower-cases the new value, so `display_name`, `url`, `pack_version`, `mc_version` can never contain capitals.
* `line 51-70` help lists 9 fields; 12 are accepted (`backend_ip`, `rcon_port`, `whitelist` missing).
* `line 107` assumes `respUpdate.minecraft_server` exists when `ok` is true.
* Line 129 prints `Pack Version` twice.

### `tps.js`

* `line 31-32`: `execute()` is **empty**. The command does nothing — no error, no message. It is registered as `/tps` and `,tps`. Either implement it or add `no_slash: true` and remove it.

### `servermanager.js`

* Reasonable: validates `start|stop|restart`, guards against injection with `/^[a-zA-Z0-9_-]+$/`, logs, and reports stdout/stderr.
* Needs passwordless `sudo systemctl` for the bot user; there is no timeout on `exec`, so a hung `systemctl` blocks the flow silently.
* Two messages instead of one edit.

### `palworld.js`

* `line 83` checks the role **by name** (`Moderator`), which breaks silently if the role is renamed. Other commands use IDs — inconsistent.
* `line 105` `const isSlash = args.includes(null)` — a text message containing the literal word `null` takes the slash branch.
* Credentials path is cwd-relative (line 61, 92), same as `rcon`/`status_all`.
* `autocomplete` (line 57) performs no permission check and hits the Palworld API on every keystroke.
* Otherwise well structured; the `reboot` flow handles its own deferral via message edit.

### `events.js`

* `line 184` `logger = event_registry.logger;` assigns an **implicit global**. Any handler invocation before `register_handlers` (or in another module) throws `ReferenceError`. Use a module-scoped `let logger;`.
* `line 146-154` the modal create path omits `backend_ip` — the root cause of the `/status` and `/rcon` failures for GUI-added servers.
* `line 7` `button.member.roles.cache.find(...)` — `member` is `null` for interactions in DMs; the whole handler throws.
* Modal inputs (`line 13-39`) have no `.setRequired(true)` and no port validation, so empty/invalid rows can be created.
* `line 158` treats any POST response without `ok` as failure; the row may already exist.
* Duplicate/permission checks differ between `add_server_gui` (2 extra user IDs), `delete_server_gui` (1), `add_server` (role only), `events.js` (2–3). Centralize.

### `add_server_gui.js` / `delete_server_gui.js`

Functionally fine; the only issues are the duplicated role/user-ID lists and the fact that the actual add/delete logic lives in `events.js`.

---

## 4. Cross-cutting

1. **Secrets are read by relative path in 4 places** (`APIClient.js:22`, `rcon.js:42`, `status_all.js:20`, `palworld.js:61,92`). `APIClient` uses `__dirname`, the others use `process.cwd()` — the module breaks if the bot is ever started from another directory. Prefer `process.env.*` with a `path.join(__dirname, …)` fallback.
2. **Hard-coded infrastructure:** `192.168.1.4:8212` appears in `status_all.js:22`, `palworld.js:62,98`; role IDs appear in 5 files; the 25565 default in `minecraft-ping-js` is relied on implicitly by `status_all.js:56`.
3. **Autocomplete is copy-pasted 7 times** (`status`, `players`, `tps`, `ip`, `rcon`, `servermanager`, `updatesl`, `delete_server`). Extract one helper; also note each call constructs a new `APIClient` (sync token file read) on **every keystroke**.
4. **No test harness / no `package.json`.** `package.json` is in `.gitignore`, so the dependency set is untracked — and `rcon` is not installed in this checkout, which means `require('rcon')` at the top of `rcon.js` throws during `discover_commands()` and takes the whole bot down at startup. Make `rcon` a lazy require inside `execute()`, or commit/restore `package.json`.
5. **Uses of `console.log`/`console.error` instead of the injected `this.logger`** in `players_online.js`, `all_players_online.js`, `get_ip.js`, `delete_server.js`, `update_serverlist.js`, `add_server.js` — these bypass the log file entirely, which is why the failures above are invisible in `logs/`.
6. **No `timeout` on any `axios` call except Palworld**; no `AbortController` on the API calls.

---

## 5. Suggested order of work

1. `lib/ping_server.js` helper + use it in `status.js` and `status_all.js` (fixes the OFFLINE reports and removes most 10 s hangs). — **highest impact**
2. `status.js`: `description` instead of `motd`, attach or drop the favicon, `await` + delete placeholder, stop clobbering the IP description.
3. `status_all.js`: clamp fields, cap server fields, read the Palworld password inside a `try`, 3 s Palworld timeout, remove per-server info logs, add a 60 s cache.
4. `rcon.js`: `args_to_lower: false`, connection timeout, close on error, lazy `require`.
5. `add_server.js` `Number.isInteger` → regex, and add `backend_ip`/`rcon_port` to both create paths (GUI modal + command).
6. `players_online.js` / `all_players_online.js`: stop using `numeric_ip`/hard-coded `192.168.1.4`, surface errors to the user, drop the `mcapi.us` dependency.
7. `tps.js`: implement or remove.
8. Cleanups: shared autocomplete helper, role-check helper, secrets via env.

---

## 6. Verification to run on prod (5 minutes)

1. `,status <short_name>` with the bot log open — the command logs `Got command: …`; add one line `this.logger.info(JSON.stringify(server))` before line 57 and check whether `backend_ip` is `null`/`"PROXIED"`. That single line confirms or kills the primary hypothesis.
2. `,statusall` twice in a row while watching the log timestamps — if the two runs are ~10 s apart and some servers report ❌ while `/status` reports ✅ for the same one, the target mismatch is confirmed.
3. `,listmc` to see whether the DB has any rows with a populated `backend_ip`.
4. `,players <short_name>` — expect **no reply at all** if `numeric_ip` is `PROXIED`, which is itself the bug.

---

## 7. What I did not change

No source files were modified — this is a review only. Everything above is reproducible; the harness (mocked pinger/axios/API, no Discord token needed) can be recreated on request and would make a good starting point for a `test/` folder.
