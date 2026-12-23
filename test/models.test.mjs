import assert from "node:assert/strict";
import test from "node:test";
import { buildModelCatalog, enrichModel, MODELS_DEV_BASE_URL, PRICING_FALLBACK } from "../src/models.mjs";
import {
  MODELS_DEV_MODELS,
  MODELS_DEV_PROVIDERS,
  modelsDevResponse,
} from "./fixtures/models-dev.mjs";
import plugin from "../src/index.mjs";

const CATALOG = buildModelCatalog(MODELS_DEV_MODELS, MODELS_DEV_PROVIDERS);
const CATALOG_URL = `${MODELS_DEV_BASE_URL}/catalog.json`;

test("opencode catalog exposes context, modalities, tools and thinking tiers", () => {
  const gpt = enrichModel({ id: "gpt-5.6-sol" }, {}, CATALOG);
  assert.equal(gpt.limit.context, 1_050_000);
  assert.equal(gpt.limit.input, 922_000);
  assert.equal(gpt.limit.output, 128_000);
  assert.deepEqual(Object.keys(gpt.variants), ["none", "low", "medium", "high", "xhigh", "max"]);
  assert.equal(gpt.tool_call, true);
  assert.deepEqual(gpt.modalities.input, ["text", "image"]);

  const deepseek = enrichModel({ id: "deepseek-v4-flash" }, {}, CATALOG);
  assert.equal(deepseek.limit.context, 1_000_000);
  assert.equal(deepseek.limit.output, 384_000);
  assert.deepEqual(Object.keys(deepseek.variants), ["low", "high", "max"]);
  assert.equal(deepseek.reasoning, true);
});

