import { env } from "cloudflare:workers";
import { handleMcpWorkerRequest } from "./handler.ts";

export default {
  fetch(request: Request): Promise<Response> {
    return handleMcpWorkerRequest(request, {
      apiOrigin: env.KUBIK_API_ORIGIN,
      allowedHosts: env.ALLOWED_HOSTS,
      allowedOrigins: env.ALLOWED_ORIGINS,
    });
  },
} satisfies ExportedHandler;
