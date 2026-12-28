# discord.js 14.28.0 upgrade — research & plan

> **Finished; kept as a record.** This describes the bot in November 2026. Since 2026-12-27:
>
> - discord.js is 14.29.0, and the live bot runs on Node 24.
> - `package.json` and `package-lock.json` are tracked in git, and unused packages such as `discord-api-types` are gone.
> - The extra package folder above the repo (sections 4.5 and 6) has been deleted. `speak.js`, which relied on it, is disabled.
> - The unexplained restart in section 9 was almost certainly the deploy webhook: every push to `master` pulls and restarts the bot.
>
> See the [README](../README.md) for how packages and deploys work now. Don't follow the install steps below.

**Scope:** the three version notices (`discord.js` 14.28.0, `@discordjs/builders` 1.15.0, `@discordjs/core` 2.7.0) against the **live** dependency tree on `bots@192.168.1.9:~/ModBot`, and against the code in this repo.
**Method:** read-only. Server `package.json` + installed versions + `npm outdated` + `npm audit`; release notes from the upstream GitHub API; a *scratch* install of `discord.js@14.28.0` in `~/djs-check` to confirm the real API surface; `grep` of all 106 JS files for the APIs the release notes touch.
**Nothing was changed** on the server or in this repo. `~/djs-check` is a disposable scratch dir.

---

## TL;DR

| | |
|---|---|
| **Take it?** | **Yes — but it is one package, not three.** |
| **What actually moves** | `discord.js` 14.26.4 → 14.28.0. `@discordjs/builders` 1.14.1 → 1.15.0 and `@discordjs/rest` 2.6.1 → 2.6.3 come along **automatically** as its dependencies. |
| **`@discordjs/core` 2.7.0** | **Ignore it.** It is not installed, and `discord.js` does not depend on it. Adopting it means a second, parallel `ws` 2.x / `rest` 2.x stack for no benefit (detail in §2.5). |
| **Risk** | **Low.** Minor releases only, no breaking changes, and no code in ModBot touches the handful of behaviours that changed. |
| **Real gain** | Modest on features (§3), real on hygiene: the bump drags `undici` 6.24.1 → 6.29.1, clearing **15 high-severity advisories** that currently propagate up into `discord.js` and `@discordjs/rest` (§4.4). |
| **Cost** | One `npm install`, one restart (~10–20 s), one optional 1-line code fix. |
| **Two pre-existing problems found** | `client.on('ready')` is deprecated (works, warns); and a **shadow `discord.js` 13.15.1** tree sits at `/home/bots/node_modules` that Node will silently fall back to (§4.5). Neither is caused by this update. |

**Recommendation:** approve the `discord.js` bump on the live tree with a staging rehearsal first, and treat the dependency-tree cleanups in §6 as part of the same change. Do **not** install `@discordjs/core`.

---

## 1. Ground truth: what the server actually runs

Your instruction was correct — the local checkout is **not** authoritative: there is no `package.json` in this repo at all (both `package.json` and `package-lock.json` are in `.gitignore`), and the local tree is behind the live one.

| Fact | Value |
|---|---|
| Live app dir | `/home/bots/ModBot` (systemd `modbot.service`) |
| Node (service **and** shell) | `v20.20.2` (`/usr/bin/node`) — satisfies every engine requirement here |
| npm | `11.15.0` |
| `discord.js` in `package.json` | `^14.26.4` |
| `discord.js` installed | `14.26.4` |
| `@discordjs/builders` installed | `1.14.1` (transitive) |
| `@discordjs/core` | **not installed, not declared** |
| `@discordjs/rest` / `ws` | `2.6.1` / `1.2.3` |
| `discord-api-types` | `0.33.5` declared top-level, **but unused** (see §4.3) |
| Git HEAD (server = local) | `41e38719 feat: refresh augment index on patch rollover` |
| Disk | 270 GB free |

`npm outdated` on the live tree lists exactly four packages — the upgrade is surgical, not a sweep:

```
discord-api-types   0.33.5   0.33.5   0.38.57
discord.js          14.26.4  14.28.0  14.28.0   <- only real move
ws                  8.21.0   8.22.1   8.22.1
aws4                1.10.1   1.13.2   1.13.2
```

