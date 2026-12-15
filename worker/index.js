/**
 * PostalTok relay Worker entry point.
 *
 * Routes /ws to the global "Lobby" Durable Object.
 * Everything else returns a plain text info page.
 */

import { Lobby } from "./lobby.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws" || url.pathname === "/ws/") {
      const id = env.LOBBY.idFromName("lobby");
      const stub = env.LOBBY.get(id);
      return stub.fetch(request);
    }

    return new Response(
      "PostalTok relay\nEndpoint: wss://<this-worker>/\n",
      { status: 200, headers: { "Content-Type": "text/plain" } }
    );
  },
};
