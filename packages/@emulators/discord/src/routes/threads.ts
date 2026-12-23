import type { DiscordRouteContext } from "../context.js";
import { getDiscordStore, type DiscordStore } from "../store.js";
import {
  requireBot,
  requireUser,
  requireChannel,
  requireMessage,
  notFound,
  invalidFormBody,
  snowflake,
  toAPIChannel,
  toAPIMember,
  toAPIMessage,
  redactMessageContent,
  parseMessageBody,
  parsePagination,
  recordAudit,
  AuditLogEvent,
  requirePermission,
  discordError,
  MessageFlags,
} from "../helpers.js";
import { createMessage } from "../factories.js";
import { mentionInput, validateComponentsV2 } from "../messageBody.js";
import { Intents } from "../gateway/intents.js";
import type { DiscordChannel } from "../entities.js";
import { PermissionFlags } from "../permissions.js";
import { ChannelType, isThreadType, isForumType, AUTO_ARCHIVE_DURATIONS } from "../constants.js";

/** Parent channel types that can spawn threads: text, announcement, forum, media. */
const THREADABLE_PARENT_TYPES = new Set<number>([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);
/** Valid thread types for Start Thread without Message. */
const VALID_THREAD_TYPES = new Set<number>([
  ChannelType.AnnouncementThread,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
]);

/** Flags a client may set on a forum post's message. */
const FORUM_MESSAGE_SETTABLE_FLAGS =
  MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications | MessageFlags.IsComponentsV2;

/** Build the current user's thread-member object as attached to a freshly created thread. */
function selfThreadMember(threadSnowflake: string, userSnowflake: string, joinedAt: string): Record<string, unknown> {
  return { id: threadSnowflake, user_id: userSnowflake, join_timestamp: joinedAt, flags: 0 };
}

/** Serialize a thread member, optionally nesting the guild member object when with_member is set. */
function threadMemberPayload(
  ds: DiscordStore,
  thread: DiscordChannel,
  userSnowflake: string,
  joinedAt: string,
  withMember: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: thread.snowflake,
    user_id: userSnowflake,
    join_timestamp: joinedAt,
    flags: 0,
  };
  if (withMember && thread.guild_snowflake) {
    const gm = ds.members
      .findBy("guild_snowflake", thread.guild_snowflake)
      .find((m) => m.user_snowflake === userSnowflake);
    if (gm) payload.member = toAPIMember(gm, ds);
  }
  return payload;
}

function addThreadMember(ds: DiscordStore, threadSnowflake: string, userSnowflake: string): void {
  const exists = ds.threadMembers
    .findBy("thread_snowflake", threadSnowflake)
    .some((m) => m.user_snowflake === userSnowflake);
  if (exists) return;
  ds.threadMembers.insert({
    thread_snowflake: threadSnowflake,
    user_snowflake: userSnowflake,
    joined_at: new Date().toISOString(),
  });
  const thread = ds.channels.findOneBy("snowflake", threadSnowflake);
  if (thread) ds.channels.update(thread.id, { member_count: (thread.member_count ?? 0) + 1 });
}

function createThread(
  ds: DiscordStore,
  parent: DiscordChannel,
  ownerSnowflake: string,
  body: Record<string, unknown>,
  opts: { type: number; snowflake?: string; messageCount?: number; totalMessageSent?: number },
): DiscordChannel {
  const now = new Date().toISOString();
  // Threads in thread-only channels copy the parent's default_thread_rate_limit_per_user when no explicit rate is sent.
  const rateLimit =
    typeof body.rate_limit_per_user === "number"
      ? body.rate_limit_per_user
      : isForumType(parent.type)
        ? (parent.default_thread_rate_limit_per_user ?? 0)
        : 0;
  return ds.channels.insert({
    snowflake: opts.snowflake ?? snowflake(),
    guild_snowflake: parent.guild_snowflake,
    type: opts.type,
    name: typeof body.name === "string" ? body.name : "thread",
    position: 0,
    topic: null,
    nsfw: false,
    last_message_snowflake: null,
    parent_snowflake: parent.snowflake,
    rate_limit_per_user: rateLimit,
    bitrate: null,
    user_limit: null,
    permission_overwrites: [],
    recipient_snowflakes: [],
    owner_snowflake: ownerSnowflake,
    thread_metadata: {
      archived: false,
      auto_archive_duration:
        typeof body.auto_archive_duration === "number"
          ? body.auto_archive_duration
          : (parent.default_auto_archive_duration ?? 1440),
      archive_timestamp: now,
      locked: false,
      create_timestamp: now,
      ...(opts.type === ChannelType.PrivateThread && typeof body.invitable === "boolean"
        ? { invitable: body.invitable }
        : {}),
    },
    message_count: opts.messageCount ?? 0,
    total_message_sent: opts.totalMessageSent ?? opts.messageCount ?? 0,
    member_count: 0,
    applied_tags: Array.isArray(body.applied_tags) ? (body.applied_tags as string[]) : [],
  });
}

