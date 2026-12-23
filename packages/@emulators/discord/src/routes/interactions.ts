import type { Context, AppEnv } from "@emulators/core";
import type { DiscordRouteContext } from "../context.js";
import { getDiscordStore } from "../store.js";
import {
  attachmentsAfterEdit,
  requireBot,
  notFound,
  unknownMessage,
  unknownWebhook,
  discordError,
  invalidFormBody,
  flagsAfterEdit,
  isEphemeral,
  MessageFlags,
  parseMessageBody,
  toAPIMessage,
  redactMessageContent,
} from "../helpers.js";
import type { DiscordMessage } from "../entities.js";
import { mentionColumns, normalizePoll, validateComponentsV2Edit, validatePollRequest } from "../messageBody.js";
import { ComponentType } from "../constants.js";
import { Intents } from "../gateway/intents.js";
import { buildInteraction, type TriggerInput } from "../interactions/trigger.js";
import {
  routeInteraction,
  applyInteractionResponse,
  getOriginalResponse,
  hasInvalidResponseFlags,
  type InteractionResponse,
} from "../interactions/dispatch.js";

export function interactionsRoutes(ctx: DiscordRouteContext): void {
  const { app, store, bus, baseUrl } = ctx;

  // Respond to an interaction (used by Gateway bots after INTERACTION_CREATE).
  app.post("/api/v:version/interactions/:interactionId/:token/callback", async (c) => {
    const ds = getDiscordStore(store);
    const interaction = ds.interactions.findOneBy("snowflake", c.req.param("interactionId"));
    // Unknown id/token, or a token whose 15-minute window has elapsed -> 10062.
    if (
      !interaction ||
      interaction.token !== c.req.param("token") ||
      new Date(interaction.expires_at).getTime() < Date.now()
    ) {
      return discordError(c, 404, "Unknown interaction", 10062);
    }
    // The initial response may be sent exactly once; a second ack -> 40060.
    if (interaction.callback_used) {
      return discordError(c, 400, "Interaction has already been acknowledged.", 40060);
    }
    // Replies with files arrive as multipart/form-data.
    const parsed = await parseMessageBody(c, baseUrl, interaction.channel_snowflake ?? "");
    const response = { type: 1, ...parsed.body } as InteractionResponse;

    // Validate flags on message-bearing callbacks.
    const callbackType = response.type;
    if (callbackType === 4 || callbackType === 5 || callbackType === 7) {
      const flags = typeof response.data?.flags === "number" ? response.data.flags : 0;
      if (flags !== 0 && hasInvalidResponseFlags(flags)) {
        return discordError(c, 400, "Invalid Form Body", 50035, {
          errors: {
            data: {
              flags: {
                _errors: [
                  { code: "MESSAGE_FLAG_NOT_SETTABLE", message: "This flag cannot be set on an interaction response." },
                ],
              },
            },
          },
        });
      }
    }

    if (callbackType === 4 && response.data?.poll) {
      const pollError = validatePollRequest(c, response.data.poll);
      if (pollError) return pollError;
    }

    // Validate autocomplete result (type 8): choices max 25.
    if (callbackType === 8) {
      const choices = response.data?.choices;
      if (Array.isArray(choices) && choices.length > 25) {
        return invalidFormBody(c, { "data.choices": "Must be 25 or fewer in length." });
      }
    }

    // Validate modal response (type 9): custom_id 1-100, title <=45, components 1-5.
    if (callbackType === 9) {
      const data = response.data ?? {};
      const customId = typeof data.custom_id === "string" ? data.custom_id : "";
      const title = typeof data.title === "string" ? data.title : "";
      const components = Array.isArray(data.components) ? data.components : [];
      if (customId.length < 1 || customId.length > 100) {
        return invalidFormBody(c, { "data.custom_id": "Must be between 1 and 100 in length." });
      }
      if (title.length < 1 || title.length > 45) {
        return invalidFormBody(c, { "data.title": "Must be 45 or fewer in length." });
      }
      if (components.length < 1 || components.length > 5) {
        return invalidFormBody(c, { "data.components": "Must be between 1 and 5 in length." });
      }
      for (const [i, label] of (components as Array<{ component?: Record<string, unknown> }>).entries()) {
        const input = label?.component;
        if (!input || input.type !== ComponentType.ColorPicker || input.default == null) continue;
        const color = input.default;
        if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color > 0xffffff) {
          return invalidFormBody(c, {
            [`data.components.${i}.component.default`]: "int value should be between 0 and 16777215.",
          });
        }
      }
    }

    const result = applyInteractionResponse(ds, bus, store, interaction, response, parsed.attachments);

    // with_response is a boolean query param; Discord accepts both `true` and `1` (discord.py 2.7+
    // sends `1`). Treat any documented truthy value as true.
    const withResponse = c.req.query("with_response");
    if (withResponse === "true" || withResponse === "1") {
      const msgSnowflake = result.message?.snowflake;
      const msgFlags = result.message?.flags ?? 0;
      const isEph = (msgFlags & 64) !== 0;
      const message = msgSnowflake ? ds.messages.findOneBy("snowflake", msgSnowflake) : undefined;

      // Build the resource object per doc:
      // - `message` only for CHANNEL_MESSAGE_WITH_SOURCE (4) and UPDATE_MESSAGE (7)
      // - `activity_instance` only for LAUNCH_ACTIVITY (12)
      // - `response_message_loading` is true on a DEFERRED callback
      const resourceExtra: Record<string, unknown> = {};
      if ((callbackType === 4 || callbackType === 7) && message) {
        resourceExtra.message = toAPIMessage(message, ds);
      }
      if (callbackType === 12) {
        resourceExtra.activity_instance = {};
      }
      if (result.isDeferred) {
        resourceExtra.response_message_loading = true;
      }

      return c.json({
        interaction: {
          id: interaction.snowflake,
          type: interaction.type,
          ...(msgSnowflake ? { response_message_id: msgSnowflake, response_message_ephemeral: isEph } : {}),
        },
        resource: {
          type: callbackType,
          ...resourceExtra,
        },
      });
    }
    return new Response(null, { status: 204 });
  });

  /**
   * The message a token-authenticated webhook route addresses: the interaction's `@original`, or a message
   * sent with that webhook or interaction token. @discordjs/rest percent-encodes `@original`, which Hono decodes.
   */
  const resolveMessage = (c: Context<AppEnv>): DiscordMessage | Response => {
    const ds = getDiscordStore(store);
    const token = c.req.param("token") ?? "";
    const messageId = c.req.param("messageId") ?? "";
    if (messageId === "@original") {
      return ds.messages.findOneBy("snowflake", getOriginalResponse(store, token) ?? "") ?? notFound(c);
    }
    const webhook = ds.webhooks.findOneBy("snowflake", c.req.param("appId") ?? "");
    const interaction = ds.interactions.findOneBy("token", token);
    const isWebhook = webhook?.token === token;
    if (!isWebhook && !interaction) return unknownWebhook(c);
    const message = ds.messages.findOneBy("snowflake", messageId);
    const sentWithToken = isWebhook
      ? message?.webhook_snowflake === webhook.snowflake
      : message?.channel_snowflake === interaction?.channel_snowflake &&
        message?.author_snowflake ===
          ds.applications.findOneBy("snowflake", interaction?.application_snowflake ?? "")?.bot_user_snowflake;
    return message && sentWithToken ? message : unknownMessage(c);
  };

  // Note: POST /webhooks/:id/:token (interaction followup OR webhook execute) is handled in
  // webhooks.ts, which disambiguates by whether the token is an interaction or webhook token.

  app.get("/api/v:version/webhooks/:appId/:token/messages/:messageId", (c) => {
    const message = resolveMessage(c);
    if (message instanceof Response) return message;
    return c.json(toAPIMessage(message, getDiscordStore(store)));
  });

  app.patch("/api/v:version/webhooks/:appId/:token/messages/:messageId", async (c) => {
    const ds = getDiscordStore(store);
    const message = resolveMessage(c);
    if (message instanceof Response) return message;
    const { body, attachments: uploaded } = await parseMessageBody(c, baseUrl, message.channel_snowflake);
    // Editing a deferred response is what ends its "thinking" state.
    const patch: Record<string, unknown> = {
      edited_timestamp: new Date().toISOString(),
      flags: flagsAfterEdit(message.flags, body.flags) & ~MessageFlags.Loading,
    };
    // A null content clears it, which turning a reply into a Components V2 message requires.
    if (typeof body.content === "string" || body.content === null)
      Object.assign(patch, { content: body.content ?? "" }, mentionColumns(body));
    if (body.embeds !== undefined) patch.embeds = body.embeds;
    if (body.components !== undefined) patch.components = body.components;
    const attachments = attachmentsAfterEdit(message.attachments, body, uploaded);
    if (attachments) patch.attachments = attachments;
    // A poll can be added only while filling in a deferred response.
    if (body.poll && message.flags & MessageFlags.Loading) {
      const pollError = validatePollRequest(c, body.poll);
      if (pollError) return pollError;
      patch.poll = normalizePoll(body.poll);
    }
    const v2Error = validateComponentsV2Edit(c, message, patch);
    if (v2Error) return v2Error;
    ds.messages.update(message.id, patch);
    const updated = ds.messages.findOneBy("snowflake", message.snowflake)!;
    const payload = toAPIMessage(updated, ds);
    if (!isEphemeral(updated.flags)) {
      bus.publish({
        t: "MESSAGE_UPDATE",
        guildId: updated.guild_snowflake,
        requiredIntents: updated.guild_snowflake ? Intents.GuildMessages : Intents.DirectMessages,
        d: payload,
        redactedData: redactMessageContent(payload),
        messageAuthorId: updated.author_snowflake,
        messageMentionIds: updated.mention_snowflakes,
      });
    }
    return c.json(payload);
  });

  app.delete("/api/v:version/webhooks/:appId/:token/messages/:messageId", (c) => {
    const message = resolveMessage(c);
    if (message instanceof Response) return message;
    getDiscordStore(store).messages.delete(message.id);
    if (!isEphemeral(message.flags)) {
      bus.publish({
        t: "MESSAGE_DELETE",
        guildId: message.guild_snowflake,
        requiredIntents: message.guild_snowflake ? Intents.GuildMessages : Intents.DirectMessages,
        d: {
          id: message.snowflake,
          channel_id: message.channel_snowflake,
          guild_id: message.guild_snowflake ?? undefined,
        },
      });
    }
    return new Response(null, { status: 204 });
  });

  // Emulator control plane: simulate a user triggering an interaction. Not a real Discord
  // route. Routes the interaction to the bot over the Gateway and/or the HTTP endpoint.
  app.post("/__emulate/interactions", async (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    const { ds } = g;
    const input = (await c.req.json().catch(() => ({}))) as TriggerInput;
    const built = buildInteraction(ds, input);
    if (!built) return notFound(c);
    const result = await routeInteraction(bus, built.application, built.payload);
    if (result.httpResponse) applyInteractionResponse(ds, bus, store, built.record, result.httpResponse);
    return c.json({
      id: built.record.snowflake,
      token: built.record.token,
      interaction: built.payload,
      response: result.httpResponse ?? null,
      delivered: result.delivered,
    });
  });
}