**Note:** the release notice did not come from Dependabot — there is no `.github/dependabot.yml` in this repo. It reads like a manual `npm outdated` / release-feed check against the batch of packages the discord.js monorepo published on 2026-10-30.

---

## 2. What is actually in 14.26.4 → 14.28.0

All three are current `latest` on npm; published 2026-07-10 … 2026-10-30.

### 2.1 `discord.js` 14.26.5 (2026-07-10)
Bug fix only: detect spoiler attachments via flag.

### 2.2 `discord.js` 14.27.0 (2026-07-15)
**Features**
- Send voice messages
- `Guild#maximumStageBitrate`
- Proper `authorizing integration owners` structure (interaction metadata)
- `RoleManager#fetchMemberCounts`
- Emit `voiceServerUpdate`
- `GuildMember#collectibles`
- Shared client theme support (`sharedClientTheme`)
- `ClientApplication#fetchActivityInstance`

**Bug fixes** (these are the only ones with any behaviour risk)
- `InteractionResponses#update()` optional parameter
- `GuildChannel#manageable` permission check
- `StageInstanceManager#create` resolves `guildScheduledEvent` correctly
- `RoleManager` accepts `null` colour to clear gradient colours
- `GuildChannel` empty-overwrite handling is `@everyone`-only
- `clientReady` event-name references corrected

### 2.3 `discord.js` 14.28.0 (2026-10-30)
- **`BaseChannel#permissions` and `#appPermissions`**
- `fileTypes` for attachment command options and `FileUpload` modal components
- Invites: backported invite target users and role

### 2.4 `@discordjs/builders` 1.15.0 (2026-10-30)
One feature, matching 14.28.0: `fileTypes` for builders. Verified in the scratch install — attachment options gain `addFileTypes()`, `setFileTypes()`, `clearFileTypes()`, and `FileUploadBuilder` is exported.

### 2.5 `@discordjs/core` 2.7.0 (2026-10-30)
- Feature: backport invite target users and role
- Fix: `applicationCommands` honours `X-Discord-Locale`

**Why this one is a red herring.** `@discordjs/core` is a *lower-level, independent* wrapper over the raw REST/gateway API. It is not part of `discord.js`'s dependency graph and is not installed here. Its 2.7.0 release pulls `@discordjs/ws ^2.0.4`, while `discord.js` 14.28.0 uses `@discordjs/ws ^1.2.3` — so installing it would put **two major versions of the gateway/rest stack** in one `node_modules`. Nothing in ModBot uses it. Skip unless we deliberately write raw-API code later.

---

## 3. "What features can we gain?" — honest scorecard

I checked each feature against the actual command surface (106 JS files; commands live in `modules/*/commands/`). Discord.js is used the ordinary way here — `EmbedBuilder`, `ActionRowBuilder`, buttons/selects/modals, `AttachmentBuilder`. There is no attachment *input* anywhere yet, and no use of `permissionsFor`, `manageable`, or `permissionOverwrites`.

