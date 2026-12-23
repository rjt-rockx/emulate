import type { DiscordStore } from "./store.js";
import type { DiscordChannel } from "./entities.js";
import { ChannelType, isThreadType, isVoiceType } from "./constants.js";

/** Discord permission bit flags (BigInt). */
export const PermissionFlags = {
  CreateInstantInvite: 1n << 0n,
  KickMembers: 1n << 1n,
  BanMembers: 1n << 2n,
  Administrator: 1n << 3n,
  ManageChannels: 1n << 4n,
  ManageGuild: 1n << 5n,
  AddReactions: 1n << 6n,
  ViewAuditLog: 1n << 7n,
  PrioritySpeaker: 1n << 8n,
  Stream: 1n << 9n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  SendTtsMessages: 1n << 12n,
  ManageMessages: 1n << 13n,
  EmbedLinks: 1n << 14n,
  AttachFiles: 1n << 15n,
  ReadMessageHistory: 1n << 16n,
  MentionEveryone: 1n << 17n,
  UseExternalEmojis: 1n << 18n,
  ViewGuildInsights: 1n << 19n,
  Connect: 1n << 20n,
  Speak: 1n << 21n,
  MuteMembers: 1n << 22n,
  DeafenMembers: 1n << 23n,
  MoveMembers: 1n << 24n,
  UseVad: 1n << 25n,
  ChangeNickname: 1n << 26n,
  ManageNicknames: 1n << 27n,
  ManageRoles: 1n << 28n,
  ManageWebhooks: 1n << 29n,
  ManageGuildExpressions: 1n << 30n,
  UseApplicationCommands: 1n << 31n,
  RequestToSpeak: 1n << 32n,
  ManageEvents: 1n << 33n,
  ManageThreads: 1n << 34n,
  CreatePublicThreads: 1n << 35n,
  CreatePrivateThreads: 1n << 36n,
  UseExternalStickers: 1n << 37n,
  SendMessagesInThreads: 1n << 38n,
  UseEmbeddedActivities: 1n << 39n,
  ModerateMembers: 1n << 40n,
  ViewCreatorMonetizationAnalytics: 1n << 41n,
  UseSoundboard: 1n << 42n,
  CreateGuildExpressions: 1n << 43n,
  CreateEvents: 1n << 44n,
  UseExternalSounds: 1n << 45n,
  SendVoiceMessages: 1n << 46n,
  // bit 47 is reserved/unassigned in the Discord documentation
  SetVoiceChannelStatus: 1n << 48n,
  SendPolls: 1n << 49n,
  UseExternalApps: 1n << 50n,
  PinMessages: 1n << 51n,
  BypassSlowmode: 1n << 52n,
} as const;

const ALL = Object.values(PermissionFlags).reduce((acc, bit) => acc | bit, 0n);

/**
 * Permissions allowed for a timed-out (communication_disabled) member.
 * Doc (permissions.mdx:308-310): a timed-out member temporarily loses all permissions
 * except VIEW_CHANNEL and READ_MESSAGE_HISTORY. Guild owners and ADMINISTRATOR holders
 * are exempt from this masking.
 */
const TIMEOUT_ALLOWED_PERMISSIONS = PermissionFlags.ViewChannel | PermissionFlags.ReadMessageHistory;

/** Return true when the member is currently timed out (communication_disabled_until is in the future). */
function isTimedOut(member: { communication_disabled_until?: string | null } | undefined): boolean {
  if (!member?.communication_disabled_until) return false;
  return new Date(member.communication_disabled_until) > new Date();
}

function parse(value: string | null | undefined): bigint {
  if (!value) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

/**
 * Compute a member's effective permissions in a channel, following Discord's algorithm:
 * guild owner and ADMINISTRATOR short-circuit to all permissions; otherwise base role
 * permissions are combined, then channel overwrites are applied in order (@everyone, then
 * the union of the member's role overwrites, then the member-specific overwrite).
 *
 * Timed-out members (communication_disabled_until in the future) have their effective
 * permissions collapsed to only VIEW_CHANNEL + READ_MESSAGE_HISTORY, unless they are
 * the guild owner or hold ADMINISTRATOR (permissions.mdx:308-310).
 *
 * Threads carry no overwrites of their own and use their parent channel's.
 */
export function computePermissions(ds: DiscordStore, userSnowflake: string, channelSnowflake: string): bigint {
  const target = ds.channels.findOneBy("snowflake", channelSnowflake);
  const channel = target && permissionChannel(ds, target);
  if (!channel) return 0n; // unknown channel is not a permission context (callers should 404 first)
  if (!channel.guild_snowflake) return ALL; // DM/group DM: everything allowed
  const guild = ds.guilds.findOneBy("snowflake", channel.guild_snowflake);
  if (!guild) return 0n;
  if (guild.owner_snowflake === userSnowflake) return ALL;

  const member = ds.members.findBy("guild_snowflake", guild.snowflake).find((m) => m.user_snowflake === userSnowflake);
  const everyoneRole = ds.roles.findOneBy("snowflake", guild.snowflake); // @everyone role id == guild id
  let base = parse(everyoneRole?.permissions);
  const memberRoleIds = new Set(member?.role_snowflakes ?? []);
  for (const role of ds.roles.findBy("guild_snowflake", guild.snowflake)) {
    if (memberRoleIds.has(role.snowflake)) base |= parse(role.permissions);
  }
  if (base & PermissionFlags.Administrator) return ALL;

  const overwrites = channel.permission_overwrites;
  const everyoneOw = overwrites.find((o) => o.id === guild.snowflake);
  if (everyoneOw) base = (base & ~parse(everyoneOw.deny)) | parse(everyoneOw.allow);

  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const ow of overwrites) {
    if (ow.type === 0 && memberRoleIds.has(ow.id)) {
      roleAllow |= parse(ow.allow);
      roleDeny |= parse(ow.deny);
    }
  }
  base = (base & ~roleDeny) | roleAllow;

  const memberOw = overwrites.find((o) => o.type === 1 && o.id === userSnowflake);
  if (memberOw) base = (base & ~parse(memberOw.deny)) | parse(memberOw.allow);

  // Timed-out members lose all permissions except VIEW_CHANNEL + READ_MESSAGE_HISTORY.
  // Guild owners and ADMINISTRATOR holders are already returned early above.
  if (isTimedOut(member)) base &= TIMEOUT_ALLOWED_PERMISSIONS;

  return base;
}

