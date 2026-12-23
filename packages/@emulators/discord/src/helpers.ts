import type {
  APIUser,
  UserFlags,
  UserPremiumType,
  APIRole,
  APIGuildMember,
  APIEmoji,
  APIApplicationCommand,
  APIStageInstance,
  APIVoiceState,
  APIChannel,
  APIMessage,
  APIPoll,
  APIGuild,
  APIGuildScheduledEvent,
} from "discord-api-types/v10";
import { type Context, type AppEnv, type ContentfulStatusCode, type Store } from "@emulators/core";
import { getDiscordStore, type DiscordStore } from "./store.js";
import {
  canViewChannel,
  computePermissions,
  computeGuildPermissions,
  hasPermission,
  PermissionFlags,
} from "./permissions.js";
import { ChannelType, ComponentType, isThreadType, isVoiceType, isForumType } from "./constants.js";
import { Intents } from "./gateway/intents.js";
import type { DiscordEventBus } from "./gateway/dispatcher.js";
import type {
  DiscordUser,
  DiscordRole,
  DiscordGuildMember,
  DiscordChannel,
  DiscordMessage,
  DiscordEmoji,
  DiscordGuild,
  DiscordApplication,
  DiscordApplicationCommand,
  DiscordTokenType,
  DiscordVoiceState,
  DiscordStageInstance,
  DiscordScheduledEvent,
  DiscordSticker,
  DiscordSoundboardSound,
} from "./entities.js";

// ---------------------------------------------------------------------------
// Snowflakes
// ---------------------------------------------------------------------------

const DISCORD_EPOCH = 1420070400000n;
let increment = 0n;

/** Generate a Discord-plausible snowflake id (as a decimal string). */
export function snowflake(date: number = Date.now()): string {
  const ts = (BigInt(date) - DISCORD_EPOCH) << 22n;
  const inc = increment++ & 0xfffn;
  return (ts | inc).toString();
}

