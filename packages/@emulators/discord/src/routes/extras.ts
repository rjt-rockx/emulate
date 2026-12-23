import { randomBytes } from "node:crypto";
import type { Context, AppEnv } from "@emulators/core";
import type { DiscordRouteContext } from "../context.js";
import { getDiscordStore, type DiscordStore } from "../store.js";
import {
  notFound,
  unknownChannel,
  unknownBan,
  unknownInvite,
  invalidFormBody,
  discordError,
  toAPIUser,
  toAPIMessage,
  toAPIScheduledEvent,
  recordAudit,
  AuditLogEvent,
  auditReason,
  requireBot,
  requireGuild,
  requireMessage,
  removeGuildMember,
  requirePermission,
  readBody,
} from "../helpers.js";
import { PermissionFlags } from "../permissions.js";
import { Intents } from "../gateway/intents.js";
import type { APIBan, APIInvite } from "discord-api-types/v10";
import type { DiscordBan, DiscordInvite } from "../entities.js";

function toAPIBan(b: DiscordBan, ds: DiscordStore): APIBan {
  const user = ds.users.findOneBy("snowflake", b.user_snowflake);
  // user is always present in practice; the null is a defensive fallback only.
  return { reason: b.reason, user: (user ? toAPIUser(user) : null) as APIBan["user"] };
}

/**
 * On a ban, Discord deletes the user's recent messages in the guild. `delete_message_seconds`
 * (0-604800) takes precedence; the deprecated `delete_message_days` (0-7) is converted to seconds.
 */
function deleteRecentMessages(
  ds: DiscordStore,
  guildSnowflake: string,
  userSnowflake: string,
  deleteMessageSeconds?: number,
  deleteMessageDays?: number,
): void {
  let seconds = 0;
  if (typeof deleteMessageSeconds === "number") seconds = deleteMessageSeconds;
  else if (typeof deleteMessageDays === "number") seconds = deleteMessageDays * 86400;
  if (seconds <= 0) return;
  const cutoff = Date.now() - Math.min(seconds, 604800) * 1000;
  for (const m of ds.messages.findBy("guild_snowflake", guildSnowflake)) {
    if (m.author_snowflake !== userSnowflake) continue;
    if (new Date(m.timestamp).getTime() >= cutoff) ds.messages.delete(m.id);
  }
}

interface InviteSerializeOptions {
  withCounts?: boolean;
  guildScheduledEventId?: string | null;
}

function toAPIInvite(inv: DiscordInvite, ds: DiscordStore, opts: InviteSerializeOptions = {}): APIInvite {
  const guild = inv.guild_snowflake ? ds.guilds.findOneBy("snowflake", inv.guild_snowflake) : null;
  const channel = ds.channels.findOneBy("snowflake", inv.channel_snowflake);
  const inviter = inv.inviter_snowflake ? ds.users.findOneBy("snowflake", inv.inviter_snowflake) : null;
  const payload: Record<string, unknown> = {
    code: inv.code,
    type: 0,
    // InviteGuildResponse: a fuller guild subset than a bare partial (per the OpenAPI spec).
    guild: guild
      ? {
          id: guild.snowflake,
          name: guild.name,
          splash: guild.splash ?? null,
          banner: guild.banner ?? null,
          description: guild.description ?? null,
          icon: guild.icon,
          features: guild.features,
          verification_level: guild.verification_level,
          vanity_url_code: guild.vanity_url_code ?? null,
          nsfw_level: guild.nsfw_level,
          nsfw: guild.nsfw ?? false,
          premium_subscription_count: guild.premium_subscription_count ?? 0,
        }
      : null,
    guild_id: guild ? guild.snowflake : undefined,
    channel: channel ? { id: channel.snowflake, name: channel.name, type: channel.type } : null,
    inviter: inviter ? toAPIUser(inviter) : undefined,
    uses: inv.uses,
    max_uses: inv.max_uses,
    max_age: inv.max_age,
    temporary: inv.temporary,
    created_at: inv.created_at,
    expires_at: inv.expires_at,
  };
  // Voice channel target fields, only present when the invite targets a stream/embedded app.
  if (inv.target_type != null) {
    payload.target_type = inv.target_type;
    if (inv.target_user_snowflake) {
      const targetUser = ds.users.findOneBy("snowflake", inv.target_user_snowflake);
      if (targetUser) payload.target_user = toAPIUser(targetUser);
    }
    if (inv.target_application_snowflake) {
      const targetApp = ds.applications.findOneBy("snowflake", inv.target_application_snowflake);
      if (targetApp) {
        payload.target_application = {
          id: targetApp.snowflake,
          name: targetApp.name,
          description: targetApp.description,
          icon: targetApp.icon,
          bot: targetApp.bot_user_snowflake
            ? toAPIUser(ds.users.findOneBy("snowflake", targetApp.bot_user_snowflake)!)
            : undefined,
        };
      }
    }
  }
  if (inv.flags != null) payload.flags = inv.flags;
  // Counts are only returned on GET /invites/{code} when with_counts is true.
  if (opts.withCounts && guild) {
    payload.approximate_member_count = guild.member_snowflakes.length;
    payload.approximate_presence_count = guild.member_snowflakes.length;
  }
  // Only included when a valid guild_scheduled_event_id is supplied to GET /invites/{code}.
  if (opts.guildScheduledEventId) {
    const event = ds.scheduledEvents.findOneBy("snowflake", opts.guildScheduledEventId);
    if (event && event.guild_snowflake === inv.guild_snowflake) {
      payload.guild_scheduled_event = toAPIScheduledEvent(event, ds);
    }
  }
  return payload as unknown as APIInvite;
}

