/**
 * Spec suite for `developers/components/reference.mdx`.
 *
 * Encodes the page's documented expectations for component types, the IS_COMPONENTS_V2
 * (1<<15) message flag rules, custom_id length limits, Action Row constraints (<=5 action
 * rows per message, <=5 buttons per row), select-menu option count limits, and modal
 * structural rules (title <=45 chars, 1-5 components). Written from the doc first; the
 * implementation is built/fixed until this is green.
 */
import { describe, it, expect } from "vitest";
import { createDiscordTestApp, api, botHeaders, json, seededIds } from "../helpers.js";
import { getDiscordStore } from "../../store.js";

function ids(store: ReturnType<typeof createDiscordTestApp>["store"]) {
  const s = seededIds(store);
  return {
    appId: s.app,
    bot: s.bot,
    channel: s.general,
  };
}

async function sendMessage(
  app: ReturnType<typeof createDiscordTestApp>["app"],
  channelId: string,
  body: Record<string, unknown>,
) {
  return app.request(api(`/channels/${channelId}/messages`), {
    method: "POST",
    headers: botHeaders(),
    body: JSON.stringify(body),
  });
}

describe("components.mdx — IS_COMPONENTS_V2 flag (1<<15 = 32768)", () => {
  it("a message sent with IS_COMPONENTS_V2 flag round-trips the flag", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      flags: 32768,
      components: [
        {
          type: 1,
          components: [{ type: 2, style: 1, label: "Click", custom_id: "btn" }],
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ flags: number }>(res);
    // IS_COMPONENTS_V2 bit (1<<15) must be preserved.
    expect((msg.flags & 32768) !== 0).toBe(true);
  });

  it("a standard message (without IS_COMPONENTS_V2) echoes components as-is", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const components = [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: "Accept", custom_id: "accept" },
          { type: 2, style: 4, label: "Decline", custom_id: "decline" },
        ],
      },
    ];
    const res = await sendMessage(app, channel, { content: "Pick one", components });
    expect(res.status).toBe(200);
    const msg = await json<{ components: unknown[] }>(res);
    // Components round-trip when the flag is not set.
    expect(Array.isArray(msg.components)).toBe(true);
    expect(msg.components.length).toBeGreaterThan(0);
  });
});

describe("components.mdx — Component types (v1)", () => {
  it("stores and echoes Action Row (type 1) with Button (type 2) children", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "Choose",
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: "Yes", custom_id: "yes" },
            { type: 2, style: 4, label: "No", custom_id: "no" },
          ],
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ type: number; components: unknown[] }> }>(res);
    expect(msg.components[0]!.type).toBe(1);
    expect(msg.components[0]!.components.length).toBe(2);
  });

  it("stores and echoes String Select (type 3) with options", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "Pick",
      components: [
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "pick_one",
              options: [
                { label: "A", value: "a" },
                { label: "B", value: "b" },
              ],
            },
          ],
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{
      components: Array<{ type: number; components: Array<{ type: number; options: unknown[] }> }>;
    }>(res);
    expect(msg.components[0]!.components[0]!.type).toBe(3);
    expect(msg.components[0]!.components[0]!.options.length).toBe(2);
  });

  it("stores Link Button (style 5) without a custom_id", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "link",
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "Visit", url: "https://discord.com" }] }],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ components: Array<{ url: string }> }> }>(res);
    expect(msg.components[0]!.components[0]!.url).toBe("https://discord.com");
  });
});