export function threadsRoutes(ctx: DiscordRouteContext): void {
  const { app, store, bus, baseUrl } = ctx;

  // Thread search within a (forum/media) channel. Minimal result set; the endpoint exists and
  // conforms to the spec's ThreadSearchResponse shape.
  app.get("/api/v:version/channels/:channelId/threads/search", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const channel = requireChannel(c, ds, c.req.param("channelId"));
    if (channel instanceof Response) return channel;
    return c.json({ threads: [], members: [], has_more: false, total_results: 0 });
  });

  const emitThreadMembers = (threadId: string, change: { added?: string[]; removed?: string[] }): void => {
    const ds = getDiscordStore(store);
    const thread = ds.channels.findOneBy("snowflake", threadId);
    if (!thread) return;
    const d: Record<string, unknown> = {
      id: threadId,
      guild_id: thread.guild_snowflake ?? undefined,
      member_count: thread.member_count ?? 0,
    };
    // Being added to a private thread is how a member learns that it exists.
    if (thread.type === ChannelType.PrivateThread) {
      for (const userId of change.added ?? []) {
        bus.publish({
          t: "THREAD_CREATE",
          guildId: thread.guild_snowflake,
          requiredIntents: Intents.Guilds,
          targetUserId: userId,
          d: { ...toAPIChannel(thread, ds), member: selfThreadMember(threadId, userId, new Date().toISOString()) },
        });
      }
    }
    if (change.added?.length) {
      d.added_members = change.added.map((userId) => {
        const m = ds.threadMembers.findBy("thread_snowflake", threadId).find((tm) => tm.user_snowflake === userId);
        return { id: threadId, user_id: userId, join_timestamp: m?.joined_at ?? new Date().toISOString(), flags: 0 };
      });
    }
    if (change.removed?.length) d.removed_member_ids = change.removed;
    bus.publish({ t: "THREAD_MEMBERS_UPDATE", guildId: thread.guild_snowflake, requiredIntents: Intents.Guilds, d });
  };

  // Finalize a freshly created thread: auto-join the creator, attach the current-user thread
  // member to the payload, fire THREAD_CREATE + audit, and return 201.
  const finishThread = (
    c: Parameters<Parameters<typeof app.post>[1]>[0],
    ds: DiscordStore,
    thread: DiscordChannel,
    creatorSnowflake: string,
    extra?: Record<string, unknown>,
  ) => {
    addThreadMember(ds, thread.snowflake, creatorSnowflake);
    const joined = ds.threadMembers
      .findBy("thread_snowflake", thread.snowflake)
      .find((m) => m.user_snowflake === creatorSnowflake);
    const payload = toAPIChannel(ds.channels.findOneBy("snowflake", thread.snowflake)!, ds);
    // The create endpoints return the current user's thread-member object on the channel.
    (payload as { member?: unknown }).member = selfThreadMember(
      thread.snowflake,
      creatorSnowflake,
      joined?.joined_at ?? new Date().toISOString(),
    );
    // `extra` (a forum post's message) is only for the caller; bots get the message from MESSAGE_CREATE.
    bus.publish({
      t: "THREAD_CREATE",
      guildId: thread.guild_snowflake,
      requiredIntents: Intents.Guilds,
      d: { ...payload, newly_created: true },
    });
    if (extra) Object.assign(payload, extra);
    if (thread.guild_snowflake) {
      recordAudit(ds, bus, {
        guildSnowflake: thread.guild_snowflake,
        actionType: AuditLogEvent.ThreadCreate,
        actorSnowflake: creatorSnowflake,
        targetSnowflake: thread.snowflake,
        changes: [{ key: "name", new_value: thread.name }],
      });
    }
    return c.json(payload, 201);
  };

  // Start Thread from Message: text (0) -> PUBLIC_THREAD (11); announcement (5) -> ANNOUNCEMENT_THREAD (10).
  // The created thread shares the id of the source message. Forum/media parents are rejected.
  const startThreadFromMessage = async (
    c: Parameters<Parameters<typeof app.post>[1]>[0],
    parentChannelId: string,
    messageId: string,
  ) => {
    const g = requireUser(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    // Read before the lookups, so an edit or delete that lands meanwhile is not overwritten or missed.
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parent = requireChannel(c, ds, parentChannelId);
    if (parent instanceof Response) return parent;
    const message = requireMessage(c, ds, parentChannelId, messageId);
    if (message instanceof Response) return message;
    // Only text and announcement parents may spawn a thread from a message.
    if (parent.type !== 0 && parent.type !== 5) {
      return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    }
    if (ds.channels.findOneBy("snowflake", messageId)) {
      // A message can only have a single thread created from it.
      return invalidFormBody(c, { message_id: "A thread has already been created for this message" });
    }
    // T-1: Start Thread requires SEND_MESSAGES in the parent channel.
    const deniedStart = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.SendMessages, {
      channelId: parentChannelId,
    });
    if (deniedStart) return deniedStart;
    // T-3: auto_archive_duration must be one of {60,1440,4320,10080}.
    if (
      body.auto_archive_duration !== undefined &&
      body.auto_archive_duration !== null &&
      !AUTO_ARCHIVE_DURATIONS.has(body.auto_archive_duration as number)
    ) {
      return invalidFormBody(c, { auto_archive_duration: "Must be one of 60, 1440, 4320, 10080." });
    }
    const threadType =
      parent.type === ChannelType.GuildAnnouncement ? ChannelType.AnnouncementThread : ChannelType.PublicThread;
    const thread = createThread(ds, parent, auth.user!.snowflake, body, { type: threadType, snowflake: messageId });
    const response = finishThread(c, ds, thread, auth.user!.snowflake);
    ds.messages.update(message.id, { flags: message.flags | MessageFlags.HasThread });
    const payload = toAPIMessage(ds.messages.findOneBy("snowflake", messageId)!, ds);
    bus.publish({
      t: "MESSAGE_UPDATE",
      guildId: message.guild_snowflake,
      requiredIntents: message.guild_snowflake ? Intents.GuildMessages : Intents.DirectMessages,
      d: payload,
      redactedData: redactMessageContent(payload),
      messageAuthorId: message.author_snowflake,
      messageMentionIds: message.mention_snowflakes,
    });
    return response;
  };

  // Start Thread without Message (text 0 / announcement 5) and Start Thread in Forum/Media (15/16).
  const startThreadWithoutMessage = async (
    c: Parameters<Parameters<typeof app.post>[1]>[0],
    parentChannelId: string,
  ) => {
    const g = requireUser(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const parent = requireChannel(c, ds, parentChannelId);
    if (parent instanceof Response) return parent;
    // Voice (2), category (4), DM (1/3), and other non-threadable parents are rejected.
    if (!THREADABLE_PARENT_TYPES.has(parent.type)) {
      return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    }
    // A forum post may carry files, so accept multipart/form-data too.
    const { body, attachments: uploaded } = await parseMessageBody(c, baseUrl, parentChannelId);
    // T-1: Start Thread requires SEND_MESSAGES in the parent channel.
    const deniedStart = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.SendMessages, {
      channelId: parentChannelId,
    });
    if (deniedStart) return deniedStart;
    // T-3: auto_archive_duration must be one of {60,1440,4320,10080}.
    if (
      body.auto_archive_duration !== undefined &&
      body.auto_archive_duration !== null &&
      !AUTO_ARCHIVE_DURATIONS.has(body.auto_archive_duration as number)
    ) {
      return invalidFormBody(c, { auto_archive_duration: "Must be one of 60, 1440, 4320, 10080." });
    }

    if (isForumType(parent.type)) {
      // Forum/media: a message is created with the same id as the thread; the type is PUBLIC_THREAD.
      const msgParams = (body.message as Record<string, unknown> | undefined) ?? {};
      const hasContent =
        typeof msgParams.content === "string" ||
        Array.isArray(msgParams.embeds) ||
        Array.isArray(msgParams.sticker_ids) ||
        Array.isArray(msgParams.components);
      if (uploaded.length === 0 && (!body.message || !hasContent)) {
        return invalidFormBody(c, {
          message: "You must provide at least one of content, embeds, sticker_ids, components, or files[n]",
        });
      }
      // T-5: if the parent forum has REQUIRE_TAG, require >= 1 applied_tags.
      const REQUIRE_TAG_FLAG = 1 << 4; // 16
      if ((parent.flags ?? 0) & REQUIRE_TAG_FLAG) {
        const tags = Array.isArray(body.applied_tags) ? body.applied_tags : [];
        if (tags.length === 0) {
          return invalidFormBody(c, { applied_tags: "This forum requires at least one tag." });
        }
      }
      // T-5: cap applied_tags at 5.
      if (Array.isArray(body.applied_tags) && (body.applied_tags as unknown[]).length > 5) {
        return invalidFormBody(c, { applied_tags: "Must be 5 or fewer in length." });
      }
      const messageInput = {
        content: typeof msgParams.content === "string" ? msgParams.content : "",
        embeds: Array.isArray(msgParams.embeds) ? (msgParams.embeds as unknown[]) : [],
        flags: (typeof msgParams.flags === "number" ? msgParams.flags : 0) & FORUM_MESSAGE_SETTABLE_FLAGS,
      };
      const stickerSnowflakes = Array.isArray(msgParams.sticker_ids) ? (msgParams.sticker_ids as string[]) : [];
      const v2Error = validateComponentsV2(c, { ...messageInput, sticker_snowflakes: stickerSnowflakes });
      if (v2Error) return v2Error;
      // C-1: message_count excludes the initial message (0); total_message_sent counts it (1).
      const thread = createThread(ds, parent, auth.user!.snowflake, body, {
        type: ChannelType.PublicThread,
        messageCount: 0,
        totalMessageSent: 1,
      });
      const message = createMessage(ds, {
        snowflake: thread.snowflake,
        channelSnowflake: thread.snowflake,
        guildSnowflake: thread.guild_snowflake,
        authorSnowflake: auth.user!.snowflake,
        ...messageInput,
        components: Array.isArray(msgParams.components) ? (msgParams.components as unknown[]) : [],
        stickerSnowflakes,
        attachments: uploaded,
        ...mentionInput(msgParams),
      });
      const payload = toAPIMessage(message, ds);
      const response = finishThread(c, ds, thread, auth.user!.snowflake, { message: payload });
      // After THREAD_CREATE, because clients drop messages in channels they do not know yet.
      bus.publish({
        t: "MESSAGE_CREATE",
        guildId: thread.guild_snowflake,
        requiredIntents: thread.guild_snowflake ? Intents.GuildMessages : Intents.DirectMessages,
        d: payload,
        redactedData: redactMessageContent(payload),
        messageAuthorId: message.author_snowflake,
        messageMentionIds: message.mention_snowflakes,
      });
      return response;
    }

    // Text/announcement: type defaults to PRIVATE_THREAD (12) to match legacy behavior.
    // T-4: type must be 10, 11, or 12; reject any other value with 50035.
    const threadType = typeof body.type === "number" ? body.type : ChannelType.PrivateThread;
    if (!VALID_THREAD_TYPES.has(threadType)) {
      return invalidFormBody(c, { type: "Must be a thread type (10, 11, or 12)." });
    }
    const thread = createThread(ds, parent, auth.user!.snowflake, body, { type: threadType });
    return finishThread(c, ds, thread, auth.user!.snowflake);
  };

  app.post("/api/v:version/channels/:channelId/messages/:messageId/threads", (c) =>
    startThreadFromMessage(c, c.req.param("channelId"), c.req.param("messageId")),
  );
  app.post("/api/v:version/channels/:channelId/threads", (c) => startThreadWithoutMessage(c, c.req.param("channelId")));

  // Active threads in a guild.
  app.get("/api/v:version/guilds/:guildId/threads/active", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const guildId = c.req.param("guildId");
    const threads = ds.channels
      .findBy("guild_snowflake", guildId)
      .filter((ch) => isThreadType(ch.type) && !ch.thread_metadata?.archived);
    const members = threads.flatMap((t) =>
      ds.threadMembers.findBy("thread_snowflake", t.snowflake).map((m) => ({
        id: t.snowflake,
        user_id: m.user_snowflake,
        join_timestamp: m.joined_at,
        flags: 0,
      })),
    );
    return c.json({ threads: threads.map((t) => toAPIChannel(t, ds)), members, has_more: false });
  });

  // Thread members.
  app.put("/api/v:version/channels/:threadId/thread-members/@me", (c) => {
    const g = requireUser(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const threadId = c.req.param("threadId");
    const ch = ds.channels.findOneBy("snowflake", threadId);
    if (!ch) return notFound(c);
    // T-6: channel must be a thread and not archived for mutations.
    const isThread = isThreadType(ch.type);
    if (!isThread) return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    if (ch.thread_metadata?.archived) return discordError(c, 403, "Thread is archived", 50083);
    // T-1: ability to send in the thread.
    const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.SendMessagesInThreads, {
      channelId: threadId,
    });
    if (denied) return denied;
    addThreadMember(ds, threadId, auth.user!.snowflake);
    emitThreadMembers(threadId, { added: [auth.user!.snowflake] });
    return new Response(null, { status: 204 });
  });

  app.put("/api/v:version/channels/:threadId/thread-members/:userId", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const threadId = c.req.param("threadId");
    const ch = ds.channels.findOneBy("snowflake", threadId);
    if (!ch) return notFound(c);
    // T-6: channel must be a thread and not archived for mutations.
    const isThread = isThreadType(ch.type);
    if (!isThread) return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    if (ch.thread_metadata?.archived) return discordError(c, 403, "Thread is archived", 50083);
    // T-1: ability to send in the thread (SEND_MESSAGES_IN_THREADS).
    const denied = requirePermission(c, store, auth.user?.snowflake, PermissionFlags.SendMessagesInThreads, {
      channelId: threadId,
    });
    if (denied) return denied;
    addThreadMember(ds, threadId, c.req.param("userId"));
    emitThreadMembers(threadId, { added: [c.req.param("userId")] });
    return new Response(null, { status: 204 });
  });

  const removeMember = (
    c: Parameters<Parameters<typeof app.delete>[1]>[0],
    userId: string,
    callerSnowflake?: string,
  ) => {
    const ds = getDiscordStore(store);
    const threadId = c.req.param("threadId");
    const ch = ds.channels.findOneBy("snowflake", threadId);
    if (!ch) return notFound(c);
    // T-6: channel must be a thread and not archived for mutations.
    const isThread = isThreadType(ch.type);
    if (!isThread) return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    if (ch.thread_metadata?.archived) return discordError(c, 403, "Thread is archived", 50083);
    // T-1: Remove Thread Member requires MANAGE_THREADS (unless removing self).
    if (callerSnowflake && callerSnowflake !== userId) {
      const denied = requirePermission(c, store, callerSnowflake, PermissionFlags.ManageThreads, {
        channelId: threadId,
      });
      if (denied) return denied;
    }
    const member = ds.threadMembers.findBy("thread_snowflake", threadId).find((m) => m.user_snowflake === userId);
    if (member) {
      ds.threadMembers.delete(member.id);
      const thread = ds.channels.findOneBy("snowflake", threadId);
      if (thread) ds.channels.update(thread.id, { member_count: Math.max(0, (thread.member_count ?? 1) - 1) });
      emitThreadMembers(threadId, { removed: [userId] });
    }
    return new Response(null, { status: 204 });
  };

  app.delete("/api/v:version/channels/:threadId/thread-members/@me", (c) => {
    const g = requireUser(c, store);
    if (g instanceof Response) return g;
    const { auth } = g;
    return removeMember(c, auth.user!.snowflake, auth.user!.snowflake);
  });
  app.delete("/api/v:version/channels/:threadId/thread-members/:userId", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth } = g;
    return removeMember(c, c.req.param("userId"), auth.user?.snowflake);
  });

  app.get("/api/v:version/channels/:threadId/thread-members", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const threadId = c.req.param("threadId");
    const thread = requireChannel(c, ds, threadId);
    if (thread instanceof Response) return thread;
    // T-6: channel must be a thread (reads are allowed even on archived threads).
    const isThread = isThreadType(thread.type);
    if (!isThread) return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    const withMember = c.req.query("with_member") === "true";
    const after = c.req.query("after");
    const limitRaw = Number(c.req.query("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 100;
    let rows = ds.threadMembers.findBy("thread_snowflake", threadId);
    // with_member paginates the results (by user id) per the docs.
    if (withMember) {
      rows = [...rows].sort((a, b) => (BigInt(a.user_snowflake) < BigInt(b.user_snowflake) ? -1 : 1));
      if (after) rows = rows.filter((m) => BigInt(m.user_snowflake) > BigInt(after));
      rows = rows.slice(0, limit);
    }
    const members = rows.map((m) => threadMemberPayload(ds, thread, m.user_snowflake, m.joined_at, withMember));
    return c.json(members);
  });

  // Single thread member.
  app.get("/api/v:version/channels/:threadId/thread-members/:userId", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const threadId = c.req.param("threadId");
    const userId = c.req.param("userId");
    const thread = requireChannel(c, ds, threadId);
    if (thread instanceof Response) return thread;
    // T-6: channel must be a thread.
    const isThread = isThreadType(thread.type);
    if (!isThread) return invalidFormBody(c, { channel_id: "Cannot execute action on this channel type" });
    const member = ds.threadMembers.findBy("thread_snowflake", threadId).find((m) => m.user_snowflake === userId);
    if (!member) return notFound(c);
    const withMember = c.req.query("with_member") === "true";
    return c.json(threadMemberPayload(ds, thread, member.user_snowflake, member.joined_at, withMember));
  });

  // Archived threads under a channel, newest first: paged by archive time, or by id for the joined-only list.
  const archivedList = (
    c: Parameters<Parameters<typeof app.get>[1]>[0],
    channelId: string,
    type: number,
    userId: string | undefined,
    joinedOnly = false,
  ) => {
    const ds = getDiscordStore(store);
    const page = parsePagination(c, { defaultLimit: 50, maxLimit: 100 });
    const position = (t: DiscordChannel) =>
      joinedOnly ? BigInt(t.snowflake) : Date.parse(t.thread_metadata!.archive_timestamp);
    let before: bigint | number | undefined;
    if (page.before !== undefined) {
      const timestamp = Date.parse(page.before);
      if (joinedOnly ? !/^\d+$/.test(page.before) : Number.isNaN(timestamp)) {
        return invalidFormBody(c, { before: joinedOnly ? "Value is not snowflake." : "Invalid ISO8601 timestamp." });
      }
      before = joinedOnly ? BigInt(page.before) : timestamp;
    }
    const membership = (t: DiscordChannel) =>
      ds.threadMembers.findBy("thread_snowflake", t.snowflake).find((m) => m.user_snowflake === userId);
    const matching = ds.channels
      .findBy("parent_snowflake", channelId)
      .filter((ch) => ch.type === type && ch.thread_metadata?.archived)
      .filter((t) => (!joinedOnly || membership(t)) && (before === undefined || position(t) < before))
      .sort((a, b) => (position(a) < position(b) ? 1 : -1));
    const threads = matching.slice(0, page.limit);
    const members = threads.flatMap((t) => {
      const m = membership(t);
      return m ? [{ id: t.snowflake, user_id: m.user_snowflake, join_timestamp: m.joined_at, flags: 0 }] : [];
    });
    return c.json({
      threads: threads.map((t) => toAPIChannel(t, ds)),
      members,
      has_more: matching.length > threads.length,
    });
  };

  app.get("/api/v:version/channels/:channelId/threads/archived/public", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    const channelId = c.req.param("channelId");
    const parent = ds.channels.findOneBy("snowflake", channelId);
    if (!parent) return notFound(c);
    // C-2: GUILD_ANNOUNCEMENT (5) returns ANNOUNCEMENT_THREAD (10); text returns PUBLIC_THREAD (11).
    const publicThreadType =
      parent.type === ChannelType.GuildAnnouncement ? ChannelType.AnnouncementThread : ChannelType.PublicThread;
    return archivedList(c, channelId, publicThreadType, auth.user?.snowflake);
  });

  app.get("/api/v:version/channels/:channelId/threads/archived/private", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    if (!ds.channels.findOneBy("snowflake", c.req.param("channelId"))) return notFound(c);
    return archivedList(c, c.req.param("channelId"), ChannelType.PrivateThread, auth.user?.snowflake);
  });

  app.get("/api/v:version/channels/:channelId/users/@me/threads/archived/private", (c) => {
    const g = requireUser(c, store);
    if (g instanceof Response) return g;
    const { auth, ds } = g;
    if (!ds.channels.findOneBy("snowflake", c.req.param("channelId"))) return notFound(c);
    return archivedList(c, c.req.param("channelId"), ChannelType.PrivateThread, auth.user!.snowflake, true);
  });
}
