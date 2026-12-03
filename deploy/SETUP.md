# Setting up a host

A Linux box (systemd, tmux ≥ 3.2, Node ≥ 20) with two OS users:

| User | Runs | Holds |
|---|---|---|
| `cc-spawner` | the daemon (`cc-spawner.service`) | the spawner bot's zuliprc, the bot owner's zuliprc, the registry |
| `cc-agents` | every hand (`cc-agents-tmux.service`) | the hands' bot keys, the shared model credentials, transcripts |

`cc-spawner` may act as `cc-agents` through sudo; `cc-agents` gets no sudo and no `docker`
group. The owner's API key never reaches a hand.

## 1. Users and sudo

```sh
useradd -m -s /bin/bash cc-spawner
useradd -m -s /bin/bash cc-agents
chmod 0700 /home/cc-spawner
install -m 0440 deploy/sudoers-cc-spawner /etc/sudoers.d/cc-spawner && visudo -cf /etc/sudoers.d/cc-spawner
```

`closefrom_override` lets the spawner run `sudo -C 4` for agy hands: sudo then keeps
fd 3 open, the pipe on which the launch reports the process agy will run as. Without
it sudo refuses `-C` and no agy hand starts (the spawn says why); Claude and Codex
hands do not use it.

## 2. Software for the hands (as `cc-agents`)

- Claude Code (`claude`), signed in or pointed at your model endpoint (step 4).
- [bun](https://bun.sh) — the bridge plugin runs on it.
- The MCPL bridge plugin:
  ```sh
  git clone https://github.com/anima-research/mcpl-cc-bridge ~/mcpl-cc-bridge
  (cd ~/mcpl-cc-bridge/plugins/mcpl-bridge && bun install)
  claude plugin marketplace add ~/mcpl-cc-bridge
  claude plugin install mcpl-bridge@mcpl-bridge-dev --scope user
  ```
- [zulip_mcp](https://github.com/antra-tess/zulip_mcp), built (`npm ci && npm run build`); point
  `zulipMcp` at its `build/index.js`.
- The legacy working directory (`projectDir`), e.g. `mkdir ~/workspace`. New hands use
  empty `<workRoot>/<short-name>` directories (default root: `<projectDir>/hands`),
  auto-trusted by the spawner. Keep `handsDir` separate from `workRoot`.
- **One-time consents a person gives** (the spawner refuses to click these for you): run
  `cd ~/workspace && claude --dangerously-skip-permissions` once, accept the bypass-permissions
  warning and trust the legacy folder, then exit. New workspace trust is automatic;
  bypass-permissions consent remains manual.

## 3. The tmux server and the daemon

```sh
# as root
install -m 0644 deploy/cc-agents-tmux.service deploy/cc-spawner.service /etc/systemd/system/
git clone <this repo> /opt/zulip-cc-spawner && (cd /opt/zulip-cc-spawner && npm ci && npm run build)
systemctl daemon-reload
systemctl enable --now cc-agents-tmux.service
```

Adjust `PATH` in `cc-agents-tmux.service` to where `claude`, `bun` and `node` live for `cc-agents`.

## 4. Model credentials for the hands

Every hand sources `agentsEnvFile` before starting `claude`. Render it with whatever secret
manager you use, readable by `cc-agents` and nobody else who runs untrusted code:

```sh
# /etc/cc-agents/agents.env   (root:cc-agents, 0640; /etc/cc-agents 0750 root:cc-agents)
PATH=/home/cc-agents/.local/bin:/usr/local/bin:/usr/bin:/bin   # wherever claude, bun, node live
ANTHROPIC_BASE_URL=https://your-model-endpoint.example
ANTHROPIC_API_KEY=...
```

Set `PATH` here: hands start with the environment of the `sudo` that created their tmux
session (its `secure_path`), and the bridge plugin needs `bun` on it.

If `claude` asks "Do you want to use this API key?" at startup, the spawner answers Yes. For
per-hand attribution on a gateway, set `attributionHeaders` in the config
(`{"x-origin": "cc-spawner", "x-hand": "{hand}", "x-by": "{spawnedBy}"}`); they are sent as
`ANTHROPIC_CUSTOM_HEADERS`.

## 5. Zulip

1. **Bot owner**: a *human* account allowed to create bots (Zulip's "who can create bots"
   setting). The spawner creates one generic bot per hand under it, reads the bots' keys back
   and subscribes them to their home stream. Zulip lets a bot post to any stream its owner is
   subscribed to — use a dedicated account that is in few or no private streams. Its zuliprc →
   `adminRc` (owned by `cc-spawner`, 0600).
2. **Spawner bot**: a generic bot owned by the same account. Create it (or, on a rerun, find
   it) and write its zuliprc → `spawnerRc`:
   ```sh
   node dist/src/setup-bot.js --owner owner.zuliprc --out spawner.zuliprc \
     [--name "CC Spawner"] [--short cc-spawner] [--subscribe <stream>]…
   ```
   The spawner hears only streams its bot is subscribed to; add it to more streams in Zulip
   at any time.
3. Config: copy `deploy/config.example.json` to `~cc-spawner/.cc-spawner/config.json` and fill in
   `allowedStreams` (stream names, or `["*"]` for every stream the spawner bot is in),
   `allowedUsers` (Zulip user ids) and/or `allowedGroups` (user-group ids; system groups such as
   administrators work), and optionally `allowedResidents` (bot user ids of agents allowed to
   summon hands; `["*"]` for every bot — the spawner's own hands are always refused). Empty lists
   deny everyone. A hand can only be spawned in a stream the bot
   owner may add bots to (for a private stream: one the owner is in).

```sh
systemctl enable --now cc-spawner.service
journalctl -u cc-spawner -f
```

## Control policy / upgrading PR #8

`creatorOnlyControls` defaults to `false`: allowed spawner callers can rename, switch
models live, answer model menus, send raw keys, answer permission prompts, and revive
with a different model or home topic/stream.
Set it to `true` to restrict these to the hand's creator or configured owner.
`ownerUserId` has **no default**: omit it or use `null` for no owner; user 9 has no
implicit powers. To preserve the earlier PR #8 restrictions, explicitly configure
both `creatorOnlyControls: true` and the intended positive `ownerUserId`.
Upgrade note: rename/model now follow this flag too; enable strict mode to retain
creator/owner-only controls (subject to the adopted-hand exception below).
All callers, including the owner, remain subject to command allow-lists.

Adopted hands with no recorded `spawnedBy` keep that unknown authorship. If no owner
is configured, all these controls (including rename/model) remain collaborative even
with the flag enabled. With a configured owner and strict mode, only that owner has
those restricted controls. Revival never makes the caller the creator.
Unchanged model/effort revival no longer modernizes legacy bot names; actual display
renames preserve the previous full name as an alias.

## Checks

- Restart the daemon while a hand runs (`systemctl restart cc-spawner`): the hand must survive.
- `@**CC Spawner** spawn sonnet-5-5 name=smoke` in an allowed stream: the hand should post within
  a minute; if it stays silent for 10 minutes the spawner says so — `peek smoke` shows its screen.


For legacy cleanup, set `adminUserIds` to the positive numeric Zulip IDs of
authorized operators (look up their numeric IDs; do not use display names). The example's `[]` disables force-legacy. Omit the
field to retain the legacy `ownerUserId` fallback; an explicit list replaces it.
Admins still need normal caller/stream authorization and gain no other owner
powers. This is independent of the API credential file `adminRc`.
