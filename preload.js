/**
 * Preload script for PostalTok.
 *
 * Exposes a narrow API to the renderer via contextBridge.
 * The renderer never has direct access to Node or Electron internals.
 */

const { contextBridge, ipcRenderer } = require("electron");

const API = {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  on: (channel, listener) => {
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
};

contextBridge.exposeInMainWorld("postaltok", {
  hasKeystore: () => API.invoke("get-keystore-status"),
  setUsername: (username) => API.invoke("set-username", username),
  getFingerprint: () => API.invoke("get-fingerprint"),
  getContacts: () => API.invoke("get-contacts"),
  getHistory: (conversation) => API.invoke("get-history", conversation),
  sendMessage: (conversation, text) => API.invoke("send-message", conversation, text),
  onRegistry: (listener) => API.on("registry", listener),
  onMessage: (listener) => API.on("message", listener),
  onStatus: (listener) => API.on("status", listener),
});
