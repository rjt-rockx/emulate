import { gatewayUrlFromBaseUrl, readBody, requireBot, unauthorized } from "../helpers.js";
import type { DiscordRouteContext } from "../context.js";
import type { GatewayControl } from "../gateway/server.js";
import { getGateway } from "../runtime.js";

/** Gateway bootstrap: tells a bot which WebSocket URL to connect to. */
export function gatewayRoutes(ctx: DiscordRouteContext): void {
  const { app, store, baseUrl } = ctx;

  app.get("/api/v:version/gateway", (c) => c.json({ url: gatewayUrlFromBaseUrl(baseUrl) }));

  app.get("/api/v:version/gateway/bot", (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    return c.json({
      url: gatewayUrlFromBaseUrl(baseUrl),
      shards: 1,
      session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
    });
  });

  // Emulator control plane: break the calling bot's gateway connection on purpose, to test how it
  // recovers. Not a real Discord route.
  app.post("/__emulate/gateway", async (c) => {
    const g = requireBot(c, store);
    if (g instanceof Response) return g;
    if (!g.auth.user) return unauthorized(c);
    return c.json(getGateway(store, baseUrl).control(g.auth.user.snowflake, await readBody<GatewayControl>(c)));
  });
}