describe("components.mdx — custom_id limits (1-100 characters)", () => {
  it("accepts a custom_id of exactly 100 characters", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "X", custom_id: "x".repeat(100) }] }],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ components: Array<{ custom_id: string }> }> }>(res);
    expect(msg.components[0]!.components[0]!.custom_id.length).toBe(100);
  });

  it("rejects a custom_id longer than 100 characters -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "X", custom_id: "x".repeat(101) }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — Button validation", () => {
  it("rejects a button label longer than 80 characters -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "L".repeat(81), custom_id: "btn" }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("rejects a link button url longer than 512 characters -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [
        { type: 1, components: [{ type: 2, style: 5, label: "Visit", url: "https://example.com/" + "a".repeat(493) }] },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("rejects a non-link button without custom_id -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Click" }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("rejects a link button without url -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "test",
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "Visit", custom_id: "btn" }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — Action Row constraints", () => {
  it("a message can carry up to 5 action rows", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const components = Array.from({ length: 5 }, (_, i) => ({
      type: 1,
      components: [{ type: 2, style: 1, label: `Btn ${i}`, custom_id: `btn${i}` }],
    }));
    const res = await sendMessage(app, channel, { content: "five rows", components });
    expect(res.status).toBe(200);
    const msg = await json<{ components: unknown[] }>(res);
    expect(msg.components.length).toBe(5);
  });

  it("each action row can carry up to 5 buttons", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "many buttons",
      components: [
        {
          type: 1,
          components: Array.from({ length: 5 }, (_, i) => ({
            type: 2,
            style: 1,
            label: `B${i}`,
            custom_id: `b${i}`,
          })),
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ components: unknown[] }> }>(res);
    expect(msg.components[0]!.components.length).toBe(5);
  });

  it("C1: rejects more than 5 top-level action rows -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const components = Array.from({ length: 6 }, (_, i) => ({
      type: 1,
      components: [{ type: 2, style: 1, label: `Btn ${i}`, custom_id: `btn${i}` }],
    }));
    const res = await sendMessage(app, channel, { content: "too many rows", components });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("C1: rejects more than 5 buttons in a single action row -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "too many buttons",
      components: [
        {
          type: 1,
          components: Array.from({ length: 6 }, (_, i) => ({
            type: 2,
            style: 1,
            label: `B${i}`,
            custom_id: `b${i}`,
          })),
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("C1: rejects mixing a button and a select in the same action row -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "mixed row",
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: "Btn", custom_id: "btn" },
            { type: 3, custom_id: "sel", options: [{ label: "A", value: "a" }] },
          ],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("C1: rejects multiple selects in one action row -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "two selects",
      components: [
        {
          type: 1,
          components: [
            { type: 3, custom_id: "sel1", options: [{ label: "A", value: "a" }] },
            { type: 3, custom_id: "sel2", options: [{ label: "B", value: "b" }] },
          ],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — C3: select max_values lower bound", () => {
  it("rejects max_values: 0 on a select menu -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "bad select",
      components: [
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "sel",
              options: [{ label: "A", value: "a" }],
              max_values: 0,
            },
          ],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — C4: custom_id uniqueness", () => {
  it("rejects duplicate custom_ids across buttons in the same message -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "dup custom_id",
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: "A", custom_id: "same" },
            { type: 2, style: 1, label: "B", custom_id: "same" },
          ],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — C5: modal-only types forbidden in message action rows", () => {
  it("rejects a Text Input (type 4) in a message action row -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "bad component",
      components: [
        {
          type: 1,
          components: [{ type: 4, custom_id: "text_input", style: 1, label: "Name" }],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — C6: premium button (style 6)", () => {
  it("rejects a premium button without sku_id -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "premium button no sku",
      components: [{ type: 1, components: [{ type: 2, style: 6 }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });

  it("accepts a premium button with sku_id and no custom_id/label/url -> 200", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "premium button ok",
      components: [{ type: 1, components: [{ type: 2, style: 6, sku_id: "1234567890123456789" }] }],
    });
    expect(res.status).toBe(200);
  });

  it("rejects a premium button that also has a custom_id -> 50035", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      content: "premium button with custom_id",
      components: [{ type: 1, components: [{ type: 2, style: 6, sku_id: "1234567890123456789", custom_id: "bad" }] }],
    });
    expect(res.status).toBe(400);
    expect((await json<{ code: number }>(res)).code).toBe(50035);
  });
});

describe("components.mdx — Select menu option count (<=25)", () => {
  it("accepts a String Select with 25 options", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const options = Array.from({ length: 25 }, (_, i) => ({ label: `Option ${i}`, value: `v${i}` }));
    const res = await sendMessage(app, channel, {
      content: "select",
      components: [{ type: 1, components: [{ type: 3, custom_id: "sel", options }] }],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ components: Array<{ options: unknown[] }> }> }>(res);
    expect(msg.components[0]!.components[0]!.options.length).toBe(25);
  });
});