| New capability | What it really does | Where it would land in ModBot | Verdict |
|---|---|---|---|
| **`fileTypes`** on attachment options + `FileUpload` modals | Lets a slash option / modal declare `'image'`, `'video'`, `'audio'`, `'pdf'` or extensions (`.png`, `.mov`), so Discord **rejects the wrong file client-side** before the bot sees it | League screenshot uploads, server-icon upload for `/add_server_gui`, proof-image flows. `champstats`/`match_stats` are output-only today, so this **unlocks** a validation path rather than fixing an existing one | **Worth building** — cheapest real win, pure builder-side, no new deps |
| **`BaseChannel#permissions` / `#appPermissions`** | Pre-computed effective permissions for *the invoking user* and *the bot* in a channel — **but only on channels resolved through interaction data** (`interaction.options.getChannel(...)`). It is `null` on normally-cached channels | Admin/mod guard rails: `/add_role`, `/remove_role`, `/wipe_channel` could check `appPermissions` before attempting an edit instead of failing with a 50013 | **Useful, narrow** — avoids one REST round-trip per check, only in option-resolved flows |
| **`RoleManager#fetchMemberCounts`** | Role member counts without fetching every member | `/list_role` currently calls `guild.members.fetch()` — a full member pagination — just to print names (`list_all_in_role.js:45`). Counts are far cheaper, but **names still need the fetch**, so this only helps a "how many" summary line | **Marginal** |
| **Voice messages** | Send an audio file *as a voice message* instead of an attachment | `modules/random/commands/speak.js` already does TTS into a voice channel; this could post the same clip into a text channel | **Fun, optional** |
| `GuildMember#collectibles` | Nameplate / display collectibles on the member object | Cosmetic profile embeds | Low |
| Shared client theme | Bot message styling | Cosmetic | Low |
| `ClientApplication#fetchActivityInstance`, `Guild#maximumStageBitrate`, `voiceServerUpdate` | Activity-instance lookup, stage bitrate, raw voice event | No activity/stage/voice-gateway code here (voice is handled by the separate `voicebots` services) | **Not applicable** |

**Bottom line:** none of these are emergency features. The upgrade is justified mainly by staying current and by the security/hygiene effect in §4.4 — the features are a bonus we can adopt incrementally afterwards.

---

## 4. Compatibility audit

### 4.1 `client.on('ready')` — still works, warns once *(pre-existing)*

`modbot.js:152` listens on `'ready'`. In 14.28.0 `Events.Ready` is gone, which looks alarming, but the source still back-ports the event:

```js
// node_modules/discord.js/src/client/websocket/WebSocketManager.js:386
if (this.client.emit('ready', this.client) && !deprecationEmitted) {
  deprecationEmitted = true;
  process.emitWarning(
    'The ready event has been renamed to clientReady ... will only emit under that name in v15.',
    'DeprecationWarning',
  );
}
this.client.emit(Events.ClientReady, this.client);
```

So the bot boots exactly as today, plus one warning line. **This will break on discord.js v15**, so it is worth a 1-line fix while we are in here (`client.on('clientReady', …)`).

### 4.2 Behaviour changes in 14.27.0 that do *not* affect us
Grep-verified across all modules: no `manageable`, no `permissionsFor`, no `permissionOverwrites`, no argument-less `interaction.update()`, no `ATTACHMENT` options. The `GuildChannel` permission fixes and the `update()` fix therefore cannot change current behaviour.

### 4.3 Stray `discord-api-types` dependency *(pre-existing)*

`package.json` declares `discord-api-types: ^0.33.5`, and **nothing imports it**. Meanwhile discord.js 14.26.4 needs `^0.38.40`, so npm currently carries **seven copies**:

```
0.33.5  node_modules/discord-api-types                     <- unused top-level pin
0.38.37 node_modules/@discordjs/ws/node_modules/...
0.38.37 node_modules/@discordjs/util/node_modules/...
0.38.37/0.38.48 ... five more nested copies
```

Because the top-level pin is `0.33.x`, npm can never dedupe the `0.38.x` copies. Dropping (or aligning) that entry would collapse them into one hoisted copy and remove a real footgun: two versions of the same enum definitions in one process. Low risk, and it makes the next `npm ci` smaller and more predictable.

### 4.4 Security: the strongest concrete argument

`npm audit` on the live tree: **31 vulnerabilities (2 critical, 21 high, 8 moderate)**. The discord.js chain is flagged only *transitively* — `discord.js => ["undici"]`, `@discordjs/rest => ["undici"]` — because 14.26.4 pins `undici` **exactly** to `6.24.1`, which carries 15 high-severity advisories (header injection, CRLF injection, TLS-validation bypass, several DoS):

| | today | after 14.28.0 |
|---|---|---|
| `discord.js` | 14.26.4 (flagged) | 14.28.0 (clean) |
| `@discordjs/rest` | 2.6.1 (flagged) | 2.6.3 (clean) |
| `undici` | 6.24.1 (15 high) | 6.29.1 (clean) |
| scratch-tree `npm audit` | — | **`found 0 vulnerabilities`** |

