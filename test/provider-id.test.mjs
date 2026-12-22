import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import plugin from "../src/index.mjs";

test("the provider and plugin cards use the same bundled Magpie NewAPI icon", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const logo = "assets/newapi-color.svg";
  assert.ok(manifest.files.includes(logo));
  const svg = readFileSync(new URL(`../${logo}`, import.meta.url));
  const expected = `data:image/svg+xml;base64,${svg.toString("base64")}`;
  assert.equal(manifest.magpie.icon, expected);
  assert.equal((await plugin()).auth.icon, expected);
});

test("session header injection accepts the documented provider ID suffix", async () => {
  const p = await plugin();
  for (const input of [
    { model: { providerID: "agentrouter" }, sessionID: "fixture-session" },
    { model: { providerID: "agentrouter-plugin" }, sessionID: "fixture-session" },
    { provider: { info: { id: "agentrouter-plugin" } }, sessionID: "fixture-session" },
  ]) {
    const output = { headers: {} };
    await p["chat.headers"](input, output);
    assert.equal(output.headers["x-session-id"], "fixture-session");
  }
  for (const providerID of ["agentrouterx", "other"]) {
    const output = { headers: {} };
    await p["chat.headers"]({ model: { providerID }, sessionID: "fixture-session" }, output);
    assert.deepEqual(output.headers, {});
  }
});
