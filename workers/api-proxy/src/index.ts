import { env } from "cloudflare:workers";
import { handleApiProxyRequest } from "./handler.ts";

export default {
  fetch(request: Request): Promise<Response> {
    return handleApiProxyRequest(request, env.UPSTREAM_ORIGIN);
  },
} satisfies ExportedHandler;
