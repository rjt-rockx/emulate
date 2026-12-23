import { describe, it, expect, afterEach } from "vitest";
import WebSocket from "ws";
import {
  startDiscordTestEmulator,
  createDiscordTestApp,
  api,
  botHeaders,
  json,
  seededIds,
  type RunningDiscordEmulator,
} from "./helpers.js";
import { GatewayOpcodes } from "../gateway/opcodes.js";
import { ALL_INTENTS, Intents } from "../gateway/intents.js";
import { CHANNEL_OBFUSCATED } from "../helpers.js";
import { PermissionFlags } from "../permissions.js";
import { getDiscordStore } from "../store.js";

type Channel = { id: string; name: string; flags: number; permission_overwrites: unknown[]; topic?: string | null };
type Frame = { op: number; t?: string | null; d: Record<string, unknown> };

const VIEW = PermissionFlags.ViewChannel.toString();

describe("channel visibility", () => {
  let emu: RunningDiscordEmulator;
  let ws: WebSocket;
  let frames: Frame[];

  afterEach(async () => {
    ws?.close();
    await emu?.close();
  });

  async function rest(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(api(path, emu.baseUrl), { method, headers: botHeaders(), body: JSON.stringify(body) });
    expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
    return res;
  }

  /** Identify, then return the seeded guild's GUILD_CREATE payload. */
  async function identify(intents: number = ALL_INTENTS): Promise<Record<string, unknown>> {
    frames = [];
    ws = new WebSocket(emu.gatewayUrl);
    ws.on("error", () => void 0);
    ws.on("message", (data) => frames.push(JSON.parse(data.toString()) as Frame));
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ op: GatewayOpcodes.Identify, d: { token: "test_bot_token", intents } }));
    return waitFor("GUILD_CREATE");
  }

  /** Consume frames up to and including the next `t`. */
  async function waitFor(t: string): Promise<Record<string, unknown>> {
    await expect.poll(() => frames.some((f) => f.t === t), { interval: 5 }).toBe(true);
    const index = frames.findIndex((f) => f.t === t);
    return frames.splice(0, index + 1).at(-1)!.d;
  }

  /** Everything dispatched before a marker message posted in a channel the bot can see. */
  async function dispatchedBefore(markerChannel: string): Promise<Frame[]> {
    const seen = frames;
    frames = [];
    await rest("POST", `/channels/${markerChannel}/messages`, { content: "marker" });
    await expect.poll(() => frames.some((f) => f.d?.content === "marker"), { interval: 5 }).toBe(true);
    return [
      ...seen,
      ...frames.slice(
        0,
        frames.findIndex((f) => f.d?.content === "marker"),
      ),
    ];
  }

  it("obfuscates channels the bot cannot view and withholds what happens in them", async () => {
    emu = await startDiscordTestEmulator();
    const { guild, general, random } = seededIds(emu.store);
    await rest("PUT", `/channels/${random}/permissions/${guild}`, { type: 0, deny: VIEW });

    const channels = (await identify()).channels as Channel[];
    expect(channels.find((c) => c.id === general)!.name).toBe("general");
    const hidden = channels.find((c) => c.id === random)!;
    expect(hidden).toMatchObject({ name: "___hidden___", type: 0, flags: CHANNEL_OBFUSCATED, topic: null });
    expect(hidden.permission_overwrites).toEqual([{ id: guild, type: 0, allow: "0", deny: VIEW }]);

    const listed = await json<Channel[]>(await rest("GET", `/guilds/${guild}/channels`));
    expect(listed.map((c) => c.id)).not.toContain(random);

    await rest("POST", `/channels/${random}/messages`, { content: "secret" });
    await rest("POST", `/channels/${random}/typing`);
    await rest("PATCH", `/channels/${random}`, { topic: "secret" });
    const events = await dispatchedBefore(general);
    expect(events.map((e) => e.t)).toEqual(expect.arrayContaining(["CHANNEL_UPDATE"]));
    expect(events.some((e) => e.t === "MESSAGE_CREATE" || e.t === "TYPING_START")).toBe(false);
    expect(events.find((e) => e.t === "CHANNEL_UPDATE")!.d).toMatchObject({ name: "___hidden___", topic: null });
  });

  it("sends a full CHANNEL_UPDATE, with the parent category, once a role grants access", async () => {
    emu = await startDiscordTestEmulator();
    const { guild, bot } = seededIds(emu.store);
    const role = await json<{ id: string }>(await rest("POST", `/guilds/${guild}/roles`, { name: "Staff" }));
    const overwrites = [
      { id: guild, type: 0, allow: "0", deny: VIEW },
      { id: role.id, type: 0, allow: VIEW, deny: "0" },
    ];
    const create = async (body: Record<string, unknown>) =>
      json<Channel>(await rest("POST", `/guilds/${guild}/channels`, { permission_overwrites: overwrites, ...body }));
    const category = await create({ name: "Staff rooms", type: 4 });
    const channel = await create({ name: "staff", type: 0, parent_id: category.id });

    const before = (await identify()).channels as Channel[];
    for (const id of [category.id, channel.id]) expect(before.find((c) => c.id === id)!.name).toBe("___hidden___");

    await rest("PUT", `/guilds/${guild}/members/${bot}/roles/${role.id}`);
    const updates = [await waitFor("CHANNEL_UPDATE"), await waitFor("CHANNEL_UPDATE")];
    expect(updates.map((c) => c.name).sort()).toEqual(["Staff rooms", "staff"]);

    await rest("DELETE", `/guilds/${guild}/members/${bot}/roles/${role.id}`);
    await rest("DELETE", `/channels/${channel.id}`);
    expect(await waitFor("CHANNEL_DELETE")).toMatchObject({ id: channel.id, name: "___hidden___" });
  });

  it.each(["overwrite", "role"])("sends the active threads of a channel revealed by a changed %s", async (how) => {
    emu = await startDiscordTestEmulator({
      users: [{ username: "ana" }],
      tokens: [{ token: "ana_token", user: "ana" }],
    });
    const { guild, random, bot } = seededIds(emu.store);
    const role = await json<{ id: string }>(await rest("POST", `/guilds/${guild}/roles`, { name: "Staff" }));
    await rest("PUT", `/channels/${random}/permissions/${role.id}`, { type: 0, allow: VIEW });
    await rest("PUT", `/channels/${random}/permissions/${guild}`, { type: 0, deny: VIEW });
    const start = async (type: number) =>
      json<{ id: string }>(
        await fetch(api(`/channels/${random}/threads`, emu.baseUrl), {
          method: "POST",
          headers: botHeaders("ana_token"),
          body: JSON.stringify({ name: "ideas", type }),
        }),
      );
    const thread = await start(11);
    await start(12); // private, and the bot is not in it
    expect((await identify()).threads).toEqual([]);

    if (how === "role") await rest("PUT", `/guilds/${guild}/members/${bot}/roles/${role.id}`);
    else await rest("DELETE", `/channels/${random}/permissions/${guild}`);
    const sync = await waitFor("THREAD_LIST_SYNC");
    expect(sync).toMatchObject({ guild_id: guild, channel_ids: [random], members: [] });
    expect((sync.threads as Channel[]).map((t) => t.id)).toEqual([thread.id]);
  });

  it("tells a bot about a private thread only once it is added", async () => {
    emu = await startDiscordTestEmulator({
      users: [{ username: "ana" }],
      tokens: [{ token: "ana_token", user: "ana" }],
    });
    const { general, bot } = seededIds(emu.store);
    const guildCreate = await identify();
    const asAna = { ...botHeaders("ana_token") };
    const thread = await json<{ id: string }>(
      await fetch(api(`/channels/${general}/threads`, emu.baseUrl), {
        method: "POST",
        headers: asAna,
        body: JSON.stringify({ name: "quiet", type: 12 }),
      }),
    );
    expect(guildCreate.threads).toEqual([]);
    expect((await dispatchedBefore(general)).some((e) => e.t === "THREAD_CREATE")).toBe(false);

    await rest("PUT", `/channels/${thread.id}/thread-members/${bot}`);
    expect(await waitFor("THREAD_CREATE")).toMatchObject({ id: thread.id, member: { user_id: bot } });
  });

  it.each([
    ["is not told when a private thread it is not in is deleted", false],
    ["is told when a private thread it is in is deleted", true],
  ])("a bot %s", async (_name, joined) => {
    emu = await startDiscordTestEmulator({
      users: [{ username: "ana" }],
      tokens: [{ token: "ana_token", user: "ana" }],
    });
    const { guild, general, bot } = seededIds(emu.store);
    const ds = getDiscordStore(emu.store);
    ds.guilds.update(ds.guilds.findOneBy("snowflake", guild)!.id, { owner_snowflake: "1" });
    for (const member of ds.members.findBy("guild_snowflake", guild))
      ds.members.update(member.id, { role_snowflakes: [] });
    await identify();
    const headers = botHeaders("ana_token");
    const thread = await json<{ id: string }>(
      await fetch(api(`/channels/${general}/threads`, emu.baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "quiet", type: 12 }),
      }),
    );
    if (joined) await rest("PUT", `/channels/${thread.id}/thread-members/${bot}`);
    expect((await fetch(api(`/channels/${thread.id}`, emu.baseUrl), { method: "DELETE", headers })).status).toBe(200);
    expect((await dispatchedBefore(general)).some((e) => e.t === "THREAD_DELETE")).toBe(joined);
  });

  it("does not send THREAD_CREATE to an added bot without the GUILDS intent", async () => {
    emu = await startDiscordTestEmulator();
    const { general, bot } = seededIds(emu.store);
    await identify(ALL_INTENTS & ~Intents.Guilds);
    const thread = await json<{ id: string }>(
      await rest("POST", `/channels/${general}/threads`, { name: "quiet", type: 12 }),
    );
    await rest("PUT", `/channels/${thread.id}/thread-members/${bot}`);
    expect((await dispatchedBefore(general)).some((e) => e.t === "THREAD_CREATE")).toBe(false);
  });
});

