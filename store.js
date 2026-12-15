/**
 * Local message history store.
 *
 * Persists one JSON file per conversation in the app userData dir:
 *   <userData>/history/<conversation>.json
 *
 * Never touches the network. Never stores on the server.
 */

const fs = require("node:fs");
const path = require("node:path");

class Store {
  constructor() {
    let dir = path.join(process.cwd(), "history");
    try {
      const { app } = require("electron");
      dir = path.join(app.getPath("userData"), "history");
    } catch (e) {
      // not in Electron main; keep cwd fallback
    }
    this.dir = dir;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _file(conversation) {
    const safe = String(conversation).replace(/[^a-zA-Z0-9\-_]/g, "_");
    return path.join(this.dir, `${safe}.json`);
  }

  getHistory(conversation) {
    const file = this._file(conversation);
    if (!fs.existsSync(file)) return [];
    try {
      const raw = fs.readFileSync(file, "utf8");
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) {
      return [];
    }
  }

  appendMessage(conversation, message) {
    const history = this.getHistory(conversation);
    history.push(message);
    const trimmed = history.slice(-2000);
    const file = this._file(conversation);
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2));
  }
}

module.exports = { Store };
