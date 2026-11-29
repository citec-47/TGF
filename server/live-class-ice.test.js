import assert from "node:assert/strict";
import test from "node:test";
import { buildLiveClassIceConfiguration } from "./live-class-ice.js";

test("uses STUN only and warns when TURN is not configured", () => {
  const result = buildLiveClassIceConfiguration({});
  assert.deepEqual(result.iceServers, [{ urls: "stun:stun.l.google.com:19302" }]);
  assert.equal(result.hasTurnRelay, false);
  assert.match(result.warnings[0], /TURN is not configured/);
});

test("builds TURN server entries from environment variables without logging credentials", () => {
  const result = buildLiveClassIceConfiguration({
    STUN_URL: "stun:stun.example.test:3478",
    TURN_URLS: [
      "turn:relay.example.test:3478?transport=udp",
      "turn:relay.example.test:3478?transport=tcp",
      "turns:relay.example.test:443?transport=tcp",
    ].join(","),
    TURN_USERNAME: "temporary-user",
    TURN_CREDENTIAL: "temporary-secret",
  });
  assert.equal(result.hasTurnRelay, true);
  assert.deepEqual(result.iceServers, [
    { urls: "stun:stun.example.test:3478" },
    {
      urls: [
        "turn:relay.example.test:3478?transport=udp",
        "turn:relay.example.test:3478?transport=tcp",
        "turns:relay.example.test:443?transport=tcp",
      ],
      username: "temporary-user",
      credential: "temporary-secret",
    },
  ]);
  assert.deepEqual(result.warnings, []);
});

test("warns when TURN credentials are incomplete or transport fallbacks are missing", () => {
  const incomplete = buildLiveClassIceConfiguration({
    TURN_URLS: "turn:relay.example.test:3478?transport=udp",
  });
  assert.equal(incomplete.hasTurnRelay, false);
  assert.match(incomplete.warnings[0], /incomplete or invalid/);

  const limited = buildLiveClassIceConfiguration({
    TURN_URLS: "turn:relay.example.test:3478?transport=udp",
    TURN_USERNAME: "user",
    TURN_CREDENTIAL: "secret",
  });
  assert.equal(limited.hasTurnRelay, true);
  assert.match(limited.warnings[0], /TURN\/TCP/);
  assert.match(limited.warnings[0], /TURNS\/TLS on port 443/);
});
