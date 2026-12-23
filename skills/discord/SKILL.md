---
name: discord
description: Emulated Discord API (REST + Gateway WebSocket) for local development and testing. Use when the user needs to run or test Discord bots and apps locally, emulate guilds/channels/messages/members/roles, test slash commands and message components (interactions), Discord OAuth2, or webhooks, without hitting the real Discord API. Triggers include "Discord API", "emulate Discord", "mock Discord", "discord.js", "discord.py", "Discord bot", "slash commands", "Discord interactions", "Discord gateway", "test Discord OAuth", or any task requiring a local Discord API.
allowed-tools: Bash(npx emulate:*), Bash(curl:*)
---

# Discord API Emulator

Fully stateful Discord API emulation: a REST API under `/api/v10` plus a real Gateway
WebSocket on the same port, so real clients like discord.js and discord.py connect and run
against it. Nearly every documented REST endpoint is implemented, and responses are checked against
Discord's published OpenAPI spec.

REST mutations dispatch the matching Gateway events to connected bots, filtered by intents and
guild membership; message content is gated by the `MESSAGE_CONTENT` intent exactly as real
Discord does.

Coverage:
- Users, guilds (roles; members, including single-role add/remove, search and nick; emojis,
  preview, widget, welcome screen, onboarding, integrations, vanity URL, prune, audit log).
- Channels (permission overwrites, computed permissions, hidden channels, typing, pins via the current `/messages/pins` API),
  messages (edit, delete, bulk delete, crosspost, reactions, polls), threads (create, active
  and archived listings, members), invites, bans (and bulk-ban).
- OAuth2 (authorize UI, code + client-credentials token exchange, `@me`, connections).
- Gateway WebSocket: `HELLO`/`IDENTIFY`/`HEARTBEAT`/`READY`, `RESUME` with a replay buffer,
  `REQUEST_GUILD_MEMBERS`, JSON **and ETF** encodings, `zlib-stream` compression, and voice
  signaling (`VOICE_STATE_UPDATE` + `VOICE_SERVER_UPDATE` from op 4).
- Interactions over both the Gateway (`INTERACTION_CREATE`) and the Ed25519-signed HTTP
  endpoint: slash commands, buttons, select menus, modals, autocomplete, ephemeral replies,
  followups, and application-command permissions.
- Application commands + permissions, application emojis, webhooks (incl. GitHub/Slack compat),
  stage instances, scheduled events, auto-moderation, stickers + sticker-packs, soundboard,
  guild templates, role connections, voice states, monetization (entitlements/SKUs/
  subscriptions), Social SDK lobbies, and an inspector.
- Real per-route + global **rate limiting** with Discord-shaped `X-RateLimit-*` headers and
  429/`Retry-After` responses (generous by default; tunable via `setRateLimitConfig`).

Voice is emulated end to end: the gateway Voice State Update (op 4) produces `VOICE_STATE_UPDATE`
+ `VOICE_SERVER_UPDATE`, the REST voice-state endpoints work, the voice gateway WebSocket
(advertised at `/voice`) completes the Identify → Ready → Select Protocol → Session Description
→ Heartbeat handshake, and the UDP media socket answers IP discovery, receives the RTP/Opus
audio a bot streams, and **relays it to the other participants in the same guild's voice** (by
SSRC). Two bots joined to the same voice channel can exchange audio end to end.

## Start

```bash
# Discord only
npx emulate --service discord

# Default port (when run alone): http://localhost:4000. With every service running: 4018
# REST base:  http://localhost:4000/api/v10
# Gateway:    ws://localhost:4000/  (advertised by GET /api/v10/gateway/bot)
```

## Auth

Pass a bot token as `Authorization: Bot <token>` (OAuth bearer tokens use `Authorization:
Bearer <token>`). A `test_bot_token` Bot token is seeded by default, mapped to the seeded
application's bot user. The Gateway `IDENTIFY` validates the same bot tokens.

```bash
curl http://localhost:4000/api/v10/users/@me -H "Authorization: Bot test_bot_token"
```

