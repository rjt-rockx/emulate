import type { DiscordMessage, DiscordPoll } from "./entities.js";
import { attachmentsAfterEdit, flagsAfterEdit, invalidFormBody, MessageFlags } from "./helpers.js";

/** The parts of a message body that every way of sending one (REST, webhook, interaction) handles alike. */

const MENTION_RE = /<@!?(\d+)>/g;
const ROLE_MENTION_RE = /<@&(\d+)>/g;

export function parseMentions(content: string): { users: string[]; roles: string[]; everyone: boolean } {
  const users = new Set<string>();
  const roles = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = MENTION_RE.exec(content)) !== null) users.add(m[1]);
  while ((m = ROLE_MENTION_RE.exec(content)) !== null) roles.add(m[1]);
  return { users: [...users], roles: [...roles], everyone: /@everyone\b|@here\b/.test(content) };
}

export interface AllowedMentions {
  parse?: string[];
  users?: string[];
  roles?: string[];
  replied_user?: boolean;
}

/**
 * Validate the `allowed_mentions` object against the documented rules:
 *  - `parse` is mutually exclusive with the matching explicit field ("users"/"roles"). Passing a
 *    falsy/empty explicit value alongside `parse` does NOT trigger an error.
 *  - `users` and `roles` are each capped at 100 ids.
 * Returns an `invalidFormBody` (50035) response when invalid, else null.
 */
export function validateAllowedMentions(
  c: Parameters<typeof invalidFormBody>[0],
  allowed: AllowedMentions | undefined,
): Response | null {
  if (!allowed) return null;
  const parse = allowed.parse;
  if (parse?.includes("users") && Array.isArray(allowed.users) && allowed.users.length > 0) {
    return invalidFormBody(c, { "allowed_mentions.users": "parse and users are mutually exclusive." });
  }
  if (parse?.includes("roles") && Array.isArray(allowed.roles) && allowed.roles.length > 0) {
    return invalidFormBody(c, { "allowed_mentions.roles": "parse and roles are mutually exclusive." });
  }
  if (Array.isArray(allowed.users) && allowed.users.length > 100) {
    return invalidFormBody(c, { "allowed_mentions.users": "Must be 100 or fewer in length." });
  }
  if (Array.isArray(allowed.roles) && allowed.roles.length > 100) {
    return invalidFormBody(c, { "allowed_mentions.roles": "Must be 100 or fewer in length." });
  }
  return null;
}

/**
 * Apply an `allowed_mentions` allow-list to the mentions parsed from content. When omitted,
 * every mention in the content pings (REST default). When present, only the categories in
 * `parse` ping, plus any ids explicitly whitelisted in `users`/`roles` that actually appear.
 * `repliedAuthor` is the author of the replied-to message; it is added to the user mentions
 * when `replied_user` is true (independent of whether they appear in the content).
 */
export function applyAllowedMentions(
  parsed: { users: string[]; roles: string[]; everyone: boolean },
  allowed: AllowedMentions | undefined,
  repliedAuthor?: string | null,
): { users: string[]; roles: string[]; everyone: boolean } {
  let result: { users: string[]; roles: string[]; everyone: boolean };
  if (!allowed) {
    result = { users: [...parsed.users], roles: [...parsed.roles], everyone: parsed.everyone };
  } else {
    const parse = allowed.parse;
    const users = (parse?.includes("users") ? parsed.users : (allowed.users ?? [])).filter((id) =>
      parsed.users.includes(id),
    );
    const roles = (parse?.includes("roles") ? parsed.roles : (allowed.roles ?? [])).filter((id) =>
      parsed.roles.includes(id),
    );
    const everyone = (parse?.includes("everyone") ?? false) && parsed.everyone;
    result = { users, roles, everyone };
  }
  // replied_user defaults to false; only when explicitly true do we mention the replied author.
  if (repliedAuthor && allowed?.replied_user === true && !result.users.includes(repliedAuthor)) {
    result.users.push(repliedAuthor);
  }
  return result;
}