export function extrasRoutes(ctx: DiscordRouteContext): void {
  const { app, store, bus } = ctx;

  // ----- Pins -----
  app.get("/api/v:version/channels/:channelId/pins", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const pinned = ds.messages
      .findBy("channel_snowflake", c.req.param("channelId"))
      .filter((m) => m.pinned)
      .map((m) => toAPIMessage(m, ds));
    return c.json(pinned);
  });

  const setPinned = (c: Context<AppEnv>, pinned: boolean) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const channelId = c.req.param("channelId");
    const messageId = c.req.param("messageId");
    const message = requireMessage(c, ds, channelId, messageId);
    if (message instanceof Response) return message;
    if (message.guild_snowflake) {
      const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.PinMessages, { channelId });
      if (denied) return denied;
    }
    ds.messages.update(message.id, { pinned });
    // B6: Derive last_pin_timestamp from the newest remaining pinned message (null when none remain).
    const currentPins = ds.messages.findBy("channel_snowflake", channelId).filter((m) => m.pinned);
    const newestPin = currentPins.sort((a, b) => (BigInt(a.snowflake) > BigInt(b.snowflake) ? -1 : 1))[0];
    const lastPinTimestamp = newestPin ? newestPin.timestamp : null;
    bus.publish({
      t: "CHANNEL_PINS_UPDATE",
      guildId: message.guild_snowflake,
      requiredIntents: message.guild_snowflake ? Intents.Guilds : Intents.DirectMessages,
      d: {
        guild_id: message.guild_snowflake ?? undefined,
        channel_id: channelId,
        last_pin_timestamp: lastPinTimestamp,
      },
    });
    if (message.guild_snowflake) {
      recordAudit(ds, bus, {
        guildSnowflake: message.guild_snowflake,
        actionType: pinned ? AuditLogEvent.MessagePin : AuditLogEvent.MessageUnpin,
        actorSnowflake: auth.user?.snowflake ?? null,
        targetSnowflake: message.author_snowflake,
        reason: auditReason(c),
      });
    }
    return new Response(null, { status: 204 });
  };

  app.put("/api/v:version/channels/:channelId/pins/:messageId", (c) => setPinned(c, true));
  app.delete("/api/v:version/channels/:channelId/pins/:messageId", (c) => setPinned(c, false));

  // ----- Bans -----
  app.get("/api/v:version/guilds/:guildId/bans", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const guildId = c.req.param("guildId");
    const before = c.req.query("before");
    const after = c.req.query("after");
    const limitRaw = c.req.query("limit");
    // B1: limit=0 must return 0 bans; `|| 1000` falsily converts 0 to 1000.
    const limit = limitRaw !== undefined ? Math.min(Math.max(Number(limitRaw), 0), 1000) : 1000;
    let bans = ds.bans
      .findBy("guild_snowflake", guildId)
      .slice()
      .sort((a: DiscordBan, b: DiscordBan) => (BigInt(a.user_snowflake) < BigInt(b.user_snowflake) ? -1 : 1));
    // Per API docs: when both before and after are provided, only before is respected.
    if (before) {
      bans = bans.filter((b: DiscordBan) => BigInt(b.user_snowflake) < BigInt(before));
    } else if (after) {
      bans = bans.filter((b: DiscordBan) => BigInt(b.user_snowflake) > BigInt(after));
    }
    bans = bans.slice(0, limit);
    return c.json(bans.map((b: DiscordBan) => toAPIBan(b, ds)));
  });

  app.get("/api/v:version/guilds/:guildId/bans/:userId", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const ban = ds.bans
      .findBy("guild_snowflake", c.req.param("guildId"))
      .find((b) => b.user_snowflake === c.req.param("userId"));
    if (!ban) return unknownBan(c);
    return c.json(toAPIBan(ban, ds));
  });

  app.put("/api/v:version/guilds/:guildId/bans/:userId", async (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const guildId = c.req.param("guildId");
    const userId = c.req.param("userId");
    const guild = ds.guilds.findOneBy("snowflake", guildId);
    const user = ds.users.findOneBy("snowflake", userId);
    if (!guild || !user) return notFound(c);
    const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.BanMembers, { guildId });
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as {
      reason?: string;
      delete_message_seconds?: number;
      delete_message_days?: number;
    };
    const reason = auditReason(c) ?? body.reason ?? null;
    if (!ds.bans.findBy("guild_snowflake", guildId).some((b) => b.user_snowflake === userId)) {
      ds.bans.insert({ guild_snowflake: guildId, user_snowflake: userId, reason });
    }
    deleteRecentMessages(ds, guildId, userId, body.delete_message_seconds, body.delete_message_days);
    removeGuildMember(ds, bus, guildId, userId);
    bus.publish({
      t: "GUILD_BAN_ADD",
      guildId,
      requiredIntents: Intents.GuildModeration,
      d: { guild_id: guildId, user: toAPIUser(user) },
    });
    recordAudit(ds, bus, {
      guildSnowflake: guildId,
      actionType: AuditLogEvent.MemberBanAdd,
      actorSnowflake: auth.user?.snowflake ?? null,
      targetSnowflake: userId,
      reason,
    });
    return new Response(null, { status: 204 });
  });

  app.delete("/api/v:version/guilds/:guildId/bans/:userId", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const guildId = c.req.param("guildId");
    const userId = c.req.param("userId");
    const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.BanMembers, { guildId });
    if (denied) return denied;
    const ban = ds.bans.findBy("guild_snowflake", guildId).find((b) => b.user_snowflake === userId);
    if (!ban) return unknownBan(c);
    ds.bans.delete(ban.id);
    const user = ds.users.findOneBy("snowflake", userId);
    bus.publish({
      t: "GUILD_BAN_REMOVE",
      guildId,
      requiredIntents: Intents.GuildModeration,
      d: { guild_id: guildId, user: user ? toAPIUser(user) : { id: userId } },
    });
    recordAudit(ds, bus, {
      guildSnowflake: guildId,
      actionType: AuditLogEvent.MemberBanRemove,
      actorSnowflake: auth.user?.snowflake ?? null,
      targetSnowflake: userId,
      reason: auditReason(c),
    });
    return new Response(null, { status: 204 });
  });

  // Bulk ban up to 200 users at once.
  app.post("/api/v:version/guilds/:guildId/bulk-ban", async (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const guildId = c.req.param("guildId");
    const guild = requireGuild(c, ds, guildId);
    if (guild instanceof Response) return guild;
    const bulkFlags = PermissionFlags.BanMembers | PermissionFlags.ManageGuild;
    const denied = requirePermission(c, store, auth.user?.snowflake, bulkFlags, { guildId });
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as {
      user_ids?: string[];
      reason?: string;
      delete_message_seconds?: number;
    };
    const reason = auditReason(c) ?? body.reason ?? null;
    const userIds = Array.isArray(body.user_ids) ? body.user_ids.slice(0, 200) : [];
    const banned: string[] = [];
    const failed: string[] = [];
    for (const userId of userIds) {
      const user = ds.users.findOneBy("snowflake", userId);
      const already = ds.bans.findBy("guild_snowflake", guildId).some((b) => b.user_snowflake === userId);
      if (!user || already) {
        failed.push(userId);
        continue;
      }
      ds.bans.insert({ guild_snowflake: guildId, user_snowflake: userId, reason });
      deleteRecentMessages(ds, guildId, userId, body.delete_message_seconds);
      removeGuildMember(ds, bus, guildId, userId);
      bus.publish({
        t: "GUILD_BAN_ADD",
        guildId,
        requiredIntents: Intents.GuildModeration,
        d: { guild_id: guildId, user: toAPIUser(user) },
      });
      recordAudit(ds, bus, {
        guildSnowflake: guildId,
        actionType: AuditLogEvent.MemberBanAdd,
        actorSnowflake: auth.user?.snowflake ?? null,
        targetSnowflake: userId,
        reason,
      });
      banned.push(userId);
    }
    // When no users were successfully banned the API returns a 400 with error code 500000.
    if (banned.length === 0) return discordError(c, 400, "Failed to ban users", 500000);
    return c.json({ banned_users: banned, failed_users: failed });
  });

  // ----- Invites -----
  app.post("/api/v:version/channels/:channelId/invites", async (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const channel = ds.channels.findOneBy("snowflake", c.req.param("channelId"));
    if (!channel) return unknownChannel(c);
    if (channel.guild_snowflake) {
      const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.CreateInstantInvite, {
        channelId: channel.snowflake,
      });
      if (denied) return denied;
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      max_age?: number;
      max_uses?: number;
      temporary?: boolean;
      unique?: boolean;
      target_type?: number;
      target_user_id?: string;
      target_application_id?: string;
      target_user_ids?: string | string[] | null;
    };

    // Validate ranges: max_age 0-604800 (7 days), max_uses 0-100 — out-of-range is a 50035.
    const errors: Record<string, string> = {};
    if (body.max_age != null && (typeof body.max_age !== "number" || body.max_age < 0 || body.max_age > 604800)) {
      errors.max_age = "int value should be between 0 and 604800.";
    }
    if (body.max_uses != null && (typeof body.max_uses !== "number" || body.max_uses < 0 || body.max_uses > 100)) {
      errors.max_uses = "int value should be between 0 and 100.";
    }
    if (body.target_type != null && body.target_type !== 1 && body.target_type !== 2) {
      errors.target_type = "Value must be one of (1, 2).";
    }
    // I1: target_type 1 (STREAM) requires target_user_id; target_type 2 (EMBEDDED_APPLICATION) requires target_application_id.
    if (body.target_type === 1 && !body.target_user_id) {
      errors.target_user_id = "This field is required when target_type is 1 (STREAM).";
    }
    if (body.target_type === 2 && !body.target_application_id) {
      errors.target_application_id = "This field is required when target_type is 2 (EMBEDDED_APPLICATION).";
    }
    // A single id may be sent bare instead of in an array.
    const targetUserIds = typeof body.target_user_ids === "string" ? [body.target_user_ids] : body.target_user_ids;
    if (
      targetUserIds != null &&
      (!Array.isArray(targetUserIds) ||
        targetUserIds.length > 1000 ||
        !targetUserIds.every((id) => /^\d+$/.test(String(id))))
    ) {
      errors.target_user_ids = "Must be 1000 or fewer valid snowflakes.";
    }
    if (Object.keys(errors).length > 0) return invalidFormBody(c, errors);

    const maxAge = body.max_age ?? 86400;
    const maxUses = body.max_uses ?? 0;
    const targetType = body.target_type ?? null;

    // Unless `unique` is set, reuse an existing equivalent invite on this channel (Discord behavior).
    if (!body.unique && !targetUserIds) {
      const existing = ds.invites
        .findBy("channel_snowflake", channel.snowflake)
        .find(
          (i) =>
            !i.target_user_snowflakes &&
            i.max_age === maxAge &&
            i.max_uses === maxUses &&
            i.temporary === (body.temporary ?? false) &&
            (i.target_type ?? null) === targetType &&
            (i.target_user_snowflake ?? null) === (body.target_user_id ?? null) &&
            (i.target_application_snowflake ?? null) === (body.target_application_id ?? null),
        );
      if (existing) return c.json(toAPIInvite(existing, ds), 200);
    }

    const invite = ds.invites.insert({
      code: randomBytes(5).toString("base64url").slice(0, 8),
      guild_snowflake: channel.guild_snowflake,
      channel_snowflake: channel.snowflake,
      inviter_snowflake: auth.user?.snowflake ?? null,
      uses: 0,
      max_uses: maxUses,
      max_age: maxAge,
      temporary: body.temporary ?? false,
      expires_at: maxAge > 0 ? new Date(Date.now() + maxAge * 1000).toISOString() : null,
      target_type: targetType,
      target_user_snowflake: body.target_user_id ?? null,
      target_application_snowflake: body.target_application_id ?? null,
      ...(targetUserIds ? { target_user_snowflakes: [...new Set(targetUserIds.map(String))] } : {}),
      flags: 0,
    });
    // I4: INVITE_CREATE must include expires_at and target fields when present.
    const inviteCreatePayload: Record<string, unknown> = {
      channel_id: channel.snowflake,
      code: invite.code,
      created_at: invite.created_at,
      guild_id: channel.guild_snowflake ?? undefined,
      inviter: auth.user ? toAPIUser(auth.user) : undefined,
      max_age: invite.max_age,
      max_uses: invite.max_uses,
      temporary: invite.temporary,
      uses: 0,
      expires_at: invite.expires_at,
    };
    if (invite.target_type != null) {
      inviteCreatePayload.target_type = invite.target_type;
      if (invite.target_user_snowflake) {
        const targetUser = ds.users.findOneBy("snowflake", invite.target_user_snowflake);
        if (targetUser) inviteCreatePayload.target_user = toAPIUser(targetUser);
      }
      if (invite.target_application_snowflake) {
        const targetApp = ds.applications.findOneBy("snowflake", invite.target_application_snowflake);
        if (targetApp) {
          inviteCreatePayload.target_application = {
            id: targetApp.snowflake,
            name: targetApp.name,
            description: targetApp.description,
            icon: targetApp.icon,
          };
        }
      }
    }
    bus.publish({
      t: "INVITE_CREATE",
      guildId: channel.guild_snowflake,
      requiredIntents: Intents.GuildInvites,
      d: inviteCreatePayload,
    });
    if (channel.guild_snowflake) {
      recordAudit(ds, bus, {
        guildSnowflake: channel.guild_snowflake,
        actionType: AuditLogEvent.InviteCreate,
        actorSnowflake: auth.user?.snowflake ?? null,
        targetSnowflake: null,
        changes: [{ key: "code", new_value: invite.code }],
        reason: auditReason(c),
      });
    }
    return c.json(toAPIInvite(invite, ds), 200);
  });

  app.get("/api/v:version/channels/:channelId/invites", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    return c.json(ds.invites.findBy("channel_snowflake", c.req.param("channelId")).map((i) => toAPIInvite(i, ds)));
  });

  app.get("/api/v:version/guilds/:guildId/invites", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    return c.json(ds.invites.findBy("guild_snowflake", c.req.param("guildId")).map((i) => toAPIInvite(i, ds)));
  });

  app.get("/api/v:version/invites/:code", (c) => {
    const ds = getDiscordStore(store);
    const invite = ds.invites.findOneBy("code", c.req.param("code"));
    if (!invite) return unknownInvite(c);
    const withCounts = c.req.query("with_counts") === "true";
    const guildScheduledEventId = c.req.query("guild_scheduled_event_id") ?? null;
    return c.json(toAPIInvite(invite, ds, { withCounts, guildScheduledEventId }));
  });

  // ----- Invite target users: who may see and accept an invite -----

  /** The invite, when the caller made it or holds `flag` in its guild. */
  const requireInviteManager = (c: Context<AppEnv>, flag: bigint) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const invite = ds.invites.findOneBy("code", c.req.param("code") ?? "");
    if (!invite) return unknownInvite(c);
    if (invite.inviter_snowflake !== auth.user?.snowflake) {
      const denied = requirePermission(c, store, auth.user?.snowflake, flag, {
        guildId: invite.guild_snowflake ?? undefined,
      });
      if (denied) return denied;
    }
    return { ds, invite, targets: invite.target_user_snowflakes ?? [] };
  };

  app.get("/api/v:version/invites/:code/target-users", (c) => {
    const g = requireInviteManager(c, PermissionFlags.ViewAuditLog);
    if (g instanceof Response) return g;
    return c.body(["user_id", ...g.targets, ""].join("\n"), 200, { "Content-Type": "text/csv" });
  });

  app.put("/api/v:version/invites/:code/target-users", async (c) => {
    const g = requireInviteManager(c, PermissionFlags.ManageGuild);
    if (g instanceof Response) return g;
    const file = (await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)).target_users_file;
    if (!(file instanceof File)) return invalidFormBody(c, { target_users_file: "This field is required." });
    const lines = (await file.text()).split(/\r?\n/).map((line) => line.trim());
    const errors = lines.flatMap((line, i) =>
      !line || (i === 0 && line === "user_id") || /^\d{17,20}$/.test(line)
        ? []
        : [`Line ${i + 1}: invalid user ID - must be a valid Discord snowflake`],
    );
    if (errors.length > 0) return c.json({ target_users_file: errors }, 400);
    g.ds.invites.update(g.invite.id, { target_user_snowflakes: lines.filter((line) => /^\d+$/.test(line)) });
    return c.body(null, 204);
  });

  // The CSV is applied straight away, so the job always reads as completed.
  app.get("/api/v:version/invites/:code/target-users/job-status", (c) => {
    const g = requireInviteManager(c, PermissionFlags.ViewAuditLog);
    if (g instanceof Response) return g;
    return c.json({
      status: 2,
      total_users: g.targets.length,
      processed_users: g.targets.length,
      created_at: g.invite.updated_at,
      completed_at: g.invite.updated_at,
      error_message: null,
    });
  });

  /** Apply a change to the targets as they are now, which may differ from when the request arrived. */
  const updateTargets = (
    g: { ds: DiscordStore; invite: DiscordInvite },
    change: (targets: string[]) => string[],
  ): void => {
    const current = g.ds.invites.get(g.invite.id)?.target_user_snowflakes ?? [];
    g.ds.invites.update(g.invite.id, { target_user_snowflakes: [...new Set(change(current))] });
  };

  app.put("/api/v:version/invites/:code/target-users/:userId", (c) => {
    const g = requireInviteManager(c, PermissionFlags.ManageGuild);
    if (g instanceof Response) return g;
    updateTargets(g, (targets) => [...targets, c.req.param("userId")]);
    return c.body(null, 204);
  });

  app.delete("/api/v:version/invites/:code/target-users/:userId", (c) => {
    const g = requireInviteManager(c, PermissionFlags.ManageGuild);
    if (g instanceof Response) return g;
    updateTargets(g, (targets) => targets.filter((id) => id !== c.req.param("userId")));
    return c.body(null, 204);
  });

  for (const action of ["bulk-add", "bulk-delete"]) {
    app.post(`/api/v:version/invites/:code/target-users/${action}`, async (c) => {
      const g = requireInviteManager(c, PermissionFlags.ManageGuild);
      if (g instanceof Response) return g;
      const { user_ids: ids } = await readBody<{ user_ids: string[] }>(c);
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 1000) {
        return invalidFormBody(c, { user_ids: "Must be between 1 and 1000 in length." });
      }
      updateTargets(g, (targets) =>
        action === "bulk-add" ? [...targets, ...ids] : targets.filter((id) => !ids.includes(id)),
      );
      return c.body(null, 204);
    });
  }

  app.delete("/api/v:version/invites/:code", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const invite = ds.invites.findOneBy("code", c.req.param("code"));
    if (!invite) return unknownInvite(c);
    const payload = toAPIInvite(invite, ds);
    ds.invites.delete(invite.id);
    bus.publish({
      t: "INVITE_DELETE",
      guildId: invite.guild_snowflake,
      requiredIntents: Intents.GuildInvites,
      d: { channel_id: invite.channel_snowflake, guild_id: invite.guild_snowflake ?? undefined, code: invite.code },
    });
    if (invite.guild_snowflake) {
      recordAudit(ds, bus, {
        guildSnowflake: invite.guild_snowflake,
        actionType: AuditLogEvent.InviteDelete,
        actorSnowflake: auth.user?.snowflake ?? null,
        targetSnowflake: null,
        changes: [{ key: "code", old_value: invite.code }],
        reason: auditReason(c),
      });
    }
    return c.json(payload);
  });
}
