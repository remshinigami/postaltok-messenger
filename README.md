# PostalTok

Cross-platform desktop messenger (Windows `.exe`, Linux `.AppImage`) with:

- **Strong end-to-end encryption** — Ed25519 identity signatures + X25519 (`crypto_box_easy`) message encryption via libsodium-wrappers. Private keys never leave your device.
- **Automatic global contact discovery** — every registered user appears in your contacts list automatically; no friend requests.
- **Single global group chat ("All")** — fanout-encrypted per recipient, no shared group key.
- **Username-only onboarding** — no password, no email.
- **Local message history** — stored on your device only.
- **Cloudflare Worker + Durable Object relay** — WSS only, routes encrypted envelopes, never decrypts.

## First run

1. Launch the app.
2. Enter a username and click Continue.
3. Your identity & encryption keys are generated automatically and stored locally (encrypted at rest).
4. You connect to the relay, receive the global registry, and land in the "All" group chat.

## Project layout

- `main.js` — Electron main process: crypto, keystore, WebSocket relay client, local history, IPC.
- `crypto.js` — libsodium-wrappers wrapper (signing, box, secretbox, key derivation).
- `store.js` — per-conversation JSON history in the app userData dir.
- `preload.js` — contextBridge API exposed to the renderer.
- `renderer/` — vanilla HTML/CSS/JS UI.
- `worker/` — Cloudflare Worker + Durable Object relay (`Lobby`).
- `wrangler.toml` — Cloudflare deploy config.
- `.github/workflows/release.yml` — builds & publishes `.exe` and `.AppImage` to GitHub Releases.

## Relay

The relay WebSocket URL is hardcoded in `main.js` (`RELAY_URL`). It must be a `wss://` endpoint; non-WSS is rejected.

## Packaging

```
npm run dist:win   # Windows NSIS .exe
npm run dist:linux # Linux .AppImage
```

Artifacts are published to GitHub Releases via the release workflow on tag pushes (`v*`) and manual dispatch.
