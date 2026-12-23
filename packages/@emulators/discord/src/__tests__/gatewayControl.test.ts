import { describe, it, expect, afterEach } from "vitest";
import WebSocket from "ws";
import { Client, Events, GatewayIntentBits, type Message } from "discord.js";
import { startDiscordTestEmulator, api, botHeaders, json, seededIds, type RunningDiscordEmulator } from "./helpers.js";
import { discordPlugin } from "../index.js";
import type { GatewayControl } from "../gateway/server.js";

describe("POST /__emulate/gateway with a discord.js client", () => {
  let emu: RunningDiscordEmulator;
  let client: Client;
  let received: string[];

  afterEach(async () => {
    await client?.destroy();
    await emu?.close();
  });

  async function start() {
    emu = await startDiscordTestEmulator({ users: [{ username: "ana" }], tokens: [{ token: "ana", user: "ana" }] });
    client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      rest: { api: `${emu.baseUrl}/api` },
    });
    received = [];
    client.on(Events.MessageCreate, (m: Message) => received.push(`${m.author.username}: ${m.content}`));
    const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
    await client.login("test_bot_token");
    await ready;
  }

  const control = async (body: GatewayControl) =>
    json<{ connected: number; waiting: number }>(
      await fetch(`${emu.baseUrl}/__emulate/gateway`, {
        method: "POST",
        headers: botHeaders(),
        body: JSON.stringify(body),
      }),
    );

  /** Post in #general as ana, a person with her own token. */
  const say = (content: string) =>
    fetch(api(`/channels/${seededIds(emu.store).general}/messages`, emu.baseUrl), {
      method: "POST",
      headers: botHeaders("ana"),
      body: JSON.stringify({ content }),
    });

  const reconnecting = () => expect.poll(async () => (await control({})).waiting, { timeout: 8000 }).toBe(1);

  it("replays messages posted while the bot was away when the session resumes", async () => {
    await start();
    expect(await control({ disconnect: true, hold: true })).toEqual({ connected: 0, waiting: 0 });
    await reconnecting();
    await say("while you were away");
    const resumed = new Promise((resolve) => client.once(Events.ShardResume, resolve));
    await control({ hold: false });
    await resumed;
    await expect.poll(() => received).toEqual(["ana: while you were away"]);
  });

  it("loses them when the bot has to start a new session", async () => {
    await start();
    await control({ disconnect: true, resume: false, hold: true });
    await reconnecting(); // the RESUME that will be refused
    await say("while you were away");
    const ready = new Promise((resolve) => client.once(Events.ShardReady, resolve));
    await control({ hold: false });
    await ready;
    await say("after");
    await expect.poll(() => received).toEqual(["ana: after"]);
  }, 15_000);

  it("goes deaf without dropping the connection when muted", async () => {
    await start();
    await control({ mute: true });
    await say("can you hear me");
    expect(await control({ mute: false })).toEqual({ connected: 1, waiting: 0 });
    await say("and now");
    await expect.poll(() => received).toEqual(["ana: and now"]);
  });

  it("closes held connections when the store is reset", async () => {
    await start();
    await control({ disconnect: true, hold: true });
    await client.destroy();
    const ws = new WebSocket(emu.gatewayUrl);
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ op: 2, d: { token: "test_bot_token", intents: 0 } }));
    await expect.poll(async () => (await control({})).waiting).toBe(1);
    const closed = new Promise((resolve) => ws.once("close", resolve));
    emu.store.reset();
    expect(await closed).toBe(4000);
  });

  it("reconnects a connected bot to the new guild when the store is reset", async () => {
    await start();
    const before = client.guilds.cache.firstKey();
    emu.store.reset();
    discordPlugin.seed?.(emu.store, emu.baseUrl);
    const { guild } = seededIds(emu.store);
    expect(guild).not.toBe(before);
    await expect.poll(() => client.guilds.cache.get(guild)?.available, { timeout: 10_000 }).toBe(true);
  }, 15_000);

  it("needs a bot token", async () => {
    await start();
    expect((await fetch(`${emu.baseUrl}/__emulate/gateway`, { method: "POST" })).status).toBe(401);
  });
});
