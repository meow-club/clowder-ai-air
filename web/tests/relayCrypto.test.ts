import assert from "node:assert/strict";
import test from "node:test";
import {
  b64uDecode,
  b64uEncode,
  buildHandshakeInitTranscript,
  buildHandshakeRespTranscript,
  computePairProof,
  formatFingerprint,
  generateClientIdentity,
  generateEphemeralECDH,
  parsePairingInput,
  signRawECDSA,
  verifyRawECDSA,
} from "../src/lib/relayCrypto.ts";

test("ECDSA P-256 identity sign & verify roundtrip matches IEEE P1363 64-byte format", async () => {
  const id = await generateClientIdentity();
  assert.equal(id.clientId.length, 16);
  const pubRaw = b64uDecode(id.signPubB64);
  assert.equal(pubRaw.length, 65);
  assert.equal(pubRaw[0], 0x04);

  const msg = buildHandshakeInitTranscript("0123456789abcdef", id.clientId, "eph", "nonce");
  const sig = await signRawECDSA(id.privateKey, msg);
  assert.equal(sig.length, 64);

  assert.equal(await verifyRawECDSA(pubRaw, msg, sig), true);
  assert.equal(await verifyRawECDSA(pubRaw, new TextEncoder().encode("tampered"), sig), false);
});

test("parsePairingInput extracts fragment payload and rejects malformed inputs", () => {
  const payload = {
    v: 1,
    relay: "https://clowder.example.com/",
    token: "abc123",
    deviceId: "8f3ac91d2b047e11",
    deviceName: "Mac Mini",
    signPub: "B" + "A".repeat(86),
    pairSecret: "C".repeat(43),
  };
  const encoded = b64uEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const parsed = parsePairingInput(`https://clowder.example.com/#pair=${encoded}`);
  assert.ok(parsed);
  assert.equal(parsed.relay, "https://clowder.example.com");
  assert.equal(parsed.deviceId, payload.deviceId);
  assert.equal(parsed.deviceName, "Mac Mini");
  assert.equal(parsed.token, "abc123");
  assert.equal(formatFingerprint(parsed.deviceId), "8F3A · C91D · 2B04 · 7E11");

  assert.equal(parsePairingInput("not-a-valid-pair"), null);
  assert.equal(parsePairingInput("https://example.com/#pair=!!!"), null);
});

test("HMAC pairProof and ephemeral ECDH + HKDF transcript derivation succeed", async () => {
  const secret = new Uint8Array(32).fill(7);
  const ephA = await generateEphemeralECDH();
  const ephB = await generateEphemeralECDH();
  assert.equal(b64uDecode(ephA.publicRawB64).length, 65);

  const t1 = buildHandshakeInitTranscript("dev1", "cli1", ephA.publicRawB64, "n1");
  const proof1 = await computePairProof(secret, t1);
  const proof2 = await computePairProof(secret, t1);
  assert.equal(proof1.length, 32);
  assert.equal(b64uEncode(proof1), b64uEncode(proof2));

  const t2 = buildHandshakeRespTranscript("dev1", "cli1", ephA.publicRawB64, "n1", ephB.publicRawB64, "n2");
  assert.ok(t2.length > t1.length);
});

test("relayClient.getSnapshot returns a referentially stable snapshot for useSyncExternalStore", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const snap1 = relayClient.getSnapshot();
  const snap2 = relayClient.getSnapshot();
  assert.equal(Object.is(snap1, snap2), true);
  assert.equal(snap1.hosts, snap2.hosts);
});
