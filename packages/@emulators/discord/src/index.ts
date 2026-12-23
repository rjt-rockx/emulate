import {
  type Context,
  type Hono,
  type AppEnv,
  type Store,
  type WebhookDispatcher,
  type TokenMap,
  type ServicePlugin,
} from "@emulators/core";
import { getDiscordRuntime, clearDiscordRuntime } from "./runtime.js";
import { getRateLimiter } from "./rateLimiter.js";
import { GatewayServer } from "./gateway/server.js";
import { discordError } from "./helpers.js";
import { type DiscordRouteContext } from "./context.js";
import { seedDefaults } from "./seed.js";

import { usersRoutes } from "./routes/users.js";
import { guildsRoutes } from "./routes/guilds.js";
import { channelsRoutes } from "./routes/channels.js";
import { messagesRoutes } from "./routes/messages.js";
import { reactionsRoutes } from "./routes/reactions.js";
import { gatewayRoutes } from "./routes/gateway.js";
import { oauthRoutes } from "./routes/oauth.js";
import { applicationCommandsRoutes } from "./routes/applicationCommands.js";
import { interactionsRoutes } from "./routes/interactions.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import { extrasRoutes } from "./routes/extras.js";
import { guildResourcesRoutes } from "./routes/guildResources.js";
import { threadsRoutes } from "./routes/threads.js";
import { guildMiscRoutes } from "./routes/guildMisc.js";
import { moderationRoutes } from "./routes/moderation.js";
import { templatesRoutes } from "./routes/templates.js";
import { pollsRoutes } from "./routes/polls.js";
import { roleConnectionsRoutes } from "./routes/roleConnections.js";
import { guildSettingsRoutes } from "./routes/guildSettings.js";
import { soundboardRoutes } from "./routes/soundboard.js";
import { inspectorRoutes } from "./routes/inspector.js";
import { monetizationRoutes } from "./routes/monetization.js";
import { integrationsRoutes } from "./routes/integrations.js";
import { applicationManagementRoutes } from "./routes/applicationManagement.js";
import { commandPermissionsRoutes } from "./routes/commandPermissions.js";
import { lobbiesRoutes } from "./routes/lobbies.js";
import { voiceRoutes } from "./routes/voice.js";
import { miscRoutes } from "./routes/misc.js";
import { eventWebhookRoutes } from "./eventWebhooks.js";

/** Discord's shape for errors raised outside a route, e.g. `{"message": "404: Not Found", "code": 0}`. */
function formatError(error: unknown, c: Context<AppEnv>, status: number): Response {
  const reason = status < 500 && error instanceof Error ? error.message : "Internal Server Error";
  return discordError(c, status, `${status}: ${reason}`);
}

export const discordPlugin: ServicePlugin = {
  name: "discord",
  rateLimit: false,
  formatError,

  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, _tokenMap?: TokenMap): void {
    const runtime = getDiscordRuntime(store);
    const ctx: DiscordRouteContext = { app, store, webhooks, baseUrl, bus: runtime.bus };

    // Discord sends a bare `application/json`, and strict clients (discord.py) match it exactly.
    app.use("*", (c, next) => {
      const json = c.json.bind(c);
      c.json = (data, status, headers) => json(data, status, headers ?? { "Content-Type": "application/json" });
      return next();
    });

    // Discord-style rate limiting: real per-route buckets + a global budget. Every REST
    // response carries the X-RateLimit-* headers; an exhausted bucket returns a 429 with a
    // Retry-After. Limits are generous by default (see DEFAULT_RATE_LIMIT) so normal usage
    // never trips — a client testing its 429 handling can tighten them via setRateLimitConfig.
    app.use("*", async (c, next) => {
      if (!c.req.path.startsWith("/api/")) {
        await next();
        return;
      }
      const limiter = getRateLimiter(store);
      if (!limiter.enabled) {
        await next();
        return;
      }
      const decision = limiter.check(c.req.method, c.req.path);
      const resetAfter = (decision.resetAfterMs / 1000).toFixed(3);
      c.header("X-RateLimit-Limit", String(decision.limit));
      c.header("X-RateLimit-Remaining", String(decision.remaining));
      c.header("X-RateLimit-Reset", String((Date.now() + decision.resetAfterMs) / 1000));
      c.header("X-RateLimit-Reset-After", resetAfter);
      c.header("X-RateLimit-Bucket", decision.bucket);
      if (!decision.allowed) {
        c.header("Retry-After", resetAfter);
        c.header("X-RateLimit-Scope", decision.global ? "global" : "user");
        if (decision.global) c.header("X-RateLimit-Global", "true");
        // The standard rate-limit body carries no `code` (topics/rate-limits.mdx); it is optional
        // and absent from every documented example.
        return c.json(
          {
            message: "You are being rate limited.",
            retry_after: decision.resetAfterMs / 1000,
            global: decision.global,
          },
          429,
        );
      }
      await next();
    });

    gatewayRoutes(ctx);
    oauthRoutes(ctx);
    usersRoutes(ctx);
    guildsRoutes(ctx);
    channelsRoutes(ctx);
    messagesRoutes(ctx);
    reactionsRoutes(ctx);
    applicationCommandsRoutes(ctx);
    interactionsRoutes(ctx);
    webhooksRoutes(ctx);
    extrasRoutes(ctx);
    guildResourcesRoutes(ctx);
    threadsRoutes(ctx);
    guildMiscRoutes(ctx);
    moderationRoutes(ctx);
    templatesRoutes(ctx);
    pollsRoutes(ctx);
    roleConnectionsRoutes(ctx);
    guildSettingsRoutes(ctx);
    soundboardRoutes(ctx);
    monetizationRoutes(ctx);
    integrationsRoutes(ctx);
    applicationManagementRoutes(ctx);
    commandPermissionsRoutes(ctx);
    lobbiesRoutes(ctx);
    voiceRoutes(ctx);
    miscRoutes(ctx);
    eventWebhookRoutes(ctx);
    inspectorRoutes(ctx);
  },

  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },

  upgrade(upgrade, store, baseUrl): void {
    const raw = upgrade.take();
    if (!raw) return;
    const runtime = getDiscordRuntime(store);
    runtime.gateway ??= new GatewayServer(store, baseUrl, runtime.bus);
    runtime.gateway.handleUpgrade(raw.request, raw.socket, raw.head);
  },

  async close(store): Promise<void> {
    await clearDiscordRuntime(store);
  },
};

export default discordPlugin;

// Public surface mirrors the sibling emulators: the plugin, its store accessor, entities, and the
// seed contract. Everything else (gateway/permissions/serializer internals) is imported directly by
// this package's own tests, not re-exported.
export { type DiscordRouteContext } from "./context.js";
export { getDiscordStore, type DiscordStore } from "./store.js";
export { seedFromConfig, seedDefaults, type DiscordSeedConfig } from "./seed.js";
export * from "./entities.js";
