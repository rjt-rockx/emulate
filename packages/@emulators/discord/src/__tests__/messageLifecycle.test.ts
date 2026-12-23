import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv, Hono, Store } from "@emulators/core";
import { createDiscordTestApp, api, botHeaders, json, seededIds, type SeededIds } from "./helpers.js";
import { createChannel, createEmoji, createMessage } from "../factories.js";
import type { GatewayEvent } from "../gateway/dispatcher.js";
import { Intents } from "../gateway/intents.js";
import { getDiscordRuntime } from "../runtime.js";
import { getDiscordStore, type DiscordStore } from "../store.js";

interface Message {
  id: string;
  content: string;
  flags: number;
  attachments: Array<{ id: string; filename: string; description?: string }>;
}

describe("message lifecycle through interactions, webhooks and uploads", () => {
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

  const send = (method: string, path: string, body?: unknown) =>
    app.request(api(path), {
      method,
      headers: body instanceof FormData ? { Authorization: "Bot test_bot_token" } : botHeaders(),
      body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
    });

  const trigger = async (input: Record<string, unknown>) =>
    json<{ id: string; token: string }>(
      await app.request("/__emulate/interactions", {
        method: "POST",
        headers: botHeaders(),
        body: JSON.stringify({ channelSnowflake: ids.general, ...input }),
      }),
    );

  const upload = (payload: unknown, name = "a.txt"): FormData => {
    const form = new FormData();
    form.set("payload_json", JSON.stringify(payload));
    form.set("files[0]", new File(["hi"], name));
    return form;
  };

  const botMessage = (channel = ids.general, guild: string | null = ids.guild) =>
    createMessage(ds, { channelSnowflake: channel, guildSnowflake: guild, authorSnowflake: ids.bot, content: "old" });

  it("keeps an edited deferred reply when a followup is sent", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 5 });
    const original = await json<Message>(
      await send("PATCH", `/webhooks/${ids.app}/${t.token}/messages/@original`, { content: "answer" }),
    );
    expect(original.flags & 128).toBe(0);
    const followup = await json<Message>(await send("POST", `/webhooks/${ids.app}/${t.token}`, { content: "more" }));
    expect(followup.id).not.toBe(original.id);
    expect(ds.messages.findOneBy("snowflake", original.id)?.content).toBe("answer");
  });

  it.each([
    ["POST", ""],
    ["PATCH", "/messages/@original"],
  ])("fills in a deferred reply with files and a poll (%s)", async (method, path) => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 5 });
    const poll = { question: { text: "Lunch?" }, answers: [{ poll_media: { text: "Yes" } }] };
    const res = await send(method, `/webhooks/${ids.app}/${t.token}${path}`, upload({ poll }));
    expect(await json(res)).toMatchObject({
      attachments: [{ filename: "a.txt" }],
      poll: { answers: [{ answer_id: 1, poll_media: { text: "Yes" } }] },
    });
  });

  it.each([
    ["POST", ""],
    ["PATCH", "/messages/@original"],
  ])("turns a deferred reply into a Components V2 message (%s)", async (method, path) => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 5, data: { flags: 64 } });
    const body = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    const res = await send(method, `/webhooks/${ids.app}/${t.token}${path}`, body);
    expect((await json<Message>(res)).flags).toBe((1 << 15) | 64);
  });

  it("keeps a reply in Components V2 once it is set", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    const original = `/webhooks/${ids.app}/${t.token}/messages/@original`;
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { content: "loading" } });
    const v2 = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    expect((await send("PATCH", original, v2)).status).toBe(400);
    const upgraded = await json<Message>(await send("PATCH", original, { ...v2, content: null }));
    expect(upgraded).toMatchObject({ content: "", flags: 1 << 15 });
    expect((await json<Message>(await send("PATCH", original, { flags: 4 }))).flags).toBe((1 << 15) | 4);
    expect((await send("PATCH", original, { content: "text" })).status).toBe(400);
  });

  it("refuses content in a new Components V2 reply or followup", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    const callback = `/interactions/${t.id}/${t.token}/callback`;
    const v2 = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    expect((await send("POST", callback, { type: 4, data: { ...v2, content: "text" } })).status).toBe(400);
    expect((await send("POST", callback, { type: 4, data: v2 })).status).toBe(204);
    const followup = `/webhooks/${ids.app}/${t.token}`;
    expect((await send("POST", followup, { ...v2, content: "text" })).status).toBe(400);
    expect((await send("POST", followup, v2)).status).toBe(200);
  });

  it("refuses content in a Components V2 followup to a deferred reply", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 5 });
    const res = await send("POST", `/webhooks/${ids.app}/${t.token}`, { flags: 1 << 15, content: "text" });
    expect(res.status).toBe(400);
  });

  it("turns a poll reply into a Components V2 message once its poll is null", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    const poll = { question: { text: "Lunch?" }, answers: [{ poll_media: { text: "Yes" } }] };
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { poll } });
    const original = `/webhooks/${ids.app}/${t.token}/messages/@original`;
    const layout = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    expect((await send("PATCH", original, layout)).status).toBe(400);
    const res = await send("PATCH", original, { ...layout, poll: null });
    expect(res.status).toBe(200);
    expect(await json(res)).not.toHaveProperty("poll");
  });

  it("refuses a null poll answer when editing a reply", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { content: "hi" } });
    const original = `/webhooks/${ids.app}/${t.token}/messages/@original`;
    expect((await send("PATCH", original, { poll: { answers: [null] } })).status).toBe(400);
  });

  it("applies flags when a button press updates its message", async () => {
    const message = botMessage();
    const t = await trigger({ type: 3, customId: "b", messageSnowflake: message.snowflake });
    const callback = `/interactions/${t.id}/${t.token}/callback`;
    const data = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    expect((await send("POST", callback, { type: 7, data })).status).toBe(400);
    expect((await send("POST", callback, { type: 7, data: { ...data, content: null } })).status).toBeLessThan(300);
    expect(ds.messages.findOneBy("snowflake", message.snowflake)).toMatchObject({ flags: 1 << 15, content: "" });
  });

  it("refuses an invalid message update from a button press, however the app answers", async () => {
    const message = botMessage();
    ds.messages.update(message.id, { flags: 128 });
    const press = { type: 3, customId: "b", messageSnowflake: message.snowflake };
    const poll = { question: { text: "Lunch?" }, answers: "invalid" };
    const layout = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    const t = await trigger(press);
    const callback = `/interactions/${t.id}/${t.token}/callback`;
    expect((await send("POST", callback, { type: 7, data: { poll } })).status).toBe(400);

    const application = ds.applications.findOneBy("snowflake", ids.app)!;
    ds.applications.update(application.id, { interactions_endpoint_url: "http://app.test/interactions" });
    const answer = vi.spyOn(globalThis, "fetch");
    try {
      for (const data of [{ poll }, layout]) {
        answer.mockResolvedValueOnce(Response.json({ type: 7, data }));
        const res = await app.request("/__emulate/interactions", {
          method: "POST",
          headers: botHeaders(),
          body: JSON.stringify({ channelSnowflake: ids.general, ...press }),
        });
        expect(res.status).toBe(400);
      }
    } finally {
      answer.mockRestore();
    }
    expect(ds.messages.findOneBy("snowflake", message.snowflake)).toMatchObject({ content: "old", flags: 128 });
  });

  it("only reaches messages sent with the interaction's own token, until the token expires", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { content: "reply" } });
    const base = `/webhooks/${ids.app}/${t.token}`;
    const followup = await json<Message>(await send("POST", base, { content: "more" }));
    expect((await send("GET", `${base}/messages/${followup.id}`)).status).toBe(200);
    expect((await send("PATCH", `${base}/messages/${botMessage().snowflake}`, { content: "x" })).status).toBe(404);

    const interaction = ds.interactions.findOneBy("token", t.token)!;
    ds.interactions.update(interaction.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    for (const res of [
      await send("PATCH", `${base}/messages/@original`, { content: "late" }),
      await send("POST", base, { content: "late" }),
    ]) {
      expect(res.status).toBe(401);
      expect(await json(res)).toMatchObject({ code: 50027 });
    }
  });

  it("lets a bot change only the flags of someone else's message", async () => {
    const message = createMessage(ds, { channelSnowflake: ids.general, authorSnowflake: "1", content: "theirs" });
    const path = `/channels/${ids.general}/messages/${message.snowflake}`;
    const refused = await send("PATCH", path, { content: "mine" });
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ code: 50005 });
    expect(await json(await send("PATCH", path, { flags: 4 }))).toMatchObject({ content: "theirs", flags: 4 });
  });

  it("treats a webhook's message as someone else's, even for the bot that made the webhook", async () => {
    const hook = await json<{ id: string; token: string }>(
      await send("POST", `/channels/${ids.general}/webhooks`, { name: "hook" }),
    );
    const execute = `/webhooks/${hook.id}/${hook.token}`;
    const message = await json<Message>(await send("POST", `${execute}?wait=true`, { content: "hook" }));
    const path = `/channels/${ids.general}/messages/${message.id}`;
    const refused = await send("PATCH", path, { content: "mine" });
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ code: 50005 });
    expect((await send("PATCH", `${execute}/messages/${message.id}`, { content: "new" })).status).toBe(200);
  });

  it("ignores the ephemeral flag when executing a webhook, so the message stays reachable", async () => {
    const hook = await json<{ id: string; token: string }>(
      await send("POST", `/channels/${ids.general}/webhooks`, { name: "hook" }),
    );
    const message = await json<Message>(
      await send("POST", `/webhooks/${hook.id}/${hook.token}?wait=true`, { content: "hook", flags: 64 | 4 }),
    );
    expect(message.flags).toBe(4);
    expect((await send("GET", `/channels/${ids.general}/messages/${message.id}`)).status).toBe(200);
  });

  it("hides ephemeral replies from the channel's message routes", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { content: "x", flags: 64 } });
    const reply = await json<Message>(await send("GET", `/webhooks/${ids.app}/${t.token}/messages/@original`));
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const body = method === "PATCH" ? { content: "y" } : undefined;
      expect((await send(method, `/channels/${ids.general}/messages/${reply.id}`, body)).status).toBe(404);
    }
    const channel = await json<{ last_message_id: string }>(await send("GET", `/channels/${ids.general}`));
    expect(channel.last_message_id).not.toBe(reply.id);
  });

  it("pages forward from the cursor with after", async () => {
    const [first, ...rest] = Array.from({ length: 5 }, () => botMessage().snowflake);
    const page = async (after: string) =>
      (await json<Message[]>(await send("GET", `/channels/${ids.general}/messages?limit=2&after=${after}`))).map(
        (m) => m.id,
      );
    expect(await page(first)).toEqual([rest[1], rest[0]]);
    expect(await page(rest[1])).toEqual([rest[3], rest[2]]);
  });

  it("clears a message's content, which turning it into a Components V2 message requires", async () => {
    const path = `/channels/${ids.general}/messages/${botMessage().snowflake}`;
    const layout = { flags: 1 << 15, components: [{ type: 10, content: "hi" }] };
    expect((await send("PATCH", path, layout)).status).toBe(400);
    expect(await json(await send("PATCH", path, { ...layout, content: null }))).toMatchObject({
      content: "",
      flags: 1 << 15,
    });
  });

  it.each([null, ""])("refuses an edit that leaves a message empty (content: %j)", async (content) => {
    const { snowflake } = botMessage();
    const path = `/channels/${ids.general}/messages/${snowflake}`;
    const res = await send("PATCH", path, { content });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ code: 50006 });
    expect(ds.messages.findOneBy("snowflake", snowflake)?.content).toBe("old");
    expect((await send("PATCH", path, { content, embeds: [{ title: "kept" }] })).status).toBe(200);
  });

  it("treats components that are not a list as none when editing", async () => {
    const path = `/channels/${ids.general}/messages/${botMessage().snowflake}`;
    const res = await send("PATCH", path, { components: {} });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ content: "old", components: [] });
  });

  it("refuses an invalid poll when a channel edit fills in a deferred reply", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 5 });
    const original = await json<Message>(await send("GET", `/webhooks/${ids.app}/${t.token}/messages/@original`));
    const path = `/channels/${ids.general}/messages/${original.id}`;
    const answers = Array.from({ length: 11 }, () => ({ poll_media: { text: "a" } }));
    expect((await send("PATCH", path, { poll: { question: { text: "q" }, answers } })).status).toBe(400);
    expect((await send("PATCH", path, { poll: { question: { text: "q" }, answers: {} } })).status).toBe(400);
  });

  it("updates or clears the description of a kept attachment", async () => {
    const channel = `/channels/${ids.general}/messages`;
    const sent = await json<Message>(
      await send("POST", channel, upload({ content: "f", attachments: [{ id: 0, description: "old" }] })),
    );
    const [{ id }] = sent.attachments;
    const edit = async (description: string | null) =>
      (await json<Message>(await send("PATCH", `${channel}/${sent.id}`, { attachments: [{ id, description }] })))
        .attachments[0];
    expect(await edit("new")).toMatchObject({ id, filename: "a.txt", description: "new" });
    expect(await edit(null)).not.toHaveProperty("description");
  });

  it("refuses an invalid poll on a reply and on a deferred reply", async () => {
    const poll = { question: { text: "Lunch?" }, answers: "invalid" };
    const t = await trigger({ type: 2, commandName: "ping" });
    const callback = `/interactions/${t.id}/${t.token}/callback`;
    expect((await send("POST", callback, { type: 4, data: { poll } })).status).toBe(400);
    await send("POST", callback, { type: 5 });
    expect((await send("PATCH", `/webhooks/${ids.app}/${t.token}/messages/@original`, { poll })).status).toBe(400);
  });

  it.each([6, 7])("resolves @original to the component's message after a type %i callback", async (type) => {
    const message = botMessage();
    const t = await trigger({ type: 3, customId: "b", messageSnowflake: message.snowflake });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type, data: {} });
    const res = await send("PATCH", `/webhooks/${ids.app}/${t.token}/messages/@original`, { content: "new" });
    expect(res.status).toBe(200);
    expect((await json<Message>(res)).id).toBe(message.snowflake);
  });

  it("does not announce edits of ephemeral replies", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, { type: 4, data: { content: "x", flags: 64 } });
    await send("PATCH", `/webhooks/${ids.app}/${t.token}/messages/@original`, { content: "secret" });
    expect(events.filter((event) => event.t.startsWith("MESSAGE_"))).toEqual([]);
  });

  it("accepts files on interaction replies, message edits and forum posts", async () => {
    const t = await trigger({ type: 2, commandName: "ping" });
    const data = { content: "with file", attachments: [{ id: 0, description: "alt" }] };
    await send("POST", `/interactions/${t.id}/${t.token}/callback`, upload({ type: 4, data }));
    const reply = await json<Message>(await send("GET", `/webhooks/${ids.app}/${t.token}/messages/@original`));
    expect(reply).toMatchObject({ content: "with file", attachments: [{ filename: "a.txt", description: "alt" }] });

    const path = `/channels/${ids.general}/messages/${reply.id}`;
    const kept = { attachments: [{ id: reply.attachments[0].id }, { id: 0 }], content: "edited" };
    const both = await json<Message>(await send("PATCH", path, upload(kept, "b.txt")));
    expect(both.content).toBe("edited");
    expect(both.attachments.map((a) => a.filename)).toEqual(["a.txt", "b.txt"]);
    expect((await json<Message>(await send("PATCH", path, { attachments: [] }))).attachments).toEqual([]);

    const forum = createChannel(ds, { name: "forum", type: 15, guildSnowflake: ids.guild });
    const post = await send("POST", `/channels/${forum.snowflake}/threads`, upload({ name: "p", message: {} }));
    expect(post.status).toBe(201);
    expect((await json<{ message: Message }>(post)).message.attachments).toHaveLength(1);
  });

  it("announces a forum post before its message, whose content is redactable", async () => {
    const forum = createChannel(ds, { name: "forum", type: 15, guildSnowflake: ids.guild });
    await send("POST", `/channels/${forum.snowflake}/threads`, { name: "p", message: { content: "body" } });
    const [thread, message] = events.filter((event) => /^(THREAD|MESSAGE)_CREATE$/.test(event.t));
    expect(thread.t).toBe("THREAD_CREATE");
    expect(thread.d).not.toHaveProperty("message");
    expect(message.redactedData).toMatchObject({ content: "" });
  });

  it("keeps the flags of a forum post's message", async () => {
    const forum = createChannel(ds, { name: "forum", type: 15, guildSnowflake: ids.guild });
    const path = `/channels/${forum.snowflake}/threads`;
    const message = { flags: (1 << 15) | 64, components: [{ type: 10, content: "hi" }] };
    const post = await json<{ message: Message }>(await send("POST", path, { name: "p", message }));
    expect(post.message.flags).toBe(1 << 15);
    for (const extra of [{ content: "x" }, { sticker_ids: ["1"] }]) {
      expect((await send("POST", path, { name: "p", message: { ...message, ...extra } })).status).toBe(400);
    }
  });

  it("marks a message as having a thread once one is started from it", async () => {
    const message = botMessage();
    await send("POST", `/channels/${ids.general}/messages/${message.snowflake}/threads`, { name: "t" });
    expect(events.find((event) => event.t === "MESSAGE_UPDATE")?.d).toMatchObject({
      id: message.snowflake,
      flags: 1 << 5,
    });
  });

  it("only edits and deletes webhook messages with the token that sent them, and announces both", async () => {
    const hook = await json<{ id: string; token: string }>(
      await send("POST", `/channels/${ids.general}/webhooks`, { name: "hook" }),
    );
    const base = `/webhooks/${hook.id}/${hook.token}`;
    const sent = await json<Message>(await send("POST", `${base}?wait=true`, { content: "a" }));
    events.length = 0;

    expect((await send("PATCH", `/webhooks/${hook.id}/wrong/messages/${sent.id}`, { content: "b" })).status).toBe(404);
    expect((await send("DELETE", `${base}/messages/${botMessage().snowflake}`)).status).toBe(404);
    expect(events).toEqual([]);

    await send("PATCH", `${base}/messages/${sent.id}`, { content: "b" });
    await send("DELETE", `${base}/messages/${sent.id}`);
    expect(events.map((event) => event.t)).toEqual(["MESSAGE_UPDATE", "MESSAGE_DELETE"]);
  });

  it("gates direct message events on the direct message intents", async () => {
    const dm = await json<{ id: string }>(await send("POST", "/users/@me/channels", { recipient_id: ids.developer }));
    const { snowflake } = botMessage(dm.id, null);
    await send("POST", `/channels/${dm.id}/typing`);
    await send("PUT", `/channels/${dm.id}/messages/${snowflake}/reactions/x/@me`);
    await send("PUT", `/channels/${dm.id}/messages/pins/${snowflake}`);
    await send("PUT", `/channels/${dm.id}/pins/${snowflake}`);
    expect(events.map((event) => [event.t, event.requiredIntents])).toEqual([
      ["TYPING_START", Intents.DirectMessageTyping],
      ["MESSAGE_REACTION_ADD", Intents.DirectMessageReactions],
      ["CHANNEL_PINS_UPDATE", Intents.DirectMessages],
      ["CHANNEL_PINS_UPDATE", Intents.DirectMessages],
    ]);
  });

  it("sends USER_UPDATE only to the user it is about", async () => {
    await send("PATCH", "/users/@me", { username: "renamed" });
    expect(events).toMatchObject([{ t: "USER_UPDATE", targetUserId: ids.bot }]);
  });

  it("accepts animated emoji as discord.js writes them", async () => {
    const emoji = createEmoji(ds, ids.guild, { name: "spin", animated: true });
    const { snowflake } = botMessage();
    const param = encodeURIComponent(`a:spin:${emoji.snowflake}`);
    const res = await send("PUT", `/channels/${ids.general}/messages/${snowflake}/reactions/${param}/@me`);
    expect(res.status).toBe(204);
    expect(events[0].d).toMatchObject({ emoji: { id: emoji.snowflake, name: "spin", animated: true } });
  });
});
