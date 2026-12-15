/**
 * Crypto module for PostalTok.
 *
 * Runs in the Electron MAIN process only. Never exports private keys.
 * All operations use libsodium-wrappers (WASM).
 *
 * Primitives:
 *   - Identity:        Ed25519 signing pair
 *   - Encryption:      X25519 (Curve25519) via crypto_box_easy
 *   - Symmetric at-rest: XSalsa20-Poly1305 (crypto_secretbox) or Electron safeStorage
 *   - KDF (fallback):  blake2b (crypto_generichash)
 */

const sodium = require("libsodium-wrappers");

class Crypto {
  constructor() {
    this.sodium = sodium;
    this.ready = sodium.ready;
  }

  /** Generate a fresh identity: one Ed25519 signing pair + one X25519 encryption pair. */
  generateIdentity() {
    const signing = sodium.crypto_sign_keypair();
    const encryption = sodium.crypto_box_keypair();
    return {
      signing: {
        publicKey: signing.publicKey,   // Uint8Array (32)
        privateKey: signing.privateKey, // Uint8Array (64)
      },
      encryption: {
        publicKey: encryption.publicKey,  // Uint8Array (32)
        privateKey: encryption.privateKey, // Uint8Array (32)
      },
    };
  }

  /** Detached Ed25519 signature of a message. Returns Uint8Array (64). */
  sign(messageBytes, secretKey) {
    return sodium.crypto_sign_detached(messageBytes, secretKey);
  }

  /** Verify a detached Ed25519 signature. Returns boolean. */
  verify(signature, messageBytes, publicKey) {
    try {
      return sodium.crypto_sign_verify_detached(signature, messageBytes, publicKey);
    } catch (e) {
      return false;
    }
  }

  /**
   * X25519 + XSalsa20-Poly1305 sealed box.
   * encrypt(plaintext: string, theirPublicKey: Uint8Array, mySecretKey: Uint8Array)
   *   -> { ciphertext: Uint8Array, nonce: Uint8Array }
   */
  boxEncrypt(plaintext, theirPublicKey, mySecretKey) {
    const nonce = sodium.randombytes_buf(sodium.crypto_box_NONCEBYTES);
    const box = sodium.crypto_box_easy(
      sodium.from_string(plaintext),
      nonce,
      theirPublicKey,
      mySecretKey
    );
    return { ciphertext: box, nonce };
  }

  /** Open a sealed box -> string. */
  boxOpen(ciphertext, nonce, theirPublicKey, mySecretKey) {
    const dec = sodium.crypto_box_open_easy(
      ciphertext,
      nonce,
      theirPublicKey,
      mySecretKey
    );
    return sodium.to_string(dec, "utf8");
  }

  concat(a, b) {
    return Buffer.concat([a, b]);
  }

  randomBytes(n) {
    return sodium.randombytes_buf(n);
  }

  deriveKey(password, salt) {
    // Deterministic key derivation via blake2b (crypto_generichash).
    // salt is used as the key, password as the message.
    return sodium.crypto_generichash(32, sodium.from_string(salt), sodium.from_string(password));
  }

  secretboxEncrypt(plaintextBytes, nonce, key) {
    return sodium.crypto_secretbox_easy(plaintextBytes, nonce, key);
  }

  secretboxOpen(ciphertext, nonce, key) {
    try {
      return sodium.crypto_secretbox_open_easy(ciphertext, nonce, key);
    } catch (e) {
      return null;
    }
  }

  toHex(bytes) {
    return sodium.to_hex(bytes);
  }

  fromHex(hex) {
    return sodium.from_hex(hex);
  }

  toString(bytes, encoding = "utf8") {
    return sodium.to_string(bytes, encoding);
  }
}

module.exports = { Crypto };