The other ~28 findings (puppeteer, axios, handlebars, basic-ftp, …) are unrelated and remain after this change.

*Caveat worth knowing:* `undici 6.29.1` is only one patch above the advisory cutoff (`<=6.29.0`), so the clean result is a little lucky. Nulling it deliberately with an `overrides` bump to `^6.30.0` would make it durable.

### 4.5 Shadow dependency tree at `/home/bots/node_modules` *(pre-existing, and the only genuine hazard)*

There is a **second, older dependency tree one level above the app**. Node walks up, so any package missing from `ModBot/node_modules` silently resolves from there:

```
/home/bots/node_modules/discord.js          13.15.1   <-- discord.js v13!
/home/bots/node_modules/@discordjs/builders  0.16.0
/home/bots/node_modules/@discordjs/voice     0.16.0   <-- what speak.js actually loads
/home/bots/node_modules/discord-api-types   0.37.40
```

Concrete consequences:
1. `modules/random/commands/speak.js:2` requires `@discordjs/voice`, which is **not in ModBot's `package.json` at all**. It works today only because it resolves to the v13-era `0.16.0` up the tree. (Verified: the file loads; `require.resolve` points at `/home/bots/node_modules/@discordjs/voice/dist/index.js`.)
2. If a future `npm ci` ever leaves a package uninstalled, `require('discord.js')` falls back to **v13.15.1** and fails in bizarre, non-obvious ways. npm does not know these packages exist, so `npm ls` and `npm audit` under-report.

This does not block the upgrade — but the rollback and staging steps below must explicitly confirm resolution stays inside `ModBot/node_modules`.

---

## 5. Risks & mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Unexpected breakage from a minor bump | Low | Bot down (systemd `Restart=always` + `OnFailure=notify@`) | Staging rehearsal + proven rollback (§6.5) |
| Restart drops in-memory voice/state sessions | **Certain** on restart | Users' VSU sessions reset | Do it in a quiet window; the log is full of live `[VSU]` session churn |
| Shadow v13 tree wins resolution after reinstall | Low | Silent wrong-library behaviour | Explicit `require.resolve` check in Phase 3 |
| `npm install` rewrites `package-lock.json` (gitignored!) | **Certain** | No VCS record to diff or revert to | Copy `package.json` + `package-lock.json` aside first (`npm ci` then reproduces exactly) |
| Slash commands briefly re-register on boot | Certain | Seconds of stale command list | Expected; `module_handler` re-deploys on init |
| Future re-flag of undici 6.29.1 | Low | Audit noise | Optional `overrides` bump to `^6.30.0` |

---

## 6. Plan

### Phase 0 — Pre-flight (2 min, no downtime)
```bash
cd ~/ModBot
mkdir -p ~/backups/$(date +%F)
cp -a package.json package-lock.json ~/backups/$(date +%F)/     # gitignored => this is the only record
node -p "require('/home/bots/ModBot/node_modules/discord.js/package.json').version"   # expect 14.26.4
systemctl status modbot.service --no-pager | head -5
tail -50 ~/modbot.log          # confirm healthy before touching anything
```
**Gate:** the log must be currently healthy. If it is already throwing, stop and fix that first.

### Phase 1 — Staging rehearsal (10 min, no downtime)
```bash
rsync -a --exclude node_modules --exclude .git ~/ModBot/ ~/ModBot-upgrade-test/
cd ~/ModBot-upgrade-test
npm install discord.js@14.28.0 --no-audit --no-fund
```
Then a **login-free** load test (never start a second gateway client on the live token):
```bash
node -e "
const {Client,GatewayIntentBits}=require('discord.js');
console.log('djs', require('discord.js/package.json').version);
console.log('resolved from', require.resolve('discord.js'));
new Client({intents:[GatewayIntentBits.Guilds]});
for (const f of require('fs').readdirSync('modules')) {
  const d='modules/'+f+'/commands';
  if (!require('fs').existsSync(d)) continue;
  for (const c of require('fs').readdirSync(d)) if (c.endsWith('.js')) { try { require('./'+d+'/'+c); } catch(e) { console.log('LOAD FAIL', c, e.message); } }
}
console.log('module load sweep done');
"
```
**Gate:** zero `LOAD FAIL` lines, `djs 14.28.0`, and a path inside `~/ModBot-upgrade-test`.