describe("components.mdx — Modal interaction (callback type 9)", () => {
  it("modal callback stores custom_id and title in the interaction data", async () => {
    const { app, store } = createDiscordTestApp();
    const ds = getDiscordStore(store);
    const { channel } = ids(store);

    // Trigger an APPLICATION_COMMAND interaction.
    const triggerRes = await app.request(`http://localhost:4099/__emulate/interactions`, {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({ type: 2, commandName: "ping", channelSnowflake: channel }),
    });
    const t = (await triggerRes.json()) as { id: string; token: string };

    // Respond with MODAL (type 9).
    const cbRes = await app.request(api(`/interactions/${t.id}/${t.token}/callback`), {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({
        type: 9,
        data: {
          custom_id: "feedback_modal",
          title: "Share Feedback",
          components: [{ type: 18, label: "Your name", component: { type: 4, custom_id: "name", style: 1 } }],
        },
      }),
    });
    expect(cbRes.status).toBe(204);
    // The interaction is marked as acknowledged.
    const interaction = ds.interactions.findOneBy("snowflake", t.id);
    expect(interaction?.callback_used).toBe(true);
  });

  it("a modal title can be up to 45 characters", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const triggerRes = await app.request(`http://localhost:4099/__emulate/interactions`, {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({ type: 2, commandName: "ping", channelSnowflake: channel }),
    });
    const t = (await triggerRes.json()) as { id: string; token: string };

    const cbRes = await app.request(api(`/interactions/${t.id}/${t.token}/callback`), {
      method: "POST",
      headers: botHeaders(),
      body: JSON.stringify({
        type: 9,
        data: {
          custom_id: "m",
          title: "A".repeat(45),
          components: [{ type: 18, label: "Q", component: { type: 4, custom_id: "q", style: 1 } }],
        },
      }),
    });
    expect(cbRes.status).toBe(204);
  });
});

describe("components.mdx — v2 component types stored and echoed", () => {
  it("stores Section (type 9) inside a v2 message", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      flags: 32768,
      components: [
        {
          type: 9,
          components: [{ type: 10, content: "Hello world" }],
          accessory: { type: 11, media: { url: "https://example.com/img.png" } },
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ type: number }> }>(res);
    expect(msg.components[0]!.type).toBe(9);
  });

  it("stores Text Display (type 10) and Container (type 17) in a v2 message", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      flags: 32768,
      components: [
        {
          type: 17,
          components: [{ type: 10, content: "Inside container" }],
        },
      ],
    });
    expect(res.status).toBe(200);
    const msg = await json<{
      components: Array<{ type: number; components: Array<{ type: number; content: string }> }>;
    }>(res);
    expect(msg.components[0]!.type).toBe(17);
    expect(msg.components[0]!.components[0]!.type).toBe(10);
    expect(msg.components[0]!.components[0]!.content).toBe("Inside container");
  });

  it("stores Separator (type 14) in a v2 message", async () => {
    const { app, store } = createDiscordTestApp();
    const { channel } = ids(store);
    const res = await sendMessage(app, channel, {
      flags: 32768,
      components: [{ type: 14 }],
    });
    expect(res.status).toBe(200);
    const msg = await json<{ components: Array<{ type: number }> }>(res);
    expect(msg.components[0]!.type).toBe(14);
  });
});