test("opencode catalog covers every GPT-6 family model", () => {
  for (const id of ["gpt-6.1-sol", "gpt-6-astra"]) {
    const model = enrichModel({ id }, {}, CATALOG);
    assert.equal(model.limit.context, 1_050_000);
    assert.equal(model.limit.input, 922_000);
    assert.equal(model.limit.output, 128_000);
    assert.deepEqual(Object.keys(model.variants), ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(model.tool_call, true);
  }
});

test("currently served GPT-6.2 models expose their thinking tiers", () => {
  for (const id of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    const model = enrichModel({ id }, {}, CATALOG);
    assert.equal(model.limit.context, 1_050_000);
    assert.equal(model.limit.input, 922_000);
    assert.equal(model.limit.output, 128_000);
    assert.equal(model.reasoning, true);
    assert.deepEqual(Object.keys(model.variants), ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(model.temperature, false);
    assert.equal(model.tool_call, true);
  }
});

test("unknown model metadata is left unknown rather than filled with generic guesses", () => {
  const model = enrichModel({ id: "unlisted-model-x" }, {}, CATALOG);
  assert.equal(model.name, "unlisted-model-x");
  assert.equal(model.limit, undefined);
  assert.equal(model.reasoning, undefined);
  assert.equal(model.variants, undefined);
});

test("provider priority selects the publishing provider for duplicate model IDs", () => {
  const model = enrichModel({ id: "gpt-6.2-sol" }, {}, CATALOG);
  assert.equal(model.name, "GPT-6.2 Sol");
  assert.equal(model.limit.context, 1_050_000);
  assert.deepEqual(Object.keys(model.variants), ["low", "medium", "high", "xhigh", "max"]);
});

test("live API metadata overrides catalog limits while catalog capabilities fill missing fields", () => {
  const model = enrichModel(
    { id: "gpt-5.6-sol", context_length: 2_000_000, max_output_tokens: 64_000, supported_endpoint_types: ["openai"] },
    {},
    CATALOG,
  );
  assert.equal(model.limit.context, 2_000_000);
  assert.equal(model.limit.output, 64_000);
  assert.equal(model.limit.input, 922_000);
  assert.deepEqual(model.endpoints, ["openai"]);
  assert.equal(model.tool_call, true);
  assert.equal(model.provider.npm, "@ai-sdk/openai");
});

test("live models use per-model SDK protocols and the selected site's API roots", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const requested = [];
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    requested.push({ url: target.href, headers: new Headers(init.headers) });
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "gpt-5.6-sol", supported_endpoint_types: ["openai"] },
      { model_name: "claude-opus-5", supported_endpoint_types: ["anthropic"] },
      { model_name: "deepseek-v4-flash", supported_endpoint_types: ["openai"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [
      { id: "gpt-5.6-sol", provider: { npm: "@ai-sdk/openai-compatible" } },
      { id: "gemini-4-carbon", provider: { npm: "@ai-sdk/openai-compatible" }, supported_endpoint_types: ["openai"] },
      { id: "claude-opus-5" }, { id: "deepseek-v4-flash" },
    ] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: {
    key: "sk-fixture", metadata: { site: "air" },
  } });
  assert.equal(models["gpt-5.6-sol"].api.npm, "@ai-sdk/openai");
  assert.equal(models["gpt-5.6-sol"].api.url, "https://ps.air-outer.com/v1");
  assert.equal(models["gpt-5.6-sol"].limit.context, 1_050_000);
  assert.equal(models["gpt-5.6-sol"].capabilities.reasoning, true);
  assert.deepEqual(models["gemini-4-carbon"].api, {
    id: "gemini-4-carbon", url: "https://ps.air-outer.com/v1beta", npm: "@ai-sdk/google",
  });
  assert.equal(models["claude-opus-5"].api.npm, "@ai-sdk/anthropic");
  assert.equal(models["claude-opus-5"].api.url, "https://ps.air-outer.com/v1");
  assert.deepEqual(Object.keys(models["claude-opus-5"].variants), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(models["deepseek-v4-flash"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(models["deepseek-v4-flash"].api.url, "https://ps.air-outer.com/v1");
  assert.ok(requested.some(r => r.url === "https://ps.air-outer.com/api/pricing"));
  assert.ok(requested.some(r => r.url === "https://ps.air-outer.com/v1/models"));
});

test("live GPT-6.2 models report thinking tiers to Magpie", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const items = [
    { model_name: "gpt-6.2-astra", supported_endpoint_types: ["openai"] },
    { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
  ];
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: items });
    if (target.pathname === "/v1/models") return Response.json({ data: items.map(({ model_name }) => ({ id: model_name })) });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  for (const id of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    assert.equal(models[id].capabilities.reasoning, true);
    assert.deepEqual(Object.keys(models[id].variants), ["low", "medium", "high", "xhigh", "max"]);
  }
});

test("models missing from the plugin's old hand-written catalog get opencode metadata", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "gemini-4-carbon", supported_endpoint_types: ["gemini", "openai"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "gemini-4-carbon" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  const model = models["gemini-4-carbon"];
  assert.equal(model.name, "Gemini 4 Carbon");
  assert.equal(model.limit.context, 1_048_576);
  assert.equal(model.limit.output, 65_536);
  assert.deepEqual(Object.keys(model.variants), ["low", "medium", "high"]);
  assert.equal(model.capabilities.reasoning, true);
  assert.equal(model.capabilities.input.image, true);
  assert.deepEqual(model.api, { id: "gemini-4-carbon", url: "https://agentrouter.org/v1beta", npm: "@ai-sdk/google" });
});

test("Gemini uses its native body and only the saved model key in the Google header", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const calls = [];
  const key = "sk-native-model-fixture";
  const loader = await (await plugin()).auth.loader(async () => ({ key }), {
    headers: "X-Goog-Api-Key: ignored\nAuthorization: ignored",
  });
  globalThis.fetch = async (input, init) => {
    calls.push({ input: String(input), headers: new Headers(init.headers), body: init.body, redirect: init.redirect });
    return Response.json({ candidates: [{ content: { parts: [{ text: "fixture" }] } }] });
  };
  const gemini = "https://ps.air-outer.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse";
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "fixture" }] }] });
  await loader.fetch(gemini, {
    method: "POST", body, headers: { "x-goog-api-key": "client", "x-api-key": "client", authorization: "Bearer client", cookie: "client" },
  });
  assert.equal(calls[0].input, gemini);
  assert.equal(calls[0].headers.get("x-goog-api-key"), key);
  for (const ignored of ["authorization", "x-api-key", "cookie"]) assert.equal(calls[0].headers.has(ignored), false);
  assert.equal(calls[0].headers.get("accept"), "text/event-stream");
  assert.equal(calls[0].redirect, "manual");
  assert.equal(calls[0].body, body);

  const responses = "https://ps.air-outer.com/v1/responses";
  const responsesBody = JSON.stringify({ model: "gpt-6.2-sol", input: "fixture", stream: true });
  await loader.fetch(responses, { method: "POST", body: responsesBody, headers: { "x-goog-api-key": "client" } });
  assert.equal(calls[1].input, responses);
  assert.equal(calls[1].headers.get("authorization"), `Bearer ${key}`);
  assert.equal(calls[1].headers.has("x-goog-api-key"), false);
  assert.equal(calls[1].body, responsesBody);
});

