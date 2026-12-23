import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv, Hono, Store } from "@emulators/core";
import {
  createDiscordTestApp,
  api,
  botHeaders,
  bearerHeaders,
  json,
  seededIds,
  TEST_BASE_URL,
  type SeededIds,
} from "./helpers.js";
import { createChannel, createMessage, createUser, addGuildMember } from "../factories.js";
import type { GatewayEvent } from "../gateway/dispatcher.js";
import { getDiscordRuntime } from "../runtime.js";
import { seedFromConfig } from "../seed.js";
import { getDiscordStore, type DiscordStore } from "../store.js";

interface Named {
  id: string;
  name: string;
}

describe("guild, channel and command lifecycle", () => {
  let app: Hono<AppEnv>;
  let store: Store;
  let ds: DiscordStore;
  let ids: SeededIds;
  let events: GatewayEvent[];
  let unsubscribe: () => void;

  beforeEach(() => {
    ({ app, store } = createDiscordTestApp());
    ds = getDiscordStore(store);
    ids = seededIds(store);
    events = [];
    unsubscribe = getDiscordRuntime(store).bus.subscribe((event) => events.push(event));
  });
  afterEach(() => unsubscribe());

  const send = (method: string, path: string, body?: unknown, headers = botHeaders()) =>
    app.request(api(path), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const sent = (t: string) => events.filter((event) => event.t === t);

  it("announces each moved role and channel on its own", async () => {
    const role = await json<Named>(await send("POST", `/guilds/${ids.guild}/roles`, { name: "A" }));
    events = [];
    await send("PATCH", `/guilds/${ids.guild}/roles`, [
      { id: role.id, position: 9 },
      { id: ids.guild, position: 0 },
    ]);
    expect(sent("GUILD_ROLE_UPDATE").map((event) => event.d)).toMatchObject([
      { guild_id: ids.guild, role: { id: role.id, position: 9 } },
    ]);
    await send("PATCH", `/guilds/${ids.guild}/channels`, [{ id: ids.general, position: 7 }]);
    expect(sent("CHANNEL_UPDATE").map((event) => event.d)).toMatchObject([{ id: ids.general, position: 7 }]);
  });

  it("tells kicked, banned and pruned users that they left, and keeps the member list right", async () => {
    const users = ["a", "b", "c", "d"].map((username) => createUser(ds, { username }).snowflake);
    for (const id of users) addGuildMember(ds, ids.guild, id);
    const pruned = ds.members.findBy("user_snowflake", users[3])[0];
    ds.members.update(pruned.id, { joined_at: "2020-01-01T00:00:00.000Z" });
    await send("PUT", `/guilds/${ids.guild}/bans/${users[0]}`, {});
    await send("POST", `/guilds/${ids.guild}/bulk-ban`, { user_ids: [users[1], users[2]] });
    await send("POST", `/guilds/${ids.guild}/prune`, { days: 7 });
    expect(sent("GUILD_DELETE").map((event) => event.targetUserId)).toEqual(users);
    expect(ds.guilds.findOneBy("snowflake", ids.guild)?.member_snowflakes).toEqual([ids.developer, ids.bot]);
  });

  it("removes what belongs to a deleted channel", async () => {
    const thread = await json<Named>(await send("POST", `/channels/${ids.general}/threads`, { name: "t", type: 11 }));
    const hook = await json<{ id: string; token: string }>(
      await send("POST", `/channels/${ids.general}/webhooks`, { name: "h" }),
    );
    const invite = await json<{ code: string }>(await send("POST", `/channels/${ids.general}/invites`, {}));
    await send("DELETE", `/channels/${ids.general}`);
    expect((await send("GET", `/channels/${thread.id}`)).status).toBe(404);
    expect((await send("POST", `/webhooks/${hook.id}/${hook.token}`, { content: "x" })).status).toBe(404);
    expect((await send("GET", `/invites/${invite.code}`)).status).toBe(404);
  });

  it("moves a deleted category's channels to the top level", async () => {
    const category = ds.channels.findOneBy("snowflake", ids.general)!.parent_snowflake!;
    await send("DELETE", `/channels/${category}`);
    expect(ds.channels.findOneBy("snowflake", ids.general)?.parent_snowflake).toBeNull();
    expect(sent("CHANNEL_UPDATE").map((event) => event.d)).toMatchObject([
      { id: ids.general, parent_id: null },
      { id: ids.random, parent_id: null },
    ]);
  });

  it("keeps the id of a command that a bulk overwrite lists again, and resets what it leaves out", async () => {
    const path = `/applications/${ids.app}/commands`;
    const ping = { name: "ping", description: "one" };
    const [first] = await json<Named[]>(
      await send("PUT", path, [
        { ...ping, nsfw: true },
        { ...ping, name: "old" },
      ]),
    );
    const after = await json<Array<Named & { nsfw: boolean }>>(await send("PUT", path, [ping]));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: first.id, nsfw: false });
    expect(await json<Named[]>(await send("GET", path))).toHaveLength(1);
  });

  it("copies role permissions into a guild created from a template", async () => {
    await send("POST", `/guilds/${ids.guild}/roles`, { name: "Mod", permissions: "8" });
    await send("PATCH", `/guilds/${ids.guild}/roles/${ids.guild}`, { permissions: "1024" });
    const template = await json<{ code: string }>(await send("POST", `/guilds/${ids.guild}/templates`, { name: "t" }));
    const created = await json<{ id: string; roles: Array<Named & { permissions: string }> }>(
      await send("POST", `/guilds/templates/${template.code}`, { name: "Copy" }),
    );
    expect(created.roles.find((role) => role.name === "Mod")?.permissions).toBe("8");
    expect(created.roles.find((role) => role.id === created.id)?.permissions).toBe("1024");
  });

  it("stores polls and mentions of messages sent by webhooks and interactions", async () => {
    const poll = { question: { text: "?" }, answers: [{ poll_media: { text: "yes" } }], duration: 1 };
    const body = { content: `<@${ids.bot}>`, poll };
    const expected = {
      mentions: [{ id: ids.bot }],
      poll: { answers: [{ answer_id: 1 }], expiry: expect.any(String) },
    };
    const hook = await json<{ id: string; token: string }>(
      await send("POST", `/channels/${ids.general}/webhooks`, { name: "h" }),
    );
    const path = `/webhooks/${hook.id}/${hook.token}`;
    expect(await json(await send("POST", `${path}?wait=true`, body))).toMatchObject(expected);
    const quiet = await json<{ mentions: unknown[] }>(
      await send("POST", `${path}?wait=true`, { ...body, allowed_mentions: { parse: [] } }),
    );
    expect(quiet.mentions).toEqual([]);

    const t = await json<{ id: string; token: string }>(
      await app.request(`${TEST_BASE_URL}/__emulate/interactions`, {
        method: "POST",
        headers: botHeaders(),
        body: JSON.stringify({ type: 2, commandName: "ping", channelSnowflake: ids.general }),
      }),
    );
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: body });
    expect(await json(await send("GET", `/webhooks/${ids.app}/${t.token}/messages/@original`))).toMatchObject(expected);
    expect(sent("MESSAGE_CREATE").map((event) => event.messageMentionIds)).toEqual([[ids.bot], [], [ids.bot]]);
  });

  it("names the guild in MESSAGE_DELETE_BULK", async () => {
    const messages = ["1", "2"].map(
      (content) =>
        createMessage(ds, {
          channelSnowflake: ids.general,
          guildSnowflake: ids.guild,
          authorSnowflake: ids.bot,
          content,
        }).snowflake,
    );
    await send("POST", `/channels/${ids.general}/messages/bulk-delete`, { messages });
    expect(sent("MESSAGE_DELETE_BULK")[0].d).toEqual({ ids: messages, channel_id: ids.general, guild_id: ids.guild });
  });

  it("accepts OAuth client credentials over HTTP Basic", async () => {
    seedFromConfig(store, TEST_BASE_URL, {
      oauth_apps: [{ client_id: "cid", client_secret: "s:1", name: "x", redirect_uris: [] }],
    });
    const token = (credentials: string) =>
      app.request(`${TEST_BASE_URL}/api/oauth2/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials&scope=identify",
      });
    expect((await token("cid:s:1")).status).toBe(200);
    expect((await token("cid:s%3A1")).status).toBe(200);
    expect((await token("cid:wrong")).status).toBe(401);
  });

  it("enforces permissions on every moderation route", async () => {
    store.setData("discord.enforce_permissions", true);
    seedFromConfig(store, TEST_BASE_URL, { tokens: [{ token: "dev_token", user: "developer" }] });
    const guild = `/guilds/${ids.guild}`;
    const channel = `/channels/${ids.general}`;
    const { snowflake: message } = createMessage(ds, {
      channelSnowflake: ids.general,
      guildSnowflake: ids.guild,
      authorSnowflake: ids.developer,
    });
    const forum = createChannel(ds, { name: "forum", type: 15, guildSnowflake: ids.guild });
    const calls: Array<[string, string, unknown?]> = [
      ["PUT", `${guild}/bans/${ids.developer}`, {}],
      ["DELETE", `${guild}/bans/${ids.developer}`],
      ["POST", `${guild}/bulk-ban`, { user_ids: [ids.developer] }],
      ["PATCH", `${guild}/roles`, []],
      ["PATCH", `${guild}/channels`, [{ id: forum.snowflake, position: 1 }]],
      ["PATCH", `${guild}/members/${ids.developer}`, { nick: "x" }],
      ["PATCH", `${guild}/members/${ids.developer}`, { communication_disabled_until: null }],
      ["DELETE", `${guild}/members/${ids.developer}/roles/1`],
      ["DELETE", `${channel}/messages/${message}`],
      ["POST", `${channel}/messages/bulk-delete`, { messages: [message, "1"] }],
      ["PUT", `${channel}/pins/${message}`],
      ["PUT", `${channel}/messages/pins/${message}`],
      ["POST", `${channel}/webhooks`, { name: "h" }],
    ];
    for (const [method, path, body] of calls) {
      const res = await send(method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 403]);
      expect((await json<{ code: number }>(res)).code).toBe(50013);
    }
    // The guild's owner holds every permission.
    const res = await send("PATCH", `${guild}/roles`, [], bearerHeaders("dev_token"));
    expect(res.status).not.toBe(403);
  });
});