### Phase 2 — Apply on live (2 min)
```bash
cd ~/ModBot
npm install discord.js@14.28.0 --no-audit --no-fund
npm ls discord.js @discordjs/builders @discordjs/rest           # 14.28.0 / 1.15.0 / 2.6.3
npm audit --omit=dev | tail -3                                    # discord/undici entries gone
node -p "require.resolve('discord.js')"                           # MUST be ~/ModBot/node_modules/...
```
Optionally in the same step, the §4.3 cleanup: remove the unused `discord-api-types` pin (or set it to `^0.38.50`) and re-run `npm install`.

### Phase 3 — The one-line code fix
`modbot.js:152`: `client.on('ready', …)` → `client.on('clientReady', …)`.
Commit separately (single logical change) so it can be reverted independently of the dependency bump.

### Phase 4 — Restart & verify (quiet window)
```bash
sudo systemctl restart modbot.service
sleep 8 && systemctl is-active modbot.service
tail -100 ~/modbot.log | grep -iE "error|deprecat|ready|init"
```
Then in Discord: one plain command (`/rng`), one admin command (`/list_role`), and one league interaction.

### Phase 5 — Rollback (if needed, ~2 min)
```bash
cd ~/ModBot
cp -a ~/backups/<date>/package.json ~/backups/<date>/package-lock.json .
npm ci --omit=dev
sudo systemctl restart modbot.service
```
`npm ci` from the saved lockfile restores 14.26.4 exactly — no guessing at versions.

### Phase 6 — Follow-up (not blocking this change)
1. Fix the shadow tree: declare `@discordjs/voice` properly in `package.json` (or remove `speak.js` if unused), then audit/remove `/home/bots/node_modules`.
2. Make `package.json` visible to git — it is gitignored, which is why this question had to be answered over SSH at all.
3. Consider `overrides: { "undici": "^6.30.0" }`.
4. Then, as separate work, adopt the features worth having: `fileTypes`, `appPermissions` guards, voice messages.

---

## 7. Success criteria
- `discord.js` 14.28.0, `@discordjs/builders` 1.15.0, `@discordjs/rest` 2.6.3, `undici` ≥ 6.29.1.
- All resolved from `~/ModBot/node_modules` (no shadow-tree resolution).
- `npm audit` no longer lists `discord.js`, `@discordjs/rest`, or `undici`.
- Service `active`, no new errors in `~/modbot.log` for 24 h, slash commands responsive.

---

## 8. Decisions I need from you

1. **Go / no-go** on the `discord.js` 14.28.0 bump (staging first, then live) — and explicitly: **skip `@discordjs/core`**.
2. **Quiet window** for the restart — the VSU voice-session tracking keeps live state, so a restart mid-session resets it.
3. **Include the §4.3 `discord-api-types` cleanup** in the same change, or keep the upgrade minimal?
4. **Include the `'ready'` → `'clientReady'` fix** now, or as a separate commit later? (It is required before v15 either way.)
5. Do you want any of the §3 features scheduled as follow-up work, and which?

## 9. Outcome — executed 2026-11-03

Approved and applied on the live tree (`~/ModBot`). Backup of the pre-upgrade `package.json` + `package-lock.json` is at `~/backups/2026-11-03-1144/`.

| | before | after |
|---|---|---|
| `discord.js` | 14.26.4 | **14.28.0** |
| `@discordjs/builders` | 1.14.1 | **1.15.0** |
| `@discordjs/rest` | 2.6.1 | **2.6.3** |
| `undici` | 6.24.1 (15 high advisories) | **6.29.1** (clean) |
| `npm audit` total | 31 (2 crit, 21 high, 8 mod) | **28** (2 crit, 20 high, 6 mod) |
| discord/undici findings | 3 flagged | **none** |
| `@discordjs/core` | not installed | **not installed** (intentionally skipped) |