## Pointing your bot at the emulator

discord.js: override the REST base URL and let it read the Gateway URL from `GET /gateway/bot`.

```js
import { Client, GatewayIntentBits } from "discord.js";
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  rest: { api: "http://localhost:4000/api" },
});
client.on("ready", () => console.log("ready as", client.user.tag));
client.on("messageCreate", (m) => console.log("message:", m.content));
await client.login("test_bot_token");
```

discord.py: override the REST base and the (otherwise hardcoded) gateway host. discord.py
connects with `compress=zlib-stream` by default, which the emulator supports.

```python
import yarl, discord

PORT = 4000
discord.http.Route.BASE = f"http://localhost:{PORT}/api/v10"
discord.gateway.DiscordWebSocket.DEFAULT_GATEWAY = yarl.URL(f"ws://localhost:{PORT}/")

intents = discord.Intents.default()
intents.message_content = True
client = discord.Client(intents=intents)

@client.event
async def on_ready():
    print("ready as", client.user)

client.run("test_bot_token")
```

## Seed config

```yaml
discord:
  application:
    name: My Discord App
    bot_token: test_bot_token
    bot_username: my-bot
    # public_key / private_key (Ed25519) are auto-generated if omitted
    interactions_endpoint_url: http://localhost:3000/api/interactions
  oauth_apps:
    - client_id: my-client-id
      client_secret: example_client_secret
      name: My Discord App
      redirect_uris:
        - http://localhost:3000/api/auth/callback/discord
      scopes: [identify, email, guilds]
  users:
    - username: alice
      global_name: Alice
      email: alice@example.com
  guilds:
    - name: My Server
      owner: alice
      roles:
        - name: Admin
          permissions: "8"
      channels:
        - name: general
          type: 0
        - name: voice
          type: 2
      members: [alice]
  application_commands:
    - name: ping
      description: Replies with pong
  # Optional strictness flags (all default off, so the emulator is lenient by default):
  enforce_permissions: false           # return 403 Missing Permissions (50013) when the bot lacks them
  validate_interactions_endpoint: false # PING/PONG-verify an interactions_endpoint_url when it is set
  strict_scopes: false                  # enforce OAuth2 scopes on bearer endpoints
```

