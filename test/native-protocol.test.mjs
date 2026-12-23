import assert from "node:assert/strict";
import test from "node:test";
import { enrichModel, agentRouterProtocol, PRICING_FALLBACK } from "../src/models.mjs";
import plugin from "../src/index.mjs";
import { modelsDevResponse } from "./fixtures/models-dev.mjs";

test("agentRouterProtocol recognizes Claude, Gemini (incl. models/), GPT/Codex/o-series by family", () => {
  assert.equal(agentRouterProtocol("claude-opus-4-6"), "@ai-sdk/anthropic");
  assert.equal(agentRouterProtocol("anthropic/claude-sonnet-4-6"), "@ai-sdk/anthropic");
  assert.equal(agentRouterProtocol("gemini-4-carbon"), "@ai-sdk/google");
  assert.equal(agentRouterProtocol("models/gemini-3-flash"), "@ai-sdk/google");
  assert.equal(agentRouterProtocol("gpt-6.2-sol"), "@ai-sdk/openai");
  assert.equal(agentRouterProtocol("codex-mini-latest"), "@ai-sdk/openai");
  assert.equal(agentRouterProtocol("o3-pro"), "@ai-sdk/openai");
  assert.equal(agentRouterProtocol("deepseek-v4.1-flash"), undefined);
});

test("enrichModel and modelsFrom keep provider.npm/api and api.npm/url consistent for every family", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "claude-sonnet-4-6" }, { model_name: "gemini-4-carbon" }, { model_name: "gpt-6.2-sol" },
      { model_name: "codex-mini-latest" }, { model_name: "deepseek-v4.1-flash" },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [
      { id: "claude-sonnet-4-6" }, { id: "models/gemini-4-carbon" }, { id: "gemini-4-carbon" },
      { id: "gpt-6.2-sol" }, { id: "codex-mini-latest" }, { id: "deepseek-v4.1-flash" },
    ] });
    return new Response("not found", { status: 404 });
  };
  const p = await plugin();
  const live = await p.provider.models({}, { auth: { key: "{{API_KEY_t2evgmrj}}" } });
  assert.equal(live["claude-sonnet-4-6"].api.npm, "@ai-sdk/anthropic");
  assert.equal(live["claude-sonnet-4-6"].api.url, "https://agentrouter.org/v1");
  assert.equal(live["claude-sonnet-4-6"].provider.npm, "@ai-sdk/anthropic");
  assert.equal(live["claude-sonnet-4-6"].provider.api, "https://agentrouter.org/v1");
  assert.equal(live["gemini-4-carbon"].api.npm, "@ai-sdk/google");
  assert.equal(live["gemini-4-carbon"].api.url, "https://agentrouter.org/v1beta");
  assert.equal(live["gemini-4-carbon"].api.id, "gemini-4-carbon");
  assert.equal(live["gpt-6.2-sol"].api.npm, "@ai-sdk/openai");
  assert.equal(live["codex-mini-latest"].api.npm, "@ai-sdk/openai");
  assert.equal(live["deepseek-v4.1-flash"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(live["deepseek-v4.1-flash"].api.url, "https://agentrouter.org/v1");

  // Simulate Magpie's pluginFetch URL composition with no loader baseURL.
  const baseOf = m => m.api.url;
  assert.equal(baseOf(live["claude-sonnet-4-6"]) + "/messages", "https://agentrouter.org/v1/messages");
  assert.equal(baseOf(live["gpt-6.2-sol"]) + "/responses", "https://agentrouter.org/v1/responses");
  assert.equal(`${baseOf(live["gemini-4-carbon"])}/models/${live["gemini-4-carbon"].api.id}:streamGenerateContent?alt=sse`,
    "https://agentrouter.org/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse");

  const claudeEnriched = enrichModel({ id: "claude-sonnet-4-6" });
  assert.equal(claudeEnriched.provider.npm, "@ai-sdk/anthropic");
  assert.equal(claudeEnriched.provider.api, "https://agentrouter.org/v1");
  void PRICING_FALLBACK;
});

test("loader sends native auth headers and routes /messages and /v1/models to /v1/messages and /v1beta/models", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init.method, headers: new Headers(init.headers), body: init.body });
    return Response.json({ ok: true });
  };
  const key = "{{API_KEY_t2evgmrj}}";
  const loader = await (await plugin()).auth.loader(async () => ({ key }), {});
  assert.equal(loader.baseURL, undefined);

  // Claude via plain URL and via Request instance
  await loader.fetch(new Request("https://agentrouter.org/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  }));
  assert.equal(calls[0].url, "https://agentrouter.org/v1/messages");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.get("x-api-key"), key);
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${key}`);
  assert.equal(calls[0].headers.get("anthropic-version"), "2023-06-01");
  assert.ok(calls[0].headers.get("user-agent").startsWith("claude-cli/"));
  assert.equal(calls[0].headers.has("originator"), false);
  assert.equal(JSON.parse(calls[0].body).model, "claude-sonnet-4-6");

  await loader.fetch("https://agentrouter.org/messages", {
    method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
  });
  assert.equal(calls[1].url, "https://agentrouter.org/v1/messages");

  // Gemini /v1/models fallback to /v1beta/models
  await loader.fetch("https://agentrouter.org/v1/models/gemini-4-carbon:streamGenerateContent?alt=sse", {
    method: "POST", body: JSON.stringify({ contents: [] }),
  });
  assert.equal(calls[2].url, "https://agentrouter.org/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse");
  assert.equal(calls[2].headers.get("x-goog-api-key"), key);
  assert.equal(calls[2].headers.has("authorization"), false);
  assert.equal(calls[2].headers.has("x-api-key"), false);

  // Chat Completions
  await loader.fetch("https://ps.air-outer.com/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [] }),
  });
  assert.equal(calls[3].url, "https://ps.air-outer.com/v1/chat/completions");
  assert.equal(calls[3].headers.get("authorization"), `Bearer ${key}`);
});