/** A poll create request, with text-length and answer-count validation (50035). */
export function validatePollRequest(
  c: Parameters<typeof invalidFormBody>[0],
  poll: { question?: { text?: string }; answers?: unknown[]; duration?: number },
): Response | null {
  const answers = poll.answers ?? [];
  if (!Array.isArray(answers) || answers.length > 10) {
    return invalidFormBody(c, { "poll.answers": "Must be 10 or fewer in length." });
  }
  const questionText = poll.question?.text ?? "";
  if (questionText.length > 300) {
    return invalidFormBody(c, { "poll.question.text": "Must be 300 or fewer in length." });
  }
  for (let i = 0; i < answers.length; i++) {
    const a = answers[i] as { poll_media?: { text?: string } } | null;
    if (!a || typeof a !== "object") {
      return invalidFormBody(c, { [`poll.answers.${i}`]: "Only dictionaries may be used in a DictType." });
    }
    const text = a.poll_media?.text ?? "";
    if (text.length > 55) {
      return invalidFormBody(c, { [`poll.answers.${i}.poll_media.text`]: "Must be 55 or fewer in length." });
    }
  }
  // Duration must be <= 768 hours (32 days).
  if (typeof poll.duration === "number" && poll.duration > 768) {
    return invalidFormBody(c, { "poll.duration": "Must be 768 or fewer in length." });
  }
  return null;
}

/** The stored form of a poll create request: numbered answers and an expiry (24 hours unless given). */
export function normalizePoll(raw: unknown): DiscordPoll | null {
  if (!raw || typeof raw !== "object") return null;
  const poll = raw as DiscordPoll & { duration?: number };
  const durationHours = typeof poll.duration === "number" ? poll.duration : 24;
  // Discord assigns each answer a 1-indexed answer_id; the create request omits it.
  const answers = (poll.answers ?? []).map((a, i) => ({ ...a, answer_id: a.answer_id ?? i + 1 }));
  return { ...poll, answers, expiry: new Date(Date.now() + durationHours * 3600_000).toISOString() };
}

/** The columns an interaction or webhook edit changes. Null clears a field; editing a deferred reply ends its "thinking" state. */
export function messageEdit(
  message: DiscordMessage,
  body: Record<string, unknown>,
  uploaded: Array<Record<string, unknown>>,
): Partial<DiscordMessage> {
  const patch: Partial<DiscordMessage> = {
    edited_timestamp: new Date().toISOString(),
    flags: flagsAfterEdit(message.flags, body.flags) & ~MessageFlags.Loading,
  };
  if (typeof body.content === "string" || body.content === null)
    Object.assign(patch, { content: body.content ?? "" }, mentionColumns(body));
  if (body.embeds !== undefined) patch.embeds = (body.embeds as unknown[]) ?? [];
  if (body.components !== undefined) patch.components = (body.components as unknown[]) ?? [];
  const attachments = attachmentsAfterEdit(message.attachments, body, uploaded);
  if (attachments) patch.attachments = attachments;
  // A poll can be added only while filling in a deferred response.
  if (body.poll === null) patch.poll = null;
  else if (body.poll && message.flags & MessageFlags.Loading) patch.poll = normalizePoll(body.poll);
  return patch;
}

/** Refuse a Components V2 message that also has content, embeds, a poll or stickers (50035). */
export function validateComponentsV2(
  c: Parameters<typeof invalidFormBody>[0],
  message: { flags?: unknown; content?: unknown; embeds?: unknown; poll?: unknown; sticker_snowflakes?: string[] },
): Response | null {
  if ((Number(message.flags) & MessageFlags.IsComponentsV2) === 0) return null;
  const offending: Record<string, string> = {};
  if (message.content) offending.content = "Cannot be used with IS_COMPONENTS_V2.";
  if (Array.isArray(message.embeds) && message.embeds.length > 0)
    offending.embeds = "Cannot be used with IS_COMPONENTS_V2.";
  if (message.poll) offending.poll = "Cannot be used with IS_COMPONENTS_V2.";
  if (message.sticker_snowflakes?.length) offending.sticker_ids = "Cannot be used with IS_COMPONENTS_V2.";
  return Object.keys(offending).length > 0 ? invalidFormBody(c, offending) : null;
}

/** Who a body's content mentions, as the message columns that store it. */
export function mentionColumns(
  body: Record<string, unknown>,
): Pick<DiscordMessage, "mention_snowflakes" | "mention_role_snowflakes" | "mention_everyone"> {
  const content = typeof body.content === "string" ? body.content : "";
  const mentions = applyAllowedMentions(
    parseMentions(content),
    (body.allowed_mentions as AllowedMentions | null | undefined) ?? undefined,
  );
  return {
    mention_snowflakes: mentions.users,
    mention_role_snowflakes: mentions.roles,
    mention_everyone: mentions.everyone,
  };
}

/** The same mentions, as input for `createMessage`. */
export function mentionInput(body: Record<string, unknown>): {
  mentionSnowflakes: string[];
  mentionRoleSnowflakes: string[];
  mentionEveryone: boolean;
} {
  const columns = mentionColumns(body);
  return {
    mentionSnowflakes: columns.mention_snowflakes,
    mentionRoleSnowflakes: columns.mention_role_snowflakes,
    mentionEveryone: columns.mention_everyone,
  };
}
