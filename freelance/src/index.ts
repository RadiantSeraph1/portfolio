import type { Env } from "./env";
import { heavy } from "./heavy";

export { Heavy } from "./heavy";
/** Only passes requests on. Everything that takes processing time happens in the Durable Object. */
export default {
  fetch: (request, env) => heavy(env).fetch(request),
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(heavy(env).tick());
  },
} satisfies ExportedHandler<Env>;
