/* PostalTok renderer UI logic */

(function () {
  const api = window.postaltok;
  if (!api) {
    console.error("postaltok API not exposed");
    return;
  }

  const els = {
    firstRun: document.getElementById("first-run"),
    app: document.getElementById("app"),
    usernameInput: document.getElementById("username-input"),
    usernameError: document.getElementById("username-error"),
    continueBtn: document.getElementById("continue-btn"),
    statusDot: document.querySelector("#status .dot"),
    statusText: document.getElementById("status-text"),
    contactsList: document.getElementById("contacts-list"),
    contactCount: document.getElementById("contact-count"),
    chatWith: document.getElementById("chat-with"),
    chatWithStatus: document.getElementById("chat-with-status"),
    messages: document.getElementById("messages"),
    messageInput: document.getElementById("message-input"),
    sendBtn: document.getElementById("send-btn"),
    fingerprintBtn: document.getElementById("fingerprint-btn"),
    fingerprintPanel: document.getElementById("fingerprint-panel"),
    fingerprintValue: document.getElementById("fingerprint-value"),
    closeFingerprint: document.getElementById("close-fingerprint"),
  };

  let myFingerprint = null;
  let usersRegistry = {}; // username -> { idPub, encPub, registeredAt }
  let contacts = []; // { username, online }
  let online = new Set();
  let currentConversation = null;

  // ---------- first run ----------
  els.continueBtn.addEventListener("click", async () => {
    const u = els.usernameInput.value.trim();
    els.usernameError.style.display = "none";
    try {
      const res = await api.setUsername(u);
      myFingerprint = res.fingerprint;
      enterApp();
    } catch (e) {
      els.usernameError.textContent = e.message || "Invalid username";
      els.usernameError.style.display = "block";
    }
  });
  els.usernameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") els.continueBtn.click();
  });

  function enterApp() {
    els.firstRun.classList.add("hidden");
    els.app.classList.remove("hidden");
    loadFingerprint();
    loadContacts();
    loadHistory("all");
    currentConversation = "all";
    render();
  }

  // ---------- connections / status ----------
  api.onStatus((event, status) => {
    const dot = els.statusDot;
    dot.className = "dot";
    if (status === "connected") {
      dot.classList.add("dot-connected");
      els.statusText.textContent = "connected";
    } else if (status === "reconnecting") {
      dot.classList.add("dot-reconnecting");
      els.statusText.textContent = "reconnecting…";
    } else {
      dot.classList.add("dot-disconnected");
      els.statusText.textContent = "disconnected";
    }
    if (currentConversation === "all") els.chatWithStatus.textContent = status === "connected" ? "online" : status === "reconnecting" ? "reconnecting…" : "offline";
  });

  // ---------- registry / contacts ----------
  api.onRegistry((event, payload) => {
    usersRegistry = payload.users || {};
    online = new Set((payload.online || []).map(String));
    contacts = Object.keys(usersRegistry)
      .filter((u) => u !== window.__POSTALTOK_ME__)
      .sort();
    if (els.contactCount) els.contactCount.textContent = contacts.length;
    renderContacts();
    renderChatHeader();
  });

  // store our own username globally for filtering
  Object.defineProperty(window, "__POSTALTOK_ME__", { configurable: true, writable: true });

  async function loadContacts() {
    try {
      const res = await api.getContacts();
      window.__POSTALTOK_ME__ = res.me;
      myFingerprint = res.fingerprint;
      online = new Set(res.online);
      contacts = res.users.filter((u) => u !== res.me).sort();
      if (els.contactCount) els.contactCount.textContent = contacts.length;
      renderContacts();
      renderChatHeader();
    } catch (e) {
      console.error("load contacts failed", e);
    }
  }

  function renderContacts() {
    const list = els.contactsList;
    list.innerHTML = "";

    const pinned = [
      { username: "all", label: "All", pinned: true, online: online.has("all") || true, group: true },
    ];
    const rows = contacts.map((u) => ({
      username: u,
      label: u,
      pinned: false,
      online: online.has(u),
      group: false,
    }));

    [...pinned, ...rows].forEach((c) => {
      const div = document.createElement("div");
      div.className = `contact ${c.pinned ? "pinned" : ""} ${c.online ? "online" : ""} ${currentConversation === c.username ? "selected" : ""}`;
      div.title = c.group ? "Global group chat (everyone)" : c.username;
      const dot = `<span class="dot ${c.online ? "online" : ""}"></span>`;
      const fphint = c.group
        ? ""
        : `<span class="fphint">fp: ${shortFp((usersRegistry[c.username] && usersRegistry[c.username].idPub) || "")}</span>`;
      div.innerHTML = `
        ${dot}
        <span class="name">${escapeHtml(c.label)}</span>
        ${fphint}
      `;
      div.addEventListener("click", () => {
        currentConversation = c.username;
        loadHistory(c.username);
        render();
        renderContacts();
      });
      list.appendChild(div);
    });
  }

  function shortFp(fp) {
    if (!fp) return "—";
    return fp.slice(0, 12) + "…";
  }

  // ---------- chat ----------
  async function loadHistory(conversation) {
    currentConversation = conversation;
    try {
      const history = await api.getHistory(conversation);
      renderMessages(history);
      renderChatHeader();
      renderContacts();
    } catch (e) {
      console.error("load history failed", e);
    }
  }

  api.onMessage((event, msg) => {
    // only show if it belongs to the currently open conversation, or append to inbox anyway
    const bubble = renderMessage(msg);
    if (msg.to === currentConversation) {
      els.messages.appendChild(bubble);
      scrollBottom();
    }
    // If it's a new conversation not yet in contacts, nothing to do (registry will add them)
  });

  function renderMessages(history) {
    els.messages.innerHTML = "";
    history.forEach((msg) => {
      els.messages.appendChild(renderMessage(msg));
    });
    scrollBottom();
  }

  function renderMessage(msg) {
    const div = document.createElement("div");
    div.className = `message ${msg.self ? "self" : "their"} ${msg.type === "group" ? "group" : ""}`;
    const sender = msg.self ? "You" : msg.from;
    const time = new Date(msg.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    div.innerHTML = `
      <span class="sender">${escapeHtml(sender)}</span>
      <span class="text">${escapeHtml(msg.text)}</span>
      <span class="meta">${escapeHtml(time)}</span>
    `;
    return div;
  }

  function scrollBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function renderChatHeader() {
    if (currentConversation === "all") {
      els.chatWith.textContent = "All";
      els.chatWithStatus.textContent = "global group • everyone";
    } else {
      els.chatWith.textContent = currentConversation;
      els.chatWithStatus.textContent = online.has(currentConversation) ? "online" : "offline";
    }
  }

  function render() {
    renderContacts();
    renderChatHeader();
  }

  // ---------- sending ----------
  async function send() {
    const text = els.messageInput.value.trim();
    if (!text) return;
    if (!currentConversation) return;
    els.messageInput.value = "";
    try {
      await api.sendMessage(currentConversation, text);
      // self message is echoed back via IPC 'message' event from main; clear input already
    } catch (e) {
      console.error("send failed", e);
      els.messageInput.value = text; // put back
    }
  }

  els.sendBtn.addEventListener("click", send);
  els.messageInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  // ---------- fingerprint ----------
  async function loadFingerprint() {
    try {
      myFingerprint = await api.getFingerprint();
      els.fingerprintValue.textContent = myFingerprint || "—";
    } catch (e) {
      console.error(e);
    }
  }
  els.fingerprintBtn.addEventListener("click", () => {
    els.fingerprintPanel.classList.remove("hidden");
  });
  els.closeFingerprint.addEventListener("click", () => {
    els.fingerprintPanel.classList.add("hidden");
  });

  // ---------- helpers ----------
  function escapeHtml(s) {
    if (s == null) return "";
    const div = document.createElement("div");
    div.textContent = String(s);
    return div.innerHTML;
  }
})();
