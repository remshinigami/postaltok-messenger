/**
 * PostalTok relay — Durable Object "Lobby".
 *
 * Holds the global user registry (username -> { idPub, encPub, registeredAt }),
 * the set of connected WebSocket clients, broadcasts the registry, and routes
 * encrypted envelopes. The Durable Object never inspects or decrypts payloads.
 */

export class Lobby {
  constructor(state, env) {
    this.state = state;
    this.storage = state.storage;

    // Connected WebSocket clients: socket -> { username }
    this.clients = new Map();

    // Registry loaded from durable storage: username -> { idPub, encPub, registeredAt }
    this.registry = {};
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Associate this socket with the Durable Object and start accepting messages.
    this.state.acceptWebSocket(server);
    server.accept();

    this.clients.set(server, { username: null });

    server.addEventListener("message", (event) => this.onMessage(server, event.data));
    server.addEventListener("close", () => this.onClose(server));
    server.addEventListener("error", () => this.onClose(server));

    return new Response(null, { status: 101, webSocket: client });
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  broadcast(data) {
    const payload = JSON.stringify(data);
    for (const socket of this.clients.keys()) {
      try {
        socket.send(payload);
      } catch (e) {
        // send failures are handled on close
      }
    }
  }

  sendOne(socket, data) {
    try {
      socket.send(JSON.stringify(data));
    } catch (e) {
      // ignore
    }
  }

  async persistRegistry() {
    await this.state.storage.put("registry", this.registry);
  }

  registrySnapshot() {
    return {
      users: this.registry,
      online: Array.from(this.connectedUsernames()),
    };
  }

  connectedUsernames() {
    const set = new Set();
    for (const [, info] of this.clients) {
      if (info.username) set.add(info.username);
    }
    return set;
  }

  // ------------------------------------------------------------------
  // Connection lifecycle
  // ------------------------------------------------------------------

  async onClose(socket) {
    const info = this.clients.get(socket);
    this.clients.delete(socket);
    if (info && info.username) {
      // User went offline: registry stays (they remain a registered user),
      // but online set changes, so broadcast an updated snapshot.
      await this.broadcastSnapshot();
    }
  }

  async broadcastSnapshot() {
    this.broadcast({ type: "registry", ...this.registrySnapshot() });
  }

  // ------------------------------------------------------------------
  // Message handling
  // ------------------------------------------------------------------

  async onMessage(socket, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return; // ignore malformed frames
    }

    const info = this.clients.get(socket);

    switch (msg.type) {
      case "hello": {
        const { username, idPub, encPub } = msg || {};
        if (!username || typeof username !== "string" || !idPub || !encPub) {
          this.sendOne(socket, { type: "error", message: "invalid hello" });
          return;
        }

        const un = String(username).trim();
        if (!un) {
          this.sendOne(socket, { type: "error", message: "invalid username" });
          return;
        }

        const existing = this.registry[un];
        if (existing) {
          // First registration wins. Re-key attempts are rejected.
          if (existing.idPub !== idPub || existing.encPub !== encPub) {
            this.sendOne(socket, { type: "error", message: "username already registered" });
            return;
          }
        } else {
          this.registry[un] = {
            idPub,
            encPub,
            registeredAt: Date.now(),
          };
          await this.persistRegistry();
        }

        info.username = un;

        // Send the full registry to this client, then tell everyone else.
        this.sendOne(socket, { type: "registry", ...this.registrySnapshot() });
        await this.broadcastSnapshot();
        break;
      }

      case "dm": {
        const { to, from, ciphertext, nonce, sig } = msg || {};
        const target = this.findSocketByUsername(to);
        if (target) {
          this.sendOne(target, { type: "envelope", envelope: { type: "dm", to, from, ciphertext, nonce, sig } });
        }
        // If target is offline, the message is dropped (no offline storage on server).
        break;
      }

      case "group": {
        const { from, ciphertexts } = msg || {};
        if (!from || !Array.isArray(ciphertexts)) return;
        // Broadcast the fanout envelope to every connected client.
        this.broadcast({ type: "envelope", envelope: { type: "group", from, ciphertexts } });
        break;
      }

      default:
        // ignore unknown message types
        break;
    }
  }

  findSocketByUsername(username) {
    for (const [socket, info] of this.clients) {
      if (info.username === username) return socket;
    }
    return null;
  }
}
