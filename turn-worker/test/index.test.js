import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const request = () => new Request("https://worker.example/turn-credentials", {
  headers: { Origin: "http://localhost:8000" }
});
const env = {
  TURN_CREDENTIALS_LIMITER: { limit: async () => ({ success: true }) },
  METERED_APP_NAME: "example",
  METERED_TURN_API_KEY: "test-key"
};
const iceServers = [{ urls: "turn:example.com", username: "test-user", credential: "test-password" }];

test("serves stored JSON and Metered JavaScript arrays without fetching the provider", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Unexpected provider request"); };
  try {
    for (const value of [
      JSON.stringify(iceServers),
      `const iceServers = [{ urls: "turn:example.com", username: "test-user", credential: "test-password", }];`
    ]) {
      const response = await worker.fetch(request(), { ...env, METERED_ICE_SERVERS: value });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).iceServers, iceServers);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects malformed or incomplete stored credentials without executing code", async () => {
  for (const value of [
    "const iceServers = [process.exit()];",
    '[{ urls: "turn:example.com" }]',
    "not an array"
  ]) {
    const response = await worker.fetch(request(), { ...env, METERED_ICE_SERVERS: value });
    assert.equal(response.status, 503);
  }
});

test("uses the existing provider path when no array is stored", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(iceServers));
  try {
    const response = await worker.fetch(request(), env);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).iceServers, iceServers);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