Strictness flags let you exercise a bot's error handling: with `enforce_permissions`,
permission-gated actions (send message, manage roles/channels/webhooks/emojis, edit members,
delete others' messages, pin, kick, ban) return `403 { code: 50013 }` unless the bot's roles
grant them (guild owners and Administrator bypass). Rate limits can likewise be tightened at runtime via `setRateLimitConfig(store, …)`
to drive a bot into `429`s.

## REST endpoints (under `/api/v10`)

- Users: `GET/PATCH /users/@me`, `GET /users/:id`, `GET /users/@me/guilds`, `POST /users/@me/channels`
- Guilds: `GET/POST/PATCH/DELETE /guilds/:id`; roles, members, emojis subroutes
- Channels: `GET/POST /guilds/:id/channels`, `GET/PATCH/DELETE /channels/:id`, `POST /channels/:id/typing`
- Messages: `GET/POST /channels/:id/messages`, `GET/PATCH/DELETE /channels/:id/messages/:mid`, `bulk-delete`
- Reactions: `PUT/DELETE .../reactions/:emoji/@me`, list/remove-all
- Application commands: `GET/POST/PATCH/DELETE/PUT /applications/:appId/commands` and guild variants
- Interactions: `POST /interactions/:id/:token/callback`, followups + `@original` via `/webhooks/:appId/:token`
- Webhooks: `POST /channels/:id/webhooks`, manage, and execute `POST /webhooks/:id/:token` (`?wait=true`)
- OAuth2: `GET /oauth2/authorize`, `POST /api/oauth2/token`, `GET /api/v10/oauth2/@me`
- Gateway bootstrap: `GET /api/v10/gateway`, `GET /api/v10/gateway/bot`

## Gateway events

REST writes dispatch the matching Gateway events to connected bots: `READY`, `GUILD_CREATE`,
`GUILD_UPDATE/DELETE`, `CHANNEL_*`, `MESSAGE_*`, `MESSAGE_REACTION_*`, `GUILD_MEMBER_*`,
`GUILD_ROLE_*`, `TYPING_START`, and `INTERACTION_CREATE`. Events are filtered by the
connection's intents and guild membership.

## Channels a bot cannot view

A bot receives channels it cannot view in the obfuscated form Discord uses: the name is `___hidden___`, the flags are `1 << 17`, and the only overwrite denies `VIEW_CHANNEL` to `@everyone`. It gets no messages, reactions, typing or thread events from them, and `GET /guilds/:id/channels` leaves them out. When an overwrite or role change gives the bot access, it receives a full `CHANNEL_UPDATE`. Set up private channels with `PUT /channels/:id/permissions/:overwriteId`. With `enforce_permissions`, REST calls under a channel the caller cannot view also return `403` with code `50001`.

## Triggering interactions in tests

There is no real Discord client to click a button, so a control endpoint simulates a user
triggering an interaction (slash command, button, select, modal). It routes the interaction
over the Gateway and/or the configured HTTP interactions endpoint:

```bash
curl -X POST http://localhost:4000/__emulate/interactions \
  -H "Authorization: Bot test_bot_token" -H "Content-Type: application/json" \
  -d '{"type":2,"commandName":"ping"}'
```

## Acting as other people

To act as several people, seed a token for each one. Every REST call made with a person's token (posting, editing, reacting, opening a thread) is theirs, and bots see them as a human author. Put them in a server through `guilds[].members`, or later with `PUT /guilds/:id/members/:userId`.

```yaml
discord:
  users:
    - username: ana
  tokens:
    - token: ana_token
      user: ana
```

`POST /__emulate/messages` with `channel_id`, `author_id` and `content` posts as any user without a token.

## Testing reconnects

`POST /__emulate/gateway` breaks a bot's connection on purpose. Every field is optional and applies to the calling bot's own connections:

- `disconnect: true` closes them. The bot reconnects as it would after a network drop.
- `resume: false`, sent with `disconnect`, refuses the next `RESUME`, so the bot has to start a new session and misses what happened in between. By default the resume succeeds and replays it.
- `hold: true` leaves the bot's `IDENTIFY` and `RESUME` unanswered until you send `hold: false`. Post messages in between to put them reliably inside the gap.
- `mute: true` stops events on the current connection while heartbeats are still answered, so the bot looks connected but hears nothing. `mute: false` restores them, and a reconnect clears it.

The response is `{ "connected": 1, "waiting": 0 }`: how many sessions are live, and how many handshakes are being held. Send `{}` to read it without changing anything.

```bash
# Drop the bot, post while it is away, then let it back in with a new session
curl -X POST http://localhost:4000/__emulate/gateway \
  -H "Authorization: Bot test_bot_token" -H "Content-Type: application/json" \
  -d '{"disconnect":true,"resume":false,"hold":true}'

curl -X POST http://localhost:4000/__emulate/gateway \
  -H "Authorization: Bot test_bot_token" -H "Content-Type: application/json" \
  -d '{"hold":false}'
```

## Current limits

The emulator targets behavioral parity with the documented REST + Gateway contract: object
shapes, enums/flags, validation and error codes, permission-gated responses, state
transitions, and event dispatch. JSON **and ETF** encodings are supported, as are
`zlib-stream` and `zstd-stream` transport compression. Voice state/signaling, threads,
stickers, soundboard, scheduled events, invites, audit logs, polls, monetization,
gateway resume with a replay buffer, opt-in permission enforcement (403/50013), and
per-route + global rate limiting with `X-RateLimit-*` headers are all implemented.

A few cloud-only behaviors are emulated in shape but cannot be bit-identical to Discord's
production service: exact rate-limit wall-clock timing, voice payload encryption / DAVE
end-to-end encryption, and multi-process sharding coordination (the emulator always
presents a single shard).