describe("components: Collapsible, Overflow Menu and Color Picker", () => {
  const text = { type: 10, content: "hi" };
  const fold = (components: unknown[]) => ({ type: 24, items: [{ label: "More", components }] });
  const menu = (...items: unknown[]) => ({ type: 25, groups: [{ label: "Actions", components: items }] });
  const item = (extra: object = {}) => ({ type: 26, label: "Edit", custom_id: "edit", ...extra });
  const row = (...components: unknown[]) => ({ type: 1, components });
  const button = { type: 2, style: 1, label: "Go", custom_id: "go" };
  const select = { type: 3, custom_id: "pick", options: [{ label: "A", value: "a" }] };

  const post = async (component: unknown, flags = 32768) => {
    const { app, store } = createDiscordTestApp();
    return sendMessage(app, ids(store).channel, { flags, components: [component] });
  };

  it.each([
    ["a collapsible at the top level", fold([text, row(button)])],
    ["a collapsible in a container", { type: 17, components: [fold([text])] }],
    ["an overflow menu beside a button", row(button, menu(item(), item({ custom_id: "delete", style: 2 })))],
    ["an overflow menu as a section accessory", { type: 9, components: [text], accessory: menu(item()) }],
    ["a link menu item", row(menu({ type: 26, label: "Docs", style: 3, url: "https://example.com" }))],
  ])("accepts and echoes %s", async (_name, component) => {
    const res = await post(component);
    expect(res.status).toBe(200);
    expect((await json<{ components: unknown[] }>(res)).components).toMatchObject([component]);
  });

  it.each([
    ["a collapsible inside a collapsible", fold([fold([text])])],
    ["a collapsible item without a label", { type: 24, items: [{ components: [text] }] }],
    ["an empty collapsible", { type: 24, items: [] }],
    ["an overflow menu at the top level", menu(item())],
    ["an overflow menu beside a select", row(select, menu(item()))],
    ["more than eight menu items", row(menu(...Array.from({ length: 9 }, (_, i) => item({ custom_id: `i${i}` }))))],
    ["a link menu item with a custom_id", row(menu(item({ style: 3, url: "https://example.com" })))],
    ["a menu item reusing a button's custom_id", row(button, menu(item({ custom_id: "go" })))],
    ["a color picker in a message", { type: 28, custom_id: "color" }],
  ])("rejects %s", async (_name, component) => {
    const res = await post(component);
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ code: 50035 });
  });

  it.each([
    ["a null item", [null]],
    ["an item whose components is not an array", [{ label: "More", components: {} }]],
  ])("rejects %s, and still lists the channel when a webhook sent it", async (_name, items) => {
    expect((await post({ type: 24, items })).status).toBe(400);

    const { app, store } = createDiscordTestApp();
    const channel = api(`/channels/${ids(store).channel}`);
    const send = (url: string, body: unknown) =>
      app.request(url, { method: "POST", headers: botHeaders(), body: JSON.stringify(body) });
    const hook = await json<{ id: string; token: string }>(await send(`${channel}/webhooks`, { name: "hook" }));
    await send(api(`/webhooks/${hook.id}/${hook.token}`), { flags: 32768, components: [{ type: 24, items }] });
    expect((await app.request(`${channel}/messages`, { headers: botHeaders() })).status).toBe(200);
  });

  it("accepts them in an edit that sets the IS_COMPONENTS_V2 flag", async () => {
    const { app, store } = createDiscordTestApp();
    const channel = ids(store).channel;
    const { id } = await json<{ id: string }>(await sendMessage(app, channel, { content: "plain" }));
    const res = await app.request(api(`/channels/${channel}/messages/${id}`), {
      method: "PATCH",
      headers: botHeaders(),
      body: JSON.stringify({ content: "", flags: 32768, components: [fold([text])] }),
    });
    expect(res.status).toBe(200);
  });

  it("assigns ids to nested components sent with id 0", async () => {
    const zero = { ...text, id: 0 };
    const nested = await json<{ components: Array<{ items: Array<{ components: Array<{ id: number }> }> }> }>(
      await post(fold([zero])),
    );
    expect(nested.components[0]!.items[0]!.components[0]!.id).toBeGreaterThan(0);
    const section = await json<{ components: Array<{ accessory: { id: number } }> }>(
      await post({ type: 9, components: [text], accessory: { ...button, id: 0 } }),
    );
    expect(section.components[0]!.accessory.id).toBeGreaterThan(0);
  });

  it("rejects them without the IS_COMPONENTS_V2 flag", async () => {
    expect((await post(fold([text]), 0)).status).toBe(400);
    expect((await post(row(menu(item())), 0)).status).toBe(400);
  });
});