test("a catalog failure leaves capabilities unset but keeps the live model list", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    if (target.origin === "https://models.opencode.ai") return new Response("unavailable", { status: 500 });
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  assert.equal(models["gpt-6.2-sol"].name, "gpt-6.2-sol");
  assert.equal(models["gpt-6.2-sol"].limit, undefined);
  assert.equal(models["gpt-6.2-sol"].capabilities.reasoning, undefined);
  assert.equal(models["gpt-6.2-sol"].variants, undefined);
});

test("a catalog without provider reasoning metadata keeps model capabilities", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    if (target.href === CATALOG_URL) return Response.json({
      models: MODELS_DEV_MODELS,
      providers: {},
    });
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  assert.equal(models["gpt-6.2-sol"].limit.context, 1_050_000);
  assert.deepEqual(models["gpt-6.2-sol"].capabilities.input, {
    text: true, image: true, audio: false, video: false, pdf: true,
  });
  assert.equal(models["gpt-6.2-sol"].variants, undefined);
});

test("each model refresh reads the catalog again", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let catalogRequests = 0;
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) {
      catalogRequests++;
      return catalog;
    }
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "gpt-6.2-sol", supported_endpoint_types: ["openai"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const first = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  const second = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  assert.equal(catalogRequests, 2);
  assert.equal(first["gpt-6.2-sol"].limit.context, 1_050_000);
  assert.equal(second["gpt-6.2-sol"].limit.context, 1_050_000);
  assert.deepEqual(Object.keys(second["gpt-6.2-sol"].variants), ["low", "medium", "high", "xhigh", "max"]);
});

test("an uncatalogued Anthropic-only model is routed through Anthropic, not the OpenAI-compatible default", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    if (target.pathname === "/api/pricing") return Response.json({ success: true, data: [
      { model_name: "future-model", supported_endpoint_types: ["anthropic"] },
    ] });
    if (target.pathname === "/v1/models") return Response.json({ data: [{ id: "future-model" }] });
    assert.fail("unexpected URL " + target.href);
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
  assert.equal(models["future-model"].api.npm, "@ai-sdk/anthropic");
  assert.equal(models["future-model"].api.url, "https://agentrouter.org/v1");
  assert.equal(models["future-model"].limit, undefined);
});

test("fallback is restricted to the current public pricing snapshot", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    assert.equal(target.pathname, "/api/pricing");
    return Response.json({ success: true, data: PRICING_FALLBACK });
  };
  const p = await plugin();
  const models = await p.provider.models({}, { auth: null });
  assert.deepEqual(Object.keys(models), PRICING_FALLBACK.map(m => m.model_name));
  assert.equal(models["gpt-6.2-sol"].name, "GPT-6.2 Sol");
  assert.equal(models["gpt-6.2-sol"].limit.context, 1_050_000);
  assert.deepEqual(Object.keys(models["gpt-6.2-sol"].variants), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(Object.hasOwn(models, "gpt-6-astra"), false);
});

test("empty or failed account model lists never fall back to declared model IDs", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const answer of [
    () => Response.json({ data: [] }),
    () => Response.json({ data: null }),
    () => new Response("unavailable", { status: 500 }),
  ]) {
    globalThis.fetch = async input => {
      const target = new URL(input);
      const catalog = modelsDevResponse(target);
      if (catalog) return catalog;
      if (target.pathname === "/api/pricing") return Response.json({ success: true, data: PRICING_FALLBACK });
      if (target.pathname === "/v1/models") return answer();
      assert.fail("unexpected URL " + target.href);
    };
    const p = await plugin();
    const models = await p.provider.models({}, { auth: { key: "sk-fixture" } });
    assert.deepEqual(models, {});
  }
});

test("declared fallback models keep the protocol used by the unauthenticated snapshot path", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async input => {
    const target = new URL(input);
    const catalog = modelsDevResponse(target);
    if (catalog) return catalog;
    assert.equal(target.pathname, "/api/pricing");
    return Response.json({ success: true, data: PRICING_FALLBACK });
  };
  const p = await plugin();
  const cfg = {};
  await p.config(cfg);
  const declared = cfg.provider.agentrouter.models;
  const served = await p.provider.models({}, { auth: null });
  assert.deepEqual(Object.keys(declared), PRICING_FALLBACK.map(m => m.model_name));
  for (const { model_name } of PRICING_FALLBACK) {
    assert.equal(declared[model_name].provider.npm, "@ai-sdk/openai");
    assert.equal(served[model_name].api.npm, "@ai-sdk/openai");
    assert.equal(declared[model_name].provider.npm, served[model_name].api.npm);
    assert.equal(served[model_name].api.url, "https://agentrouter.org/v1");
  }
});

test("models.dev catalog stays on the documented opencode mirror", () => {
  assert.equal(MODELS_DEV_BASE_URL, "https://models.opencode.ai");
});