/** Extract the millisecond timestamp encoded in a snowflake. */
export function snowflakeTimestamp(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

// ---------------------------------------------------------------------------
// Gateway URL
// ---------------------------------------------------------------------------

/** Derive the same-host WebSocket URL the bot should connect to from the REST base URL. */
export function gatewayUrlFromBaseUrl(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    const proto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${u.host}/`;
  } catch {
    return "ws://localhost/";
  }
}

// ---------------------------------------------------------------------------
// Errors (Discord envelope: { message, code })
// ---------------------------------------------------------------------------

export function discordError(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  message: string,
  code = 0,
  extra?: Record<string, unknown>,
): Response {
  return c.json({ message, code, ...(extra ?? {}) }, status);
}

export const unauthorized = (c: Context<AppEnv>): Response => discordError(c, 401, "401: Unauthorized", 0);
export const forbidden = (c: Context<AppEnv>): Response => discordError(c, 403, "Missing Access", 50001);
export const notFound = (c: Context<AppEnv>): Response => discordError(c, 404, "404: Not Found", 0);

// Resource-specific 404s (Discord JSON error codes) so clients can branch on the cause.
export const unknownGuild = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Guild", 10004);
export const unknownChannel = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Channel", 10003);
export const unknownMember = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Member", 10007);
export const unknownRole = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Role", 10011);
export const unknownMessage = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Message", 10008);
export const unknownUser = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown User", 10013);
export const unknownBan = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Ban", 10026);
export const unknownInvite = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Invite", 10006);
export const unknownEmoji = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Emoji", 10014);
export const unknownWebhook = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Webhook", 10015);
export const invalidWebhookToken = (c: Context<AppEnv>): Response =>
  discordError(c, 401, "Invalid Webhook Token", 50027);

/** Interaction tokens are valid for 15 minutes. */
export const interactionExpired = (interaction: { expires_at: string }): boolean =>
  new Date(interaction.expires_at).getTime() < Date.now();
export const unknownIntegration = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Integration", 10063);
export const unknownStageInstance = (c: Context<AppEnv>): Response =>
  discordError(c, 404, "Unknown Stage Instance", 10067);
export const unknownSku = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown SKU", 10027);
export const unknownEntitlement = (c: Context<AppEnv>): Response => discordError(c, 404, "Unknown Entitlement", 10029);
export const unknownScheduledEvent = (c: Context<AppEnv>): Response =>
  discordError(c, 404, "Unknown Guild Scheduled Event", 10070);

/**
 * Build a Discord "Invalid Form Body" (50035) error with a field-error tree. `errors` maps a
 * dotted field path to a human message; Discord nests these under `_errors` arrays, which is what
 * discord.js and other clients parse to surface per-field validation failures.
 */
export function invalidFormBody(c: Context<AppEnv>, errors: Record<string, string>): Response {
  const tree: Record<string, unknown> = {};
  for (const [path, message] of Object.entries(errors)) {
    const parts = path.split(".");
    let node = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      node[parts[i]] = (node[parts[i]] as Record<string, unknown>) ?? {};
      node = node[parts[i]] as Record<string, unknown>;
    }
    const leaf = parts[parts.length - 1];
    node[leaf] = { _errors: [{ code: "BASE_TYPE_BAD_LENGTH", message }] };
  }
  return discordError(c, 400, "Invalid Form Body", 50035, { errors: tree });
}

// ---------------------------------------------------------------------------
// Permission enforcement (opt-in)
// ---------------------------------------------------------------------------

/** Whether permission checks are enforced (off by default; enable via seed `enforce_permissions`). */
export function permissionsEnforced(store: Store): boolean {
  return store.getData<boolean>("discord.enforce_permissions") === true;
}

/**
 * When enforcement is enabled, verify the acting bot holds `flag` (channel-scoped if a
 * channelId is given, otherwise guild-scoped) and return a 403 "Missing Permissions" (50013)
 * if not. Returns null (proceed) when enforcement is off or the permission is held — so it is
 * a no-op by default and every existing caller stays lenient.
 */
export function requirePermission(
  c: Context<AppEnv>,
  store: Store,
  userSnowflake: string | undefined,
  flag: bigint,
  scope: { channelId?: string; guildId?: string },
): Response | null {
  if (!permissionsEnforced(store)) return null;
  if (!userSnowflake) return discordError(c, 403, "Missing Permissions", 50013);
  const ds = getDiscordStore(store);
  const perms = scope.channelId
    ? computePermissions(ds, userSnowflake, scope.channelId)
    : computeGuildPermissions(ds, userSnowflake, scope.guildId ?? "");
  if (hasPermission(perms, flag)) return null;
  return discordError(c, 403, "Missing Permissions", 50013);
}

/** Guild expressions (emojis and stickers) need either the create or the manage permission. */
export function requireExpressionPermission(
  c: Context<AppEnv>,
  store: Store,
  userSnowflake: string | undefined,
  guildId: string,
): Response | null {
  return (
    requirePermission(c, store, userSnowflake, PermissionFlags.CreateGuildExpressions, { guildId }) &&
    requirePermission(c, store, userSnowflake, PermissionFlags.ManageGuildExpressions, { guildId })
  );
}

// ---------------------------------------------------------------------------
// Multipart-aware body parsing (file uploads)
// ---------------------------------------------------------------------------

export interface ParsedMessageBody {
  body: Record<string, unknown>;
  attachments: Array<Record<string, unknown>>;
}

/**
 * Read a message-create body that may be plain JSON or `multipart/form-data`. For multipart,
 * the JSON payload is taken from the `payload_json` part and each `files[n]`/`file` part is
 * turned into a synthesized attachment object (the emulator does not persist the bytes, but
 * surfaces a faithful attachment object so clients that send files get a real attachment back).
 */
export async function parseMessageBody(
  c: Context<AppEnv>,
  baseUrl: string,
  channelId: string,
): Promise<ParsedMessageBody> {
  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return { body, attachments: [] };
  }
  const form = await c.req.raw.formData();
  let body: Record<string, unknown> = {};
  const payloadJson = form.get("payload_json");
  if (typeof payloadJson === "string") {
    try {
      body = JSON.parse(payloadJson) as Record<string, unknown>;
    } catch {
      body = {};
    }
  }
  // The client may pass attachment metadata (id -> filename/description) in payload_json.
  const meta = new Map<string, Record<string, unknown>>();
  // Interaction callbacks nest it under `data`, and forum posts under `message`.
  const metaSource = [body, body.data, body.message].find((part) =>
    Array.isArray((part as { attachments?: unknown } | null | undefined)?.attachments),
  ) as { attachments: Array<Record<string, unknown>> } | undefined;
  for (const a of metaSource?.attachments ?? []) {
    if (a && a.id != null) meta.set(String(a.id), a);
  }
  const attachments: Array<Record<string, unknown>> = [];
  let idx = 0;
  for (const [key, value] of form.entries()) {
    if (key !== "file" && !key.startsWith("files[")) continue;
    const file = value as { name?: string; size?: number; type?: string };
    const id = key.startsWith("files[") ? key.slice(6, -1) : String(idx);
    const m = meta.get(id) ?? {};
    const filename = (m.filename as string | undefined) ?? file.name ?? `file_${idx}`;
    attachments.push({
      id: snowflake(),
      filename,
      size: file.size ?? 0,
      url: `${baseUrl}/attachments/${channelId}/${snowflake()}/${encodeURIComponent(filename)}`,
      proxy_url: `${baseUrl}/attachments/${channelId}/${snowflake()}/${encodeURIComponent(filename)}`,
      content_type: file.type || "application/octet-stream",
      ...(m.description !== undefined ? { description: m.description } : {}),
    });
    idx++;
  }
  return { body, attachments };
}

/**
 * The attachments a message has after an edit: the ones the request's `attachments` list keeps (all of
 * them when it has no list) plus the newly uploaded ones. Undefined when the edit leaves them alone.
 */
export function attachmentsAfterEdit(
  current: unknown[],
  body: Record<string, unknown>,
  uploaded: Array<Record<string, unknown>>,
): unknown[] | undefined {
  if (!Array.isArray(body.attachments)) return uploaded.length > 0 ? [...current, ...uploaded] : undefined;
  const requested = new Map(
    (body.attachments as Array<{ id?: unknown; description?: string | null } | null>).map((a) => [String(a?.id), a]),
  );
  const kept = (current as Array<{ id?: unknown; description?: string }>)
    .filter((a) => requested.has(String(a.id)))
    .map((a) => {
      const description = requested.get(String(a.id))?.description;
      return description === undefined ? a : { ...a, description: description ?? undefined };
    });
  return [...kept, ...uploaded];
}

// ---------------------------------------------------------------------------
// Auth (Bot <token> and Bearer <token>)
// ---------------------------------------------------------------------------

export interface DiscordAuth {
  token: string;
  scheme: "Bot" | "Bearer" | null;
  type: DiscordTokenType;
  user: DiscordUser | null;
  application: DiscordApplication | null;
  scopes: string[];
}

/** Resolve the caller's auth from the Authorization header against seeded/issued tokens. */
export function getAuth(c: Context<AppEnv>, store: Store): DiscordAuth | null {
  const header = c.req.header("authorization") ?? c.req.header("Authorization");
  if (!header) return null;
  const match = /^(Bot|Bearer)\s+(.+)$/i.exec(header.trim());
  let token: string;
  let scheme: "Bot" | "Bearer" | null = null;
  if (match) {
    scheme = (match[1][0].toUpperCase() + match[1].slice(1).toLowerCase()) as "Bot" | "Bearer";
    token = match[2].trim();
  } else {
    token = header.trim();
  }
  const ds = getDiscordStore(store);
  const rec = ds.tokens.findOneBy("token", token);
  if (!rec) return null;
  const user = rec.user_snowflake ? (ds.users.findOneBy("snowflake", rec.user_snowflake) ?? null) : null;
  const application = rec.application_snowflake
    ? (ds.applications.findOneBy("snowflake", rec.application_snowflake) ?? null)
    : null;
  return { token, scheme, type: rec.type, user, application, scopes: rec.scopes };
}

/** Resolve the bot user implied by a Bot token (or the single seeded application's bot). */
export function resolveBotUser(ds: DiscordStore, auth: DiscordAuth | null): DiscordUser | null {
  if (auth?.user) return auth.user;
  const app = ds.applications.all()[0];
  if (app) return ds.users.findOneBy("snowflake", app.bot_user_snowflake) ?? null;
  return null;
}

// ---------------------------------------------------------------------------
// Composition guards / lookups (collapse the repeated per-handler prologue)
// ---------------------------------------------------------------------------

/**
 * The bot-auth guard every mutating handler opens with. Returns the resolved auth + store on
 * success, or a 401 Response to return directly. Usage:
 *   const g = requireBot(c, store); if (g instanceof Response) return g; const { auth, ds } = g;
 */
export function requireBot(c: Context<AppEnv>, store: Store): { auth: DiscordAuth; ds: DiscordStore } | Response {
  const auth = getAuth(c, store);
  if (!auth || auth.type !== "bot") return unauthorized(c);
  return { auth, ds: getDiscordStore(store) };
}

/** Like requireBot but for endpoints that accept any authenticated user (bot or bearer). */
export function requireUser(c: Context<AppEnv>, store: Store): { auth: DiscordAuth; ds: DiscordStore } | Response {
  const auth = getAuth(c, store);
  if (!auth || !auth.user) return unauthorized(c);
  return { auth, ds: getDiscordStore(store) };
}

/**
 * Enforce an OAuth2 scope when `strict_scopes` is enabled. Bot tokens bypass. Returns a
 * 403/50026 Response when the scope is missing, or null to proceed.
 */
export function requireScope(c: Context<AppEnv>, store: Store, auth: DiscordAuth, scope: string): Response | null {
  if (store.getData<boolean>("discord.strict_scopes") !== true) return null;
  if (auth.type === "bot") return null;
  if (auth.scopes.includes(scope)) return null;
  return discordError(c, 403, "Missing required OAuth2 scope", 50026);
}

/** Parse a JSON body leniently (empty object on absent/invalid), narrowed to a partial T. */
export async function readBody<T extends object = Record<string, unknown>>(c: Context<AppEnv>): Promise<Partial<T>> {
  return (await c.req.json().catch(() => ({}))) as Partial<T>;
}

/** Resolve a guild member by (guild, user) — the composite lookup the store cannot index. */
export function getGuildMember(
  ds: DiscordStore,
  guildSnowflake: string,
  userSnowflake: string,
): DiscordGuildMember | undefined {
  return ds.members.findBy("guild_snowflake", guildSnowflake).find((m) => m.user_snowflake === userSnowflake);
}

/**
 * Take a user out of a guild (leave, kick, ban or prune) and announce it. The removed user, when it is a
 * connected bot, is told with a GUILD_DELETE and gets no more of the guild's events.
 */
export function removeGuildMember(ds: DiscordStore, bus: DiscordEventBus, guildId: string, userId: string): void {
  const member = getGuildMember(ds, guildId, userId);
  if (!member) return;
  ds.members.delete(member.id);
  const guild = ds.guilds.findOneBy("snowflake", guildId);
  if (guild) {
    ds.guilds.update(guild.id, { member_snowflakes: guild.member_snowflakes.filter((s) => s !== userId) });
  }
  const user = ds.users.findOneBy("snowflake", userId);
  bus.publish({
    t: "GUILD_MEMBER_REMOVE",
    guildId,
    requiredIntents: Intents.GuildMembers,
    d: { guild_id: guildId, user: user ? toAPIUser(user) : { id: userId } },
  });
  bus.publish({
    t: "GUILD_DELETE",
    guildId,
    requiredIntents: 0,
    targetUserId: userId,
    d: { id: guildId, unavailable: false },
  });
}

export interface Pagination {
  limit: number;
  before?: string;
  after?: string;
}

/** Parse the standard before/after/limit query params with a clamped limit (documented ranges start at 1). */
export function parsePagination(c: Context<AppEnv>, opts: { defaultLimit: number; maxLimit: number }): Pagination {
  const raw = c.req.query("limit");
  const limit =
    raw !== undefined ? Math.max(1, Math.min(opts.maxLimit, Number(raw) || opts.defaultLimit)) : opts.defaultLimit;
  return { limit, before: c.req.query("before"), after: c.req.query("after") };
}

/**
 * Page a list by snowflake id using BigInt comparison (never string comparison, which mis-orders
 * snowflakes of different lengths). Rows are returned in ascending id order (Discord's order for
 * these endpoints): `after` yields the lowest ids above the cursor, `before` the highest ids below
 * it (the page immediately preceding the cursor), each sliced to `limit`.
 */
export function sliceBySnowflake<T>(rows: T[], idOf: (row: T) => string, page: Pagination): T[] {
  const sorted = [...rows].sort((a, b) => (BigInt(idOf(a)) < BigInt(idOf(b)) ? -1 : 1));
  if (page.after) {
    return sorted.filter((r) => BigInt(idOf(r)) > BigInt(page.after!)).slice(0, page.limit);
  }
  if (page.before) {
    const below = sorted.filter((r) => BigInt(idOf(r)) < BigInt(page.before!));
    return below.slice(Math.max(0, below.length - page.limit));
  }
  return sorted.slice(0, page.limit);
}

/** Load a guild by snowflake or return the canonical 10004 Response. */
export function requireGuild(c: Context<AppEnv>, ds: DiscordStore, id: string): DiscordGuild | Response {
  return ds.guilds.findOneBy("snowflake", id) ?? unknownGuild(c);
}

/** Load a channel by snowflake or return the canonical 10003 Response. */
export function requireChannel(c: Context<AppEnv>, ds: DiscordStore, id: string): DiscordChannel | Response {
  return ds.channels.findOneBy("snowflake", id) ?? unknownChannel(c);
}

/** Load a message in a specific channel or return the canonical 10008 Response. Ephemeral replies exist only for their interaction. */
export function requireMessage(
  c: Context<AppEnv>,
  ds: DiscordStore,
  channelId: string,
  id: string,
): DiscordMessage | Response {
  const m = ds.messages.findOneBy("snowflake", id);
  return m && m.channel_snowflake === channelId && !isEphemeral(m.flags) ? m : unknownMessage(c);
}

// ---------------------------------------------------------------------------
// Message flags
// ---------------------------------------------------------------------------

export const MessageFlags = {
  /** This message has been published to subscribed channels (Crossposted). */
  Crossposted: 1 << 0,
  /** This message originated from a now-deleted crosspost source. */
  IsCrosspost: 1 << 1,
  /** Do not include any embeds when serializing this message. */
  SuppressEmbeds: 1 << 2,
  /** The source message for this crosspost has been deleted. */
  SourceMessageDeleted: 1 << 3,
  /** This message came from the urgent message system. */
  Urgent: 1 << 4,
  /** This message has an associated thread. */
  HasThread: 1 << 5,
  /** Only the user that triggered the interaction can see the message. */
  Ephemeral: 1 << 6, // 64
  /** This message is an interaction-response loading state ("thinking"). */
  Loading: 1 << 7,
  /** This message failed to mention some roles and add their members to the thread. */
  FailedToMentionSomeRolesInThread: 1 << 8,
  /** This message will not trigger push and desktop notifications. */
  SuppressNotifications: 1 << 12,
  /** This message is a voice message. */
  IsVoiceMessage: 1 << 13,
  /** This message has a snapshot (from a forward). */
  HasSnapshot: 1 << 14,
  /** This message uses the components-v2 layout (cannot also carry content/embeds). */
  IsComponentsV2: 1 << 15,
} as const;

/** Flags a client may set when creating a message. */
export const CREATE_MESSAGE_SETTABLE_FLAGS =
  MessageFlags.SuppressEmbeds |
  MessageFlags.SuppressNotifications |
  MessageFlags.IsVoiceMessage |
  MessageFlags.IsComponentsV2;

/** Flags a client may change when editing a message (SUPPRESS_EMBEDS toggling + IS_COMPONENTS_V2). */
export const EDIT_MESSAGE_SETTABLE_FLAGS = MessageFlags.SuppressEmbeds | MessageFlags.IsComponentsV2;

/**
 * A message's flags after an edit: only the edit-settable bits follow the request.
 * IS_COMPONENTS_V2 can be set but never unset.
 */
export function flagsAfterEdit(current: number, requested: unknown): number {
  if (typeof requested !== "number") return current;
  const kept = current & (~EDIT_MESSAGE_SETTABLE_FLAGS | MessageFlags.IsComponentsV2);
  return kept | (requested & EDIT_MESSAGE_SETTABLE_FLAGS);
}

/** True when the message flags carry the EPHEMERAL bit. */
export function isEphemeral(flags: number | undefined): boolean {
  return ((flags ?? 0) & MessageFlags.Ephemeral) !== 0;
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

export const AuditLogEvent = {
  GuildUpdate: 1,
  ChannelCreate: 10,
  ChannelUpdate: 11,
  ChannelDelete: 12,
  ChannelOverwriteCreate: 13,
  ChannelOverwriteUpdate: 14,
  ChannelOverwriteDelete: 15,
  MemberKick: 20,
  MemberPrune: 21,
  MemberBanAdd: 22,
  MemberBanRemove: 23,
  MemberUpdate: 24,
  MemberRoleUpdate: 25,
  MemberMove: 26,
  MemberDisconnect: 27,
  BotAdd: 28,
  RoleCreate: 30,
  RoleUpdate: 31,
  RoleDelete: 32,
  InviteCreate: 40,
  InviteUpdate: 41,
  InviteDelete: 42,
  WebhookCreate: 50,
  WebhookUpdate: 51,
  WebhookDelete: 52,
  EmojiCreate: 60,
  EmojiUpdate: 61,
  EmojiDelete: 62,
  MessageDelete: 72,
  MessageBulkDelete: 73,
  MessagePin: 74,
  MessageUnpin: 75,
  IntegrationCreate: 80,
  IntegrationUpdate: 81,
  IntegrationDelete: 82,
  StageInstanceCreate: 83,
  StageInstanceUpdate: 84,
  StageInstanceDelete: 85,
  StickerCreate: 90,
  StickerUpdate: 91,
  StickerDelete: 92,
  GuildScheduledEventCreate: 100,
  GuildScheduledEventUpdate: 101,
  GuildScheduledEventDelete: 102,
  ThreadCreate: 110,
  ThreadUpdate: 111,
  ThreadDelete: 112,
  ApplicationCommandPermissionUpdate: 121,
  SoundboardSoundCreate: 130,
  SoundboardSoundUpdate: 131,
  SoundboardSoundDelete: 132,
  AutoModerationRuleCreate: 140,
  AutoModerationRuleUpdate: 141,
  AutoModerationRuleDelete: 142,
} as const;

/**
 * Read the moderation reason from the `X-Audit-Log-Reason` header (Discord's documented way
 * to attach a reason to ban/kick/role/channel mutations — it is NOT a body field). The header
 * is percent-encoded; decode it leniently.
 */
export function auditReason(c: Context<AppEnv>): string | null {
  const raw = c.req.header("x-audit-log-reason") ?? c.req.header("X-Audit-Log-Reason");
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function recordAudit(
  ds: DiscordStore,
  bus: DiscordEventBus,
  input: {
    guildSnowflake: string | null;
    actionType: number;
    actorSnowflake?: string | null;
    targetSnowflake?: string | null;
    changes?: unknown[];
    reason?: string | null;
    /** Optional Audit Entry Info (count, channel_id, message_id, role_name, members_removed, ...). */
    options?: Record<string, unknown>;
  },
): void {
  if (!input.guildSnowflake) return;
  const entry = ds.auditLog.insert({
    snowflake: snowflake(),
    guild_snowflake: input.guildSnowflake,
    user_snowflake: input.actorSnowflake ?? null,
    target_snowflake: input.targetSnowflake ?? null,
    action_type: input.actionType,
    changes: input.changes ?? [],
    reason: input.reason ?? null,
    options: input.options,
  });
  bus.publish({
    t: "GUILD_AUDIT_LOG_ENTRY_CREATE",
    guildId: input.guildSnowflake,
    requiredIntents: Intents.GuildModeration,
    d: {
      id: entry.snowflake,
      target_id: entry.target_snowflake,
      user_id: entry.user_snowflake,
      action_type: entry.action_type,
      changes: entry.changes,
      ...(input.options ? { options: input.options } : {}),
      reason: entry.reason ?? undefined,
      guild_id: input.guildSnowflake,
    },
  });
}

// ---------------------------------------------------------------------------
// Serializers (store entity -> Discord wire object)
// ---------------------------------------------------------------------------

export function toAPIUser(u: DiscordUser, self = false): APIUser {
  const base: APIUser = {
    id: u.snowflake,
    username: u.username,
    discriminator: u.discriminator,
    global_name: u.global_name,
    avatar: u.avatar,
    bot: u.bot,
    system: u.system,
    banner: u.banner,
    accent_color: u.accent_color,
    // Stored as plain numbers; discord-api-types brands the flag/premium fields as enums.
    public_flags: u.public_flags as UserFlags,
    // The official OpenAPI UserResponse requires `flags` on every user object, not just self.
    flags: (u.flags ?? 0) as UserFlags,
    avatar_decoration_data: null,
    collectibles: null,
    primary_guild: null,
  };
  if (self) {
    base.mfa_enabled = u.mfa_enabled;
    base.locale = u.locale as APIUser["locale"];
    base.verified = u.verified;
    base.email = u.email;
    base.premium_type = u.premium_type as UserPremiumType;
  }
  return base;
}

export function toAPIRole(r: DiscordRole): APIRole {
  const role: APIRole = {
    id: r.snowflake,
    name: r.name,
    color: r.color,
    hoist: r.hoist,
    icon: r.icon,
    unicode_emoji: r.unicode_emoji ?? null,
    position: r.position,
    permissions: r.permissions,
    managed: r.managed,
    mentionable: r.mentionable,
    flags: (r.flags ?? 0) as APIRole["flags"],
    // Role colors object: primary mirrors `color`; secondary/tertiary enable gradients.
    colors: r.colors ?? { primary_color: r.color, secondary_color: null, tertiary_color: null },
  };
  if (r.tags) role.tags = r.tags as APIRole["tags"];
  return role;
}

export function toAPIMember(
  m: DiscordGuildMember,
  ds: DiscordStore,
  opts: { withUser?: boolean } = {},
): APIGuildMember {
  // `user` is required on the full APIGuildMember but omitted in nested contexts
  // (e.g. a member embedded under a payload that already carries the user).
  const member: Omit<APIGuildMember, "user"> & { user?: APIUser } = {
    nick: m.nick,
    avatar: m.avatar,
    // Required by the official OpenAPI GuildMemberResponse.
    banner: m.banner ?? null,
    roles: m.role_snowflakes,
    joined_at: m.joined_at,
    premium_since: m.premium_since,
    deaf: m.deaf,
    mute: m.mute,
    pending: m.pending,
    communication_disabled_until: m.communication_disabled_until,
    flags: (m.flags ?? 0) as APIGuildMember["flags"],
  };
  if (opts.withUser !== false) {
    const user = ds.users.findOneBy("snowflake", m.user_snowflake);
    if (user) member.user = toAPIUser(user);
  }
  return member as APIGuildMember;
}

export function toAPIVoiceState(v: DiscordVoiceState, ds: DiscordStore): APIVoiceState {
  const member = v.guild_snowflake
    ? ds.members.findBy("guild_snowflake", v.guild_snowflake).find((m) => m.user_snowflake === v.user_snowflake)
    : undefined;
  return {
    guild_id: v.guild_snowflake ?? undefined,
    channel_id: v.channel_snowflake,
    user_id: v.user_snowflake,
    member: member ? toAPIMember(member, ds) : undefined,
    session_id: v.session_id,
    deaf: v.deaf,
    mute: v.mute,
    self_deaf: v.self_deaf,
    self_mute: v.self_mute,
    // Required by the spec's VoiceStateResponse; defaults to false when the user isn't streaming.
    self_stream: v.self_stream ?? false,
    self_video: v.self_video,
    suppress: v.suppress,
    request_to_speak_timestamp: v.request_to_speak_timestamp,
  };
}

/** Set on channels the Gateway sends to a bot that cannot view them. Never set over REST. */
export const CHANNEL_OBFUSCATED = 1 << 17;

/** The reduced channel object the Gateway sends for a channel the bot cannot view. */
export function toObfuscatedChannel(channel: APIChannel): APIChannel {
  const c = channel as unknown as Record<string, unknown>;
  return {
    id: c.id,
    type: c.type,
    guild_id: c.guild_id,
    position: c.position,
    parent_id: c.parent_id,
    name: "___hidden___",
    flags: CHANNEL_OBFUSCATED,
    topic: null,
    last_message_id: null,
    ...(isVoiceType(channel.type) ? { bitrate: 64_000, user_limit: 0 } : {}),
    permission_overwrites: [{ id: c.guild_id, type: 0, allow: "0", deny: PermissionFlags.ViewChannel.toString() }],
  } as unknown as APIChannel;
}

// APIChannel is a discriminated union over `type`; the emulator builds the
// variant fields dynamically, so the typed return is asserted at the call sites
// below rather than narrowed per-branch. The doc-driven spec suite guards the
// per-type field shapes.
export function toAPIChannel(c: DiscordChannel, ds: DiscordStore): APIChannel {
  const isThread = isThreadType(c.type);
  const isDM = c.type === ChannelType.DM || c.type === ChannelType.GroupDM;
  const base: Record<string, unknown> = {
    id: c.snowflake,
    type: c.type,
    flags: c.flags ?? 0,
    last_message_id: c.last_message_snowflake,
  };

  // DM (1) and group DM (3) channels carry no guild-scoped fields.
  if (isDM) {
    // recipients is an array of user objects (resources/channel.mdx).
    if (c.recipient_snowflakes.length > 0) {
      base.recipients = c.recipient_snowflakes
        .map((s) => ds.users.findOneBy("snowflake", s))
        .filter((u): u is DiscordUser => !!u)
        .map((u) => toAPIUser(u));
    }
    if (c.type === ChannelType.GroupDM) {
      base.name = c.name;
      base.owner_id = c.owner_snowflake ?? null;
      base.icon = null;
    }
    return base as unknown as APIChannel;
  }

  base.guild_id = c.guild_snowflake ?? undefined;
  base.name = c.name;
  if (isThread) {
    // Threads inherit the parent's permissions and have no position/overwrites of their own.
    base.parent_id = c.parent_snowflake;
    base.owner_id = c.owner_snowflake ?? null;
    base.thread_metadata = c.thread_metadata ?? null;
    // message_count excludes the initial message; total_message_sent counts every message ever
    // sent and never decrements (resources/channel.mdx). They differ for a fresh forum/media post.
    base.message_count = c.message_count ?? 0;
    base.member_count = c.member_count ?? 0;
    base.total_message_sent = c.total_message_sent ?? c.message_count ?? 0;
    base.rate_limit_per_user = c.rate_limit_per_user;
    base.applied_tags = c.applied_tags ?? [];
    base.last_pin_timestamp = c.last_pin_timestamp ?? null;
    return base as unknown as APIChannel;
  }
  base.position = c.position;
  base.parent_id = c.parent_snowflake;
  base.permission_overwrites = c.permission_overwrites;
  base.nsfw = c.nsfw;
  base.topic = c.topic;
  base.rate_limit_per_user = c.rate_limit_per_user;
  base.last_pin_timestamp = c.last_pin_timestamp ?? null;
  if (c.default_auto_archive_duration != null) base.default_auto_archive_duration = c.default_auto_archive_duration;
  if (c.bitrate != null) base.bitrate = c.bitrate;
  if (c.user_limit != null) base.user_limit = c.user_limit;
  // Voice and stage extras.
  if (isVoiceType(c.type)) {
    base.rtc_region = c.rtc_region ?? null;
    base.video_quality_mode = c.video_quality_mode ?? 1;
  }
  // Forum and media extras.
  if (isForumType(c.type)) {
    base.available_tags = c.available_tags ?? [];
    base.default_reaction_emoji = c.default_reaction_emoji ?? null;
    base.default_sort_order = c.default_sort_order ?? null;
    base.default_thread_rate_limit_per_user = c.default_thread_rate_limit_per_user ?? 0;
  }
  // default_forum_layout is a GUILD_FORUM-only field (not GUILD_MEDIA) per resources/channel.mdx.
  if (c.type === ChannelType.GuildForum) base.default_forum_layout = c.default_forum_layout ?? 0;
  return base as unknown as APIChannel;
}

// `includeUser` lets callers omit the `user` field when the bot lacks the
// CREATE_GUILD_EXPRESSIONS / MANAGE_GUILD_EXPRESSIONS permission (resources/emoji.mdx).
export function toAPIEmoji(e: DiscordEmoji, ds: DiscordStore, includeUser = true): APIEmoji {
  const creator = includeUser && e.creator_snowflake ? ds.users.findOneBy("snowflake", e.creator_snowflake) : null;
  return {
    id: e.snowflake,
    name: e.name,
    roles: e.role_snowflakes,
    user: creator ? toAPIUser(creator) : undefined,
    require_colons: e.require_colons,
    managed: e.managed,
    animated: e.animated,
    available: e.available,
  };
}

/** Aggregate per-user reaction rows into Discord's reaction summary array. */
function aggregateReactions(
  ds: DiscordStore,
  messageSnowflake: string,
  meSnowflake?: string,
): Array<Record<string, unknown>> {
  const rows = ds.reactions.findBy("message_snowflake", messageSnowflake);
  const map = new Map<
    string,
    { normal: number; burst: number; me: boolean; meBurst: boolean; emoji: Record<string, unknown> }
  >();
  for (const r of rows) {
    const key = r.emoji_snowflake ? `${r.emoji_name}:${r.emoji_snowflake}` : r.emoji_name;
    let agg = map.get(key);
    if (!agg) {
      agg = {
        normal: 0,
        burst: 0,
        me: false,
        meBurst: false,
        emoji: { id: r.emoji_snowflake, name: r.emoji_name, animated: r.emoji_animated || undefined },
      };
      map.set(key, agg);
    }
    if (r.burst) agg.burst++;
    else agg.normal++;
    if (meSnowflake && r.user_snowflake === meSnowflake) {
      if (r.burst) agg.meBurst = true;
      else agg.me = true;
    }
  }
  return [...map.values()].map((a) => ({
    count: a.normal + a.burst,
    count_details: { burst: a.burst, normal: a.normal },
    me: a.me,
    me_burst: a.meBurst,
    emoji: a.emoji,
    burst_colors: [],
  }));
}

/** Embeds require a `type` on the wire; Discord defaults a bot-sent embed to "rich". */
function normalizeEmbeds(embeds: unknown): unknown[] {
  if (!Array.isArray(embeds)) return [];
  return embeds.map((e) => {
    const embed = (e ?? {}) as { type?: string };
    return { ...embed, type: embed.type ?? "rich" };
  });
}

/**
 * Discord assigns a sequential integer `id` to every component in a message's tree (the component
 * id system). Assign them deterministically in pre-order so create and read-back are consistent.
 */
function assignComponentIds(components: unknown): unknown[] {
  if (!Array.isArray(components)) return [];
  let next = 1;
  const walk = (c: unknown): unknown => {
    const node = { ...((c ?? {}) as Record<string, unknown>) };
    if (node.id === undefined) node.id = next++;
    if (Array.isArray(node.components)) node.components = node.components.map(walk);
    if (node.accessory) node.accessory = walk(node.accessory);
    // Collapsible items and overflow menu groups have no id of their own, but what they hold does.
    for (const key of ["items", "groups"]) {
      if (node.type !== ComponentType.Collapsible && node.type !== ComponentType.OverflowMenu) break;
      if (!Array.isArray(node[key])) continue;
      // Webhook and interaction messages are stored unvalidated, so a group may have any shape.
      node[key] = (node[key] as Array<{ components?: unknown } | null>).map((group) => ({
        ...group,
        components: Array.isArray(group?.components) ? group.components.map(walk) : [],
      }));
    }
    return node;
  };
  return components.map(walk);
}

export function toAPIMessage(m: DiscordMessage, ds: DiscordStore, meSnowflake?: string): APIMessage {
  // Webhook messages with a custom username/avatar present a webhook-shaped author. It is still a
  // full user object per the spec (UserResponse), so carry the same required fields toAPIUser emits.
  const author =
    m.webhook_snowflake && m.webhook_username
      ? {
          id: m.webhook_snowflake,
          username: m.webhook_username,
          global_name: null,
          avatar: m.webhook_avatar ?? null,
          discriminator: "0000",
          bot: true,
          system: false,
          banner: null,
          accent_color: null,
          public_flags: 0,
          flags: 0,
          avatar_decoration_data: null,
          collectibles: null,
          primary_guild: null,
        }
      : (() => {
          const user = ds.users.findOneBy("snowflake", m.author_snowflake);
          return user ? toAPIUser(user) : undefined;
        })();
  const mentions = m.mention_snowflakes
    .map((s) => ds.users.findOneBy("snowflake", s))
    .filter((u): u is DiscordUser => !!u)
    .map((u) => toAPIUser(u));
  const stickerItems = (m.sticker_snowflakes ?? [])
    .map((id) => ds.stickers.findOneBy("snowflake", id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map((s) => ({ id: s.snowflake, name: s.name, format_type: s.format_type }));
  return {
    id: m.snowflake,
    channel_id: m.channel_snowflake,
    // NOTE: guild_id is intentionally NOT part of the REST message shape (the spec MessageResponse
    // and the docs' Example Message both omit it). It is a gateway-only field, injected into
    // MESSAGE_CREATE/MESSAGE_UPDATE payloads by the gateway server's dataFor chokepoint.
    author,
    content: m.content,
    timestamp: m.timestamp,
    edited_timestamp: m.edited_timestamp,
    tts: m.tts,
    mention_everyone: m.mention_everyone,
    mentions,
    mention_roles: m.mention_role_snowflakes,
    // mention_channels is only present on crossposted messages with qualifying channel
    // mentions; an ordinary message omits the key entirely (per resources/message.mdx).
    attachments: m.attachments,
    embeds: normalizeEmbeds(m.embeds),
    components: assignComponentIds(m.components),
    sticker_items: stickerItems,
    reactions: aggregateReactions(ds, m.snowflake, meSnowflake),
    pinned: m.pinned,
    webhook_id: m.webhook_snowflake ?? undefined,
    type: m.type,
    flags: m.flags,
    nonce: m.nonce ?? undefined,
    message_reference: m.message_reference ?? undefined,
    ...(m.message_snapshots ? { message_snapshots: m.message_snapshots } : {}),
    referenced_message: (() => {
      // For REPLY (19), THREAD_STARTER_MESSAGE (21), and CONTEXT_MENU_COMMAND (23), the field
      // is present and `null` when the referenced message was deleted; for other types it is
      // omitted entirely (resources/message.mdx, note on referenced_message).
      const isRefType = m.type === 19 || m.type === 21 || m.type === 23;
      if (m.referenced_message_snowflake) {
        const ref = ds.messages.findOneBy("snowflake", m.referenced_message_snowflake);
        return ref ? toAPIMessage(ref, ds) : null;
      }
      return isRefType ? null : undefined;
    })(),
    poll: m.poll ? toAPIPoll(m, ds, meSnowflake) : undefined,
  } as unknown as APIMessage;
}

function toAPIPoll(m: DiscordMessage, ds: DiscordStore, meSnowflake?: string): APIPoll {
  const poll = m.poll!;
  const votes = ds.pollVotes.findBy("message_snowflake", m.snowflake);
  const counts = new Map<number, { count: number; me: boolean }>();
  for (const v of votes) {
    const agg = counts.get(v.answer_id) ?? { count: 0, me: false };
    agg.count += 1;
    if (meSnowflake && v.user_snowflake === meSnowflake) agg.me = true;
    counts.set(v.answer_id, agg);
  }
  return {
    question: poll.question,
    answers: poll.answers,
    expiry: poll.expiry ?? null,
    allow_multiselect: poll.allow_multiselect ?? false,
    layout_type: poll.layout_type ?? 1,
    results: {
      is_finalized: !!m.poll_finalized,
      answer_counts: [...counts.entries()].map(([id, a]) => ({ id, count: a.count, me_voted: a.me })),
    },
  } as unknown as APIPoll;
}

/** A message payload with content-bearing fields stripped (for sessions lacking MESSAGE_CONTENT). */
export function redactMessageContent(message: APIMessage): APIMessage {
  return { ...message, content: "", embeds: [], components: [], attachments: [], poll: undefined };
}

export interface GuildSerializeOptions {
  /** Include channels, members, and member_count (used by GUILD_CREATE). */
  full?: boolean;
  withCounts?: boolean;
  /** Bot receiving a GUILD_CREATE: channels it cannot view are obfuscated and their threads left out. */
  viewer?: string;
}

export function toAPIGuild(g: DiscordGuild, ds: DiscordStore, opts: GuildSerializeOptions = {}): APIGuild {
  const roles = ds.roles.findBy("guild_snowflake", g.snowflake).map(toAPIRole);
  const emojis = ds.emojis.findBy("guild_snowflake", g.snowflake).map((e) => toAPIEmoji(e, ds));
  const base: Record<string, unknown> = {
    id: g.snowflake,
    name: g.name,
    icon: g.icon,
    splash: g.splash,
    owner_id: g.owner_snowflake,
    afk_channel_id: g.afk_channel_snowflake,
    afk_timeout: g.afk_timeout,
    verification_level: g.verification_level,
    default_message_notifications: g.default_message_notifications,
    explicit_content_filter: g.explicit_content_filter,
    roles,
    emojis,
    features: g.features,
    mfa_level: g.mfa_level,
    system_channel_id: g.system_channel_snowflake,
    nsfw_level: g.nsfw_level,
    // Required by the official OpenAPI GuildResponse.
    nsfw: g.nsfw ?? false,
    home_header: g.home_header ?? null,
    premium_tier: g.premium_tier,
    premium_subscription_count: g.premium_subscription_count,
    preferred_locale: g.preferred_locale,
    description: g.description,
    // Documented fields emitted with stable defaults (read fidelity); the ones backed by
    // optional entity columns reflect stored state. `owner` (whether the *caller* owns the guild)
    // and `icon_hash` (template-only) are context-specific and intentionally NOT emitted on the
    // full guild object — the user-guilds list sets `owner` itself, templates set `icon_hash`.
    discovery_splash: g.discovery_splash ?? null,
    banner: g.banner ?? null,
    region: null,
    widget_enabled: g.widget_enabled ?? false,
    widget_channel_id: g.widget_channel_snowflake ?? null,
    system_channel_flags: g.system_channel_flags ?? 0,
    rules_channel_id: g.rules_channel_snowflake ?? null,
    public_updates_channel_id: g.public_updates_channel_snowflake ?? null,
    safety_alerts_channel_id: g.safety_alerts_channel_snowflake ?? null,
    max_presences: null,
    max_members: 500_000,
    max_video_channel_users: 25,
    max_stage_video_channel_users: 50,
    vanity_url_code: g.vanity_url_code ?? null,
    application_id: null,
    premium_progress_bar_enabled: g.premium_progress_bar_enabled ?? false,
    incidents_data: g.incidents_data ?? null,
    stickers: ds.stickers.findBy("guild_snowflake", g.snowflake).map((s) => toAPISticker(s, ds)),
    welcome_screen: g.welcome_screen ?? undefined,
  };
  if (opts.withCounts || opts.full) {
    base.approximate_member_count = g.member_snowflakes.length;
    base.approximate_presence_count = g.member_snowflakes.length;
  }
  if (opts.full) {
    const allChannels = ds.channels.findBy("guild_snowflake", g.snowflake);
    const members = ds.members.findBy("guild_snowflake", g.snowflake).map((m) => toAPIMember(m, ds));
    const { viewer } = opts;
    const canView = (c: DiscordChannel) => !viewer || canViewChannel(ds, viewer, c);
    const channels = allChannels
      .filter((c) => !isThreadType(c.type))
      .map((c) => (canView(c) ? toAPIChannel(c, ds) : toObfuscatedChannel(toAPIChannel(c, ds))));
    base.channels = channels;
    base.members = members;
    base.member_count = members.length;
    base.large = g.large;
    base.unavailable = false;
    base.joined_at = g.created_at;
    // discord.js hydrates these caches from GUILD_CREATE; populate them from current state.
    base.threads = allChannels.filter((c) => isThreadType(c.type) && canView(c)).map((c) => toAPIChannel(c, ds));
    base.voice_states = ds.voiceStates.findBy("guild_snowflake", g.snowflake).map((v) => {
      const state = toAPIVoiceState(v, ds);
      delete state.guild_id; // omitted inside GUILD_CREATE
      return state;
    });
    base.presences = [];
    base.stage_instances = ds.stageInstances.findBy("guild_snowflake", g.snowflake).map(toAPIStageInstance);
    base.guild_scheduled_events = ds.scheduledEvents
      .findBy("guild_snowflake", g.snowflake)
      .map((e) => toAPIScheduledEvent(e, ds));
    base.soundboard_sounds = ds.soundboardSounds.findBy("guild_snowflake", g.snowflake).map((s) => toAPISound(s, ds));
  }
  return base as unknown as APIGuild;
}

export function toAPIApplicationCommand(cmd: DiscordApplicationCommand): APIApplicationCommand {
  const out: APIApplicationCommand = {
    id: cmd.snowflake,
    type: cmd.type as APIApplicationCommand["type"],
    application_id: cmd.application_snowflake,
    guild_id: cmd.guild_snowflake ?? undefined,
    name: cmd.name,
    name_localizations: cmd.name_localizations ?? null,
    description: cmd.description,
    description_localizations: cmd.description_localizations ?? null,
    options: cmd.options as APIApplicationCommand["options"],
    default_member_permissions: cmd.default_member_permissions,
    // dm_permission is deprecated in favor of contexts but still emitted for compatibility.
    dm_permission: cmd.dm_permission,
    default_permission: cmd.default_permission ?? true,
    nsfw: cmd.nsfw,
    integration_types: (cmd.integration_types ?? [0]) as APIApplicationCommand["integration_types"],
    contexts: (cmd.contexts ?? null) as APIApplicationCommand["contexts"],
    version: cmd.version,
  };
  if (cmd.handler != null) out.handler = cmd.handler as APIApplicationCommand["handler"];
  return out;
}

export function toAPIStageInstance(s: DiscordStageInstance): APIStageInstance {
  return {
    id: s.snowflake,
    guild_id: s.guild_snowflake,
    channel_id: s.channel_snowflake,
    topic: s.topic,
    privacy_level: s.privacy_level as APIStageInstance["privacy_level"],
    discoverable_disabled: s.discoverable_disabled,
    // Discord returns this as an explicit null when absent; discord-api-types
    // under-models it as optional, so cast to preserve the real wire shape.
    guild_scheduled_event_id: (s.guild_scheduled_event_snowflake ??
      null) as APIStageInstance["guild_scheduled_event_id"],
  };
}

export function toAPIScheduledEvent(e: DiscordScheduledEvent, ds: DiscordStore): APIGuildScheduledEvent {
  const creator = e.creator_snowflake ? ds.users.findOneBy("snowflake", e.creator_snowflake) : null;
  return {
    id: e.snowflake,
    guild_id: e.guild_snowflake,
    channel_id: e.channel_snowflake,
    creator_id: e.creator_snowflake,
    name: e.name,
    // Discord returns description as an explicit null when the event has none.
    description: e.description ?? null,
    scheduled_start_time: e.scheduled_start_time,
    scheduled_end_time: e.scheduled_end_time,
    privacy_level: e.privacy_level,
    status: e.status,
    entity_type: e.entity_type,
    entity_id: e.entity_snowflake ?? null,
    entity_metadata: e.entity_metadata ?? null,
    user_count: e.user_count,
    creator: creator ? toAPIUser(creator) : undefined,
    image: e.image ?? null,
    recurrence_rule: e.recurrence_rule ?? null,
    // Required by the spec; non-empty only for recurring events with per-occurrence overrides.
    guild_scheduled_event_exceptions: ds.scheduledEventExceptions.findBy("event_snowflake", e.snowflake).map((ex) => ({
      event_id: ex.event_snowflake,
      event_exception_id: ex.snowflake,
      scheduled_start_time: ex.scheduled_start_time,
      scheduled_end_time: ex.scheduled_end_time,
      is_canceled: ex.is_canceled ?? false,
    })),
  } as unknown as APIGuildScheduledEvent;
}

/** A sticker row may carry pack/sort fields for standard (type 1) stickers from the catalog. */
export type StickerRow = DiscordSticker & { pack_snowflake?: string | null; sort_value?: number | null };

// `includeUser` lets callers omit the `user` field for guild stickers when the bot lacks the
// CREATE_GUILD_EXPRESSIONS / MANAGE_GUILD_EXPRESSIONS permission (resources/sticker.mdx).
export function toAPISticker(s: StickerRow, ds: DiscordStore, includeUser = true): Record<string, unknown> {
  const creator = includeUser && s.creator_snowflake ? ds.users.findOneBy("snowflake", s.creator_snowflake) : null;
  const out: Record<string, unknown> = {
    id: s.snowflake,
    name: s.name,
    description: s.description,
    tags: s.tags,
    type: s.type,
    format_type: s.format_type,
  };
  // Standard stickers (type 1) belong to a pack; guild stickers (type 2) belong to a guild.
  if (s.type === 1) {
    if (s.pack_snowflake) out.pack_id = s.pack_snowflake;
    if (typeof s.sort_value === "number") out.sort_value = s.sort_value;
  } else {
    out.available = s.available;
    out.guild_id = s.guild_snowflake;
    if (creator) out.user = toAPIUser(creator);
  }
  return out;
}

// `includeUser` lets callers omit the `user` field when the bot lacks the
// CREATE_GUILD_EXPRESSIONS / MANAGE_GUILD_EXPRESSIONS permission (resources/soundboard.mdx).
export function toAPISound(s: DiscordSoundboardSound, ds: DiscordStore, includeUser = true): Record<string, unknown> {
  const creator = includeUser && s.creator_snowflake ? ds.users.findOneBy("snowflake", s.creator_snowflake) : null;
  return {
    name: s.name,
    sound_id: s.snowflake,
    volume: s.volume,
    emoji_id: s.emoji_snowflake,
    emoji_name: s.emoji_name,
    guild_id: s.guild_snowflake,
    available: s.available,
    user: creator ? toAPIUser(creator) : undefined,
  };
}