- Staging rehearsal (full 204 MB copy at `~/ModBot-upgrade-test`) ran first and **caught a real deviation from the plan**: with the existing lockfile present, `undici` only moved to 6.26.0 — still inside the `<=6.29.0` advisory range, so the security goal would have been missed. Fixing it required tightening the existing `overrides.undici` from `^6.23.0` to `^6.29.1`. Re-proven in staging before touching live.
- Module load sweep (90 command/event/core files): **0 failures** on 14.26.4 (baseline), on the staged 14.28.0 tree, and on the live upgraded tree.
- `'ready'` → `'clientReady'` fixed at `modbot.js:152`; commit `1acc5036` is on `origin/master` and the server is at the same commit with a clean tracked tree.
- Service verified `active`, PID started **after** the install completed, `botInit` logged its scheduled-jobs list (proving the `clientReady` handler ran), 0 errors and 0 `ready`-deprecation warnings in the log since.
- Follow-ups from §6.5 (shadow `/home/bots/node_modules` tree, committing `package.json`, the unused `discord-api-types` pin) remain **open**.

**Two operational findings worth recording:**
1. The server's GitHub deploy key is **read-only** — `git push` from `~/ModBot` is rejected, so the repo's own `addGits` helper will always fail at its push step. Pushes must come from a write-capable clone.
2. The service restarted on its own at 11:46:44, 24 s after the code fix; a merge commit from an auto-pull also appeared. No cron entry, systemd timer, or webhook process could be found to explain it. It landed *after* the install, so the running process is on 14.28.0 — but the mechanism is unidentified.

### 9.1 `discord-api-types` — resolved

§4.3's stray pin was fixed rather than deleted: the declaration was aligned to the range every consumer actually asks for.

- All six consumers require `^0.38.x`: `discord.js ^0.38.50`, `@discordjs/builders ^0.38.50`, `@discordjs/rest ^0.38.50`, `@discordjs/formatters ^0.38.33`, `@discordjs/util ^0.38.33`, `@discordjs/ws ^0.38.1`.
- `package.json` moved from `^0.33.5` → **`^0.38.50`**; `npm install` then deduped the tree: **6 duplicate packages removed, 7 copies → 1** hoisted `0.38.57`.
- Verified: `ChannelType.GuildText` = 0, `ApplicationCommandOptionType.Attachment` = 11, `SlashCommandBuilder` attachment option round-trips `file_types: ["image",".pdf"]`, 90/90 modules still load, `npm audit` unchanged at 28 with `discord-api-types` clean.
- Because the tree now hoists a single copy, `require('discord-api-types/...')` from any depth resolves to the same enums `discord.js` uses — the mismatch risk in §4.3 is gone, and the dependency is still available if we ever need it directly.

**Note:** the `package.json` change is not in git (that file is `.gitignore`d), and the service was **not** restarted for this step — restarting requires the sudo password. The running process is unaffected (it had already resolved its modules at 11:46:44); the deduped tree is what any *future* start will load, and that exact load path was verified in a separate process.

## Sources
- [discord.js 14.26.5](https://github.com/discordjs/discord.js/releases/tag/14.26.5) · [14.27.0](https://github.com/discordjs/discord.js/releases/tag/14.27.0) · [14.28.0](https://github.com/discordjs/discord.js/releases/tag/14.28.0)
- [@discordjs/builders 1.15.0](https://github.com/discordjs/discord.js/releases/tag/%40discordjs%2Fbuilders%401.15.0) · [@discordjs/core 2.7.0](https://github.com/discordjs/discord.js/releases/tag/%40discordjs%2Fcore%402.7.0)
- [`BaseChannel#permissions` PR #11577](https://github.com/discordjs/discord.js/pull/11577) · [`fileTypes` PR #11580](https://github.com/discordjs/discord.js/pull/11580) · [voice messages PR #11493](https://github.com/discordjs/discord.js/pull/11493)
- undici advisories, e.g. [GHSA-p88m-4jfj-68fv](https://github.com/advisories/GHSA-p88m-4jfj-68fv), [GHSA-vxpw-j846-p89q](https://github.com/advisories/GHSA-vxpw-j846-p89q)