describe("computed permission endpoints", () => {
  const read = async (app: ReturnType<typeof createDiscordTestApp>["app"], path: string) =>
    BigInt((await json<{ permissions: string }>(await app.request(api(path), { headers: botHeaders() }))).permissions);

  it("returns member and role permissions, masked by default in channels", async () => {
    const { app, store } = createDiscordTestApp();
    const { guild, random, developer } = seededIds(store);
    const ds = getDiscordStore(store);
    const role = await json<{ id: string }>(
      await app.request(api(`/guilds/${guild}/roles`), {
        method: "POST",
        headers: botHeaders(),
        body: JSON.stringify({ name: "Mods", permissions: PermissionFlags.KickMembers.toString() }),
      }),
    );
    const channel = ds.channels.findOneBy("snowflake", random)!;
    ds.channels.update(channel.id, {
      permission_overwrites: [{ id: role.id, type: 0, allow: "0", deny: VIEW }],
    });
    ds.guilds.update(ds.guilds.findOneBy("snowflake", guild)!.id, { owner_snowflake: "1" });
    const member = ds.members.findBy("guild_snowflake", guild).find((m) => m.user_snowflake === developer)!;
    ds.members.update(member.id, { role_snowflakes: [role.id] });

    for (const target of [`role/${role.id}`, `member/${developer}`]) {
      const inGuild = await read(app, `/guilds/${guild}/permissions/${target}`);
      expect(inGuild & PermissionFlags.KickMembers).toBe(PermissionFlags.KickMembers);
      expect(inGuild & PermissionFlags.ViewChannel).toBe(PermissionFlags.ViewChannel);
      expect(await read(app, `/channels/${random}/permissions/${target}`)).toBe(0n);
      const raw = await read(app, `/channels/${random}/permissions/${target}?implicit=false`);
      expect(raw).toBe(inGuild & ~PermissionFlags.ViewChannel);
    }
    const unknown = await app.request(api(`/guilds/${guild}/permissions/member/1`), { headers: botHeaders() });
    expect(await json(unknown)).toMatchObject({ code: 10007 });
  });

  it("refuses reads in a channel the caller cannot view once permissions are enforced", async () => {
    const { app, store } = createDiscordTestApp({ enforce_permissions: true });
    const { guild, random } = seededIds(store);
    const ds = getDiscordStore(store);
    ds.guilds.update(ds.guilds.findOneBy("snowflake", guild)!.id, { owner_snowflake: "1" });
    ds.channels.update(ds.channels.findOneBy("snowflake", random)!.id, {
      permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: VIEW }],
    });
    const res = await app.request(api(`/channels/${random}/messages`), { headers: botHeaders() });
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: 50001 });
  });
});