/**
 * Compute a member's guild-level permissions (no channel overwrites), for guild-wide actions
 * like kick/ban/manage-guild. Owner and ADMINISTRATOR short-circuit to all permissions.
 */
export function computeGuildPermissions(ds: DiscordStore, userSnowflake: string, guildSnowflake: string): bigint {
  const guild = ds.guilds.findOneBy("snowflake", guildSnowflake);
  if (!guild) return 0n;
  if (guild.owner_snowflake === userSnowflake) return ALL;
  const member = ds.members.findBy("guild_snowflake", guildSnowflake).find((m) => m.user_snowflake === userSnowflake);
  const everyoneRole = ds.roles.findOneBy("snowflake", guildSnowflake);
  let base = parse(everyoneRole?.permissions);
  const memberRoleIds = new Set(member?.role_snowflakes ?? []);
  for (const role of ds.roles.findBy("guild_snowflake", guildSnowflake)) {
    if (memberRoleIds.has(role.snowflake)) base |= parse(role.permissions);
  }
  if (base & PermissionFlags.Administrator) return ALL;
  // Timed-out members lose all permissions except VIEW_CHANNEL + READ_MESSAGE_HISTORY.
  if (isTimedOut(member)) base &= TIMEOUT_ALLOWED_PERMISSIONS;
  return base;
}

/** The channel whose overwrites apply: a thread's parent, otherwise the channel itself. */
function permissionChannel(ds: DiscordStore, channel: DiscordChannel): DiscordChannel {
  if (!isThreadType(channel.type) || !channel.parent_snowflake) return channel;
  return ds.channels.findOneBy("snowflake", channel.parent_snowflake) ?? channel;
}

/** Permissions a role grants together with @everyone, in a channel when one is given. */
export function computeRolePermissions(
  ds: DiscordStore,
  roleSnowflake: string,
  guildSnowflake: string,
  channel?: DiscordChannel,
): bigint {
  let perms =
    parse(ds.roles.findOneBy("snowflake", guildSnowflake)?.permissions) |
    parse(ds.roles.findOneBy("snowflake", roleSnowflake)?.permissions);
  if (perms & PermissionFlags.Administrator) return ALL;
  if (!channel) return perms;
  const overwrites = permissionChannel(ds, channel).permission_overwrites;
  for (const id of new Set([guildSnowflake, roleSnowflake])) {
    const ow = overwrites.find((o) => o.type === 0 && o.id === id);
    if (ow) perms = (perms & ~parse(ow.deny)) | parse(ow.allow);
  }
  return perms;
}

/** Drop everything a missing VIEW_CHANNEL, or CONNECT on voice and stage channels, implicitly denies. */
export function maskImplicitPermissions(perms: bigint, channel: DiscordChannel): bigint {
  if (!(perms & PermissionFlags.ViewChannel)) return 0n;
  if (isVoiceType(channel.type) && !(perms & PermissionFlags.Connect)) return PermissionFlags.ViewChannel;
  return perms;
}

/**
 * Whether a user can see a channel: they hold VIEW_CHANNEL, are connected to it (voice), or it is a
 * category with a visible child. Private threads are also limited to their members and MANAGE_THREADS.
 */
export function canViewChannel(ds: DiscordStore, userSnowflake: string, channel: DiscordChannel): boolean {
  if (!channel.guild_snowflake) return true;
  const perms = computePermissions(ds, userSnowflake, channel.snowflake);
  if (hasPermission(perms, PermissionFlags.ViewChannel)) {
    return (
      channel.type !== ChannelType.PrivateThread || canViewPrivateThread(ds, userSnowflake, channel.snowflake, perms)
    );
  }
  if (isVoiceType(channel.type)) {
    return ds.voiceStates
      .findBy("guild_snowflake", channel.guild_snowflake)
      .some((v) => v.user_snowflake === userSnowflake && v.channel_snowflake === channel.snowflake);
  }
  if (channel.type === ChannelType.GuildCategory) {
    return ds.channels
      .findBy("guild_snowflake", channel.guild_snowflake)
      .some((child) => child.parent_snowflake === channel.snowflake && canViewChannel(ds, userSnowflake, child));
  }
  return false;
}

/** Whether a user who can view the parent channel, where they hold `perms`, can also see a private thread in it. */
export function canViewPrivateThread(
  ds: DiscordStore,
  userSnowflake: string,
  threadSnowflake: string,
  perms: bigint,
): boolean {
  return (
    hasPermission(perms, PermissionFlags.ManageThreads) ||
    ds.threadMembers.findBy("thread_snowflake", threadSnowflake).some((m) => m.user_snowflake === userSnowflake)
  );
}

export function hasPermission(perms: bigint, flag: bigint): boolean {
  return (perms & PermissionFlags.Administrator) === PermissionFlags.Administrator || (perms & flag) === flag;
}

export const ALL_PERMISSIONS = ALL;
