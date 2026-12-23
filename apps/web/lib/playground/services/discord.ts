import type { ConsoleService } from "./types";

const bot = { Authorization: "Bot test_bot_token" };
const botJson = { ...bot, "Content-Type": "application/json" };

/** Ready-made Discord requests for the request console: guilds, channels, messages, and simulated users. */
export const discord: ConsoleService = {
  name: "discord",
  label: "Discord",
  description:
    "Discord REST API: guilds, channels, messages, reactions, and threads. The Gateway WebSocket needs the CLI or createEmulator, because a browser tab cannot accept connections.",
  variables: [
    { name: "guild_id", label: "Guild id", hint: "Filled in when you run List guilds." },
    { name: "channel_id", label: "Channel id", hint: "Filled in when you run List channels." },
    { name: "message_id", label: "Message id", hint: "Filled in when you run Send message." },
    { name: "owner_id", label: "Owner id", hint: "Filled in when you run Show guild." },
  ],
  groups: [
    {
      title: "Bot",
      presets: [
        {
          label: "Show current user",
          description: "Returns the bot user the seeded token belongs to.",
          method: "GET",
          path: "/api/v10/users/@me",
          headers: bot,
        },
        {
          label: "List guilds",
          description: "Lists the bot's guilds and keeps the id of the first one in guild_id.",
          method: "GET",
          path: "/api/v10/users/@me/guilds",
          headers: bot,
          captures: { guild_id: "0.id" },
        },
        {
          label: "Show guild",
          description: "Returns the guild and keeps the id of its owner, the developer user, in owner_id.",
          method: "GET",
          path: "/api/v10/guilds/{{guild_id}}",
          headers: bot,
          captures: { owner_id: "owner_id" },
        },
      ],
    },
    {
      title: "Channels and messages",
      presets: [
        {
          label: "List channels",
          description: "Lists the guild's channels and keeps the id of the first text channel in channel_id.",
          method: "GET",
          path: "/api/v10/guilds/{{guild_id}}/channels",
          headers: bot,
          captures: { channel_id: "1.id" },
        },
        {
          label: "Send message",
          description: "Posts a message as the bot and keeps its id in message_id.",
          method: "POST",
          path: "/api/v10/channels/{{channel_id}}/messages",
          headers: botJson,
          body: JSON.stringify({ content: "Hello from the emulator." }, null, 2),
          captures: { message_id: "id" },
        },
        {
          label: "Edit message",
          description: "Changes the content of the message named by message_id.",
          method: "PATCH",
          path: "/api/v10/channels/{{channel_id}}/messages/{{message_id}}",
          headers: botJson,
          body: JSON.stringify({ content: "Edited in the playground." }, null, 2),
        },
        {
          label: "Start thread",
          description: "Starts a public thread from the message named by message_id.",
          method: "POST",
          path: "/api/v10/channels/{{channel_id}}/messages/{{message_id}}/threads",
          headers: botJson,
          body: JSON.stringify({ name: "Follow-up" }, null, 2),
        },
        {
          label: "List messages",
          description: "Returns the channel's messages, newest first.",
          method: "GET",
          path: "/api/v10/channels/{{channel_id}}/messages",
          headers: bot,
        },
      ],
    },
    {
      title: "Simulated users",
      presets: [
        {
          label: "Post as a user",
          description: "Posts a message as the seeded developer user, which a connected bot would receive.",
          method: "POST",
          path: "/__emulate/messages",
          headers: botJson,
          body: JSON.stringify(
            { channel_id: "{{channel_id}}", author_id: "{{owner_id}}", content: "Is anyone around?" },
            null,
            2,
          ),
        },
      ],
    },
  ],
};
