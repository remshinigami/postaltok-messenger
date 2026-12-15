const { app, BrowserWindow, ipcMain, safeStorage } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const sodium = require("libsodium-wrappers");
const { Crypto } = require("./crypto.js");
const { Store } = require("./store.js");

// ---------------------------------------------------------------------------
// Relay WebSocket URL (wss only). Updated after the Cloudflare Worker is deployed.
// ---------------------------------------------------------------------------
const RELAY_URL = "wss://postaltok-relay.nctb-government.workers.dev/ws";

// ---------------------------------------------------------------------------
// Bootstrap libsodium
// ---------------------------------------------------------------------------
let crypto = null;
sodium.ready.then(() => {
  crypto = new Crypto();
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
let mainWindow = null;
let store = null;
let ws = null;
let username = null;
let keypair = null; // { signing, encryption }
let registry = {}; // username -> { idPub, encPub, registeredAt } (hex strings)
let online = new Set();
let reconnectTimer = null;
let reconnecting = false;
let connecting = false;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    title: "PostalTok",
    show: false,
    backgroundColor: "#0f172a",
    webPreferences: {
      preload: path.join(process.cwd(), "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(process.cwd(), "renderer", "index.html"));

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  store = new Store();
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// ---------------------------------------------------------------------------
// Keystore persistence (app-data)
// ---------------------------------------------------------------------------
const KEYSTORE_NAME = "keystore.json";

function keystorePath() {
  return path.join(app.getPath("userData"), KEYSTORE_NAME);
}

function encryptAtRest(plaintext) {
  // Prefer Electron safeStorage (OS-bound encryption).
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const enc = safeStorage.encryptString(plaintext); // Buffer / Uint8Array
      return { mode: "safestorage", data: Buffer.from(enc).toString("base64") };
    }
  } catch (e) {
    // fall through to fallback
  }
  // Fallback: blake2b-derived key from machine-specific data, XSalsa20-Poly1305 seal.
  const salt = sodium.randombytes_buf(16);
  const password = (process.platform + process.version + os.release() + (username || "")).trim();
  const key = deriveFallbackKey(password, salt);
  const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const box = sodium.crypto_secretbox_easy(
    sodium.from_string(plaintext),
    nonce,
    key
  );
  return {
    mode: "fallback",
    salt: sodium.to_hex(salt),
    nonce: sodium.to_hex(nonce),
    data: sodium.to_hex(box),
  };
}

function decryptAtRest(payload) {
  if (payload.mode === "safestorage") {
    return safeStorage.decryptString(Buffer.from(payload.data, "base64"));
  }
  if (payload.mode === "fallback") {
    const salt = sodium.from_hex(payload.salt);
    const nonce = sodium.from_hex(payload.nonce);
    const password = (process.platform + process.version + os.release() + (username || "")).trim();
    const key = deriveFallbackKey(password, salt);
    const dec = sodium.crypto_secretbox_open_easy(
      sodium.from_hex(payload.data),
      nonce,
      key
    );
    return sodium.to_string(dec, "utf8");
  }
  throw new Error("unknown keystore mode");
}

function saveKeystore(kp) {
  const doc = {
    version: 1,
    username,
    signing: {
      publicKey: sodium.to_hex(kp.signing.publicKey),
      privateKey: sodium.to_hex(kp.signing.privateKey),
    },
    encryption: {
      publicKey: sodium.to_hex(kp.encryption.publicKey),
      privateKey: sodium.to_hex(kp.encryption.privateKey),
    },
  };
  const payload = encryptAtRest(JSON.stringify(doc));
  fs.writeFileSync(keystorePath(), JSON.stringify(payload));
}

function loadKeystore() {
  if (!fs.existsSync(keystorePath())) return null;
  const raw = fs.readFileSync(keystorePath(), "utf8");
  const payload = JSON.parse(raw);
  const plaintext = decryptAtRest(payload);
  const doc = JSON.parse(plaintext);
  return {
    signing: {
      publicKey: sodium.from_hex(doc.signing.publicKey),
      privateKey: sodium.from_hex(doc.signing.privateKey),
    },
    encryption: {
      publicKey: sodium.from_hex(doc.encryption.publicKey),
      privateKey: sodium.from_hex(doc.encryption.privateKey),
    },
  };
}

// ---------------------------------------------------------------------------
// Crypto helpers
// ---------------------------------------------------------------------------
function deriveFallbackKey(password, salt) {
  // Deterministic key derivation via blake2b (crypto_generichash).
  return sodium.crypto_generichash(32, sodium.from_string(salt), sodium.from_string(password));
}

function hexToBytes(hex) {
  return sodium.from_hex(hex);
}

function signPayload(ciphertext, nonce) {
  const msg = Buffer.concat([ciphertext, nonce]);
  const sig = sodium.crypto_sign_detached(msg, keypair.signing.privateKey);
  return sodium.to_hex(sig);
}

function verifySig(ciphertext, nonce, sigHex, idPub) {
  const msg = Buffer.concat([ciphertext, nonce]);
  try {
    return sodium.crypto_sign_verify_detached(sodium.from_hex(sigHex), msg, idPub);
  } catch (e) {
    return false;
  }
}

function boxEncrypt(recipientEncPub, plaintext) {
  const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
  const box = sodium.crypto_box_easy(
    sodium.from_string(plaintext),
    nonce,
    recipientEncPub,
    keypair.encryption.privateKey
  );
  return { ciphertext: box, nonce };
}

function boxOpen(senderEncPub, nonce, ciphertext) {
  const dec = sodium.crypto_box_open_easy(
    ciphertext,
    nonce,
    senderEncPub,
    keypair.encryption.privateKey
  );
  return sodium.to_string(dec, "utf8");
}

function fingerprint(idPub) {
  return sodium.to_hex(idPub);
}

// ---------------------------------------------------------------------------
// WebSocket relay
// ---------------------------------------------------------------------------
function sendRaw(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function connect() {
  if (connecting) return;
  if (!crypto) return; // libsodium not ready yet
  if (!RELAY_URL || RELAY_URL.includes("PLACEHOLDER")) {
    setStatus("disconnected");
    return;
  }
  connecting = true;
  setStatus("connecting");
  try {
    ws = new WebSocket(RELAY_URL);
  } catch (e) {
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    connecting = false;
    reconnecting = false;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    setStatus("connected");
    sendRaw({
      type: "hello",
      username,
      idPub: sodium.to_hex(keypair.signing.publicKey),
      encPub: sodium.to_hex(keypair.encryption.publicKey),
    });
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleServerMessage(msg);
    } catch (e) {
      // ignore malformed frames
    }
  };

  ws.onclose = () => {
    connecting = false;
    setStatus("disconnected");
    scheduleReconnect();
  };

  ws.onerror = () => {
    // handled by onclose
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  if (!reconnecting) {
    reconnecting = true;
    setStatus("reconnecting");
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 3000);
}

function setStatus(status) {
  if (mainWindow) mainWindow.webContents.send("status", status);
}

// ---------------------------------------------------------------------------
// Server message handling
// ---------------------------------------------------------------------------
function handleServerMessage(msg) {
  switch (msg.type) {
    case "registry": {
      registry = msg.users || {};
      online = new Set((msg.online || []).map(String));
      if (mainWindow) {
        mainWindow.webContents.send("registry", { users: registry, online: Array.from(online) });
      }
      break;
    }
    case "envelope": {
      const env = msg.envelope;
      if (!env) return;
      if (env.type === "dm") handleDmEnvelope(env);
      else if (env.type === "group") handleGroupEnvelope(env);
      break;
    }
    case "error": {
      console.warn("relay error:", msg.message);
      break;
    }
  }
}

function handleDmEnvelope(env) {
  if (env.to !== username) return;
  const from = env.from;
  const rec = registry[from];
  if (!rec) return;
  const idPub = hexToBytes(rec.idPub);
  const encPub = hexToBytes(rec.encPub);
  const ciphertext = hexToBytes(env.ciphertext);
  const nonce = hexToBytes(env.nonce);
  if (!verifySig(ciphertext, nonce, env.sig, idPub)) {
    console.warn("DM signature verification failed");
    return;
  }
  let text;
  try {
    text = boxOpen(encPub, nonce, ciphertext);
  } catch (e) {
    console.warn("DM decryption failed");
    return;
  }
  addIncomingMessage(from, text, from);
}

function handleGroupEnvelope(env) {
  const from = env.from;
  const rec = registry[from];
  if (!rec) return;
  const idPub = hexToBytes(rec.idPub);
  const encPub = hexToBytes(rec.encPub);
  const slots = env.ciphertexts || [];
  const mySlot = slots.find((s) => s.to === username);
  if (!mySlot) return;
  const ciphertext = hexToBytes(mySlot.ciphertext);
  const nonce = hexToBytes(mySlot.nonce);
  if (!verifySig(ciphertext, nonce, mySlot.sig, idPub)) {
    console.warn("group signature verification failed");
    return;
  }
  let text;
  try {
    text = boxOpen(encPub, nonce, ciphertext);
  } catch (e) {
    console.warn("group decryption failed");
    return;
  }
  addIncomingMessage("all", text, from);
}

function addIncomingMessage(conversation, text, from) {
  const msg = {
    id: sodium.to_hex(sodium.randombytes_buf(8)),
    from,
    to: conversation,
    text,
    timestamp: Date.now(),
    type: conversation === "all" ? "group" : "dm",
    self: false,
  };
  store.appendMessage(conversation, msg);
  if (mainWindow) {
    mainWindow.webContents.send("message", msg);
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle("get-keystore-status", () => ({ hasKeystore: fs.existsSync(keystorePath()) }));

ipcMain.handle("set-username", async (event, desiredUsername) => {
  if (!crypto) throw new Error("crypto not ready");
  if (!desiredUsername || typeof desiredUsername !== "string") throw new Error("username required");
  const un = desiredUsername.trim();
  if (!un) throw new Error("username required");
  if (/[^\w\-]/.test(un)) throw new Error("username may only contain letters, numbers, _ and -");
  if (un.length < 2 || un.length > 32) throw new Error("username must be 2-32 characters");

  username = un;
  let kp = null;
  if (fs.existsSync(keystorePath())) {
    try {
      kp = loadKeystore();
    } catch (e) {
      kp = null;
    }
  }
  if (!kp) {
    kp = crypto.generateIdentity();
    saveKeystore(kp);
  }
  keypair = kp;

  connect();
  return {
    ok: true,
    username,
    fingerprint: fingerprint(keypair.signing.publicKey),
  };
});

ipcMain.handle("get-fingerprint", () => {
  if (!keypair) return null;
  return fingerprint(keypair.signing.publicKey);
});

ipcMain.handle("get-contacts", () => {
  const users = Object.keys(registry).sort();
  return { users, online: Array.from(online), me: username, fingerprint: fingerprint(keypair.signing.publicKey) };
});

ipcMain.handle("get-history", (event, conversation) => store.getHistory(conversation));

ipcMain.handle("send-message", async (event, conversation, text) => {
  if (!keypair) throw new Error("not initialized");
  if (!text || typeof text !== "string") throw new Error("empty message");
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty message");

  const selfMsg = {
    id: sodium.to_hex(sodium.randombytes_buf(8)),
    from: username,
    to: conversation,
    text: trimmed,
    timestamp: Date.now(),
    type: conversation === "all" ? "group" : "dm",
    self: true,
  };
  store.appendMessage(conversation, selfMsg);
  if (mainWindow) mainWindow.webContents.send("message", selfMsg);

  if (conversation === "all") {
    sendGroupMessage(trimmed);
  } else {
    sendDmMessage(conversation, trimmed);
  }
  return { ok: true };
});

function sendDmMessage(to, text) {
  const recipient = registry[to];
  if (!recipient) {
    console.warn("unknown recipient", to);
    return;
  }
  const encPub = hexToBytes(recipient.encPub);
  const { ciphertext, nonce } = boxEncrypt(encPub, text);
  const sig = signPayload(ciphertext, nonce);
  sendRaw({
    type: "dm",
    to,
    from: username,
    ciphertext: sodium.to_hex(ciphertext),
    nonce: sodium.to_hex(nonce),
    sig,
  });
}

function sendGroupMessage(text) {
  const slots = [];
  for (const [name, rec] of Object.entries(registry)) {
    if (name === username) continue;
    const encPub = hexToBytes(rec.encPub);
    const { ciphertext, nonce } = boxEncrypt(encPub, text);
    const sig = signPayload(ciphertext, nonce);
    slots.push({
      to: name,
      ciphertext: sodium.to_hex(ciphertext),
      nonce: sodium.to_hex(nonce),
      sig,
    });
  }
  sendRaw({ type: "group", from: username, ciphertexts: slots });
}
