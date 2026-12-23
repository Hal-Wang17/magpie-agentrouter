import { explainResponse } from "./response.mjs";
import { readFileSync } from "node:fs";
import { SITES, DEFAULT_HEADERS, meta, ACCOUNT_PROMPTS, authorizeAccount, usableModelKey,
  tokenBalanceWithFallback, tokenDailyReadings, passwordCheckin, accountError } from "./account.mjs";
import { Models } from "@opencode-ai/models";
import { buildModelCatalog, MODELS_DEV_BASE_URL, PRICING_FALLBACK, enrichModel, modelApiBase } from "./models.mjs";

const PROVIDER = "agentrouter";
const DISPLAY_NAME = "Agent Router";
const ICON = "data:image/svg+xml;base64," + readFileSync(new URL("../assets/newapi-color.svg", import.meta.url)).toString("base64");
const ENDPOINT = SITES.org.api;
function isAgentRouterProvider(id) {
  return id === PROVIDER || (typeof id === "string" && id.startsWith(`${PROVIDER}-`));
}
const catalogClient = Models.make({ baseUrl: MODELS_DEV_BASE_URL });

// Compatibility helpers for existing endpoint/header metadata. Authentication
// headers are assigned by their own operation, never copied across purposes.
function parseHeaders(text) {
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim(), at = s.indexOf(":");
    if (!s || s.startsWith("#") || at < 1) continue;
    const name = s.slice(0, at).trim(), value = s.slice(at + 1).trim();
    if (name && value) out[name] = value;
  }
  return out;
}

function applyHeaders(h, extra) {
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null || v === "") h.delete(k);
    else h.set(k, String(v));
  }
  return h;
}

function modelHeaders(provider) {
  const out = {};
  for (const m of Object.values(provider?.models ?? {})) {
    if (m && typeof m.headers === "object" && m.headers) Object.assign(out, m.headers);
  }
  return out;
}

function headersOf(provider, auth) {
  const out = {
    ...modelHeaders(provider),
    ...parseHeaders(provider?.headers), ...parseHeaders(meta(auth, "headers")),
  };
  // The Codex preset is authoritative: custom metadata may add other
  // headers, but cannot replace or omit these four.
  for (const name of Object.keys(out)) {
    if (/^(authorization|proxy-authorization|cookie|new-api-user|x-api-key|x-goog-api-key|user-agent|originator|version|accept)$/i.test(name)) {
      delete out[name];
    }
  }
  return Object.assign(out, DEFAULT_HEADERS);
}

function isURLish(v) { return /^https?:\/\/\S+$/i.test(String(v ?? "").trim()); }

function versionedBase(base, version) {
  return base.replace(/\/+$/, "").replace(/\/v1(?:beta)?$/i, "") + `/${version}`;
}

function apiBase(provider, auth) {
  const said = String(meta(auth, "endpoint") ?? provider?.endpoint ?? "").trim();
  if (isURLish(said)) return versionedBase(said, "v1");
  const base = String(meta(auth, "apiBase") ?? "").trim();
  const site = SITES[meta(auth, "site") ?? provider?.site];
  return base ? base.replace(/\/+$/, "").replace(/\/v1beta$/i, "/v1") : `${site?.api ?? ENDPOINT}/v1`;
}

function siteBase(provider, auth) {
  // Existing metadata remains usable; new accounts keep an explicit trusted
  // site, with no fifth sign-in question. The plugin option site can be air.
  const said = String(meta(auth, "siteURL") ?? provider?.siteURL ?? "").trim();
  if (said) return said.replace(/\/+$/, "");
  return (SITES[meta(auth, "site") ?? provider?.site] ?? SITES.org).site;
}

function apiKey(auth) { return typeof auth?.key === "string" ? auth.key.trim() : ""; }

const MODALITY_NAMES = ["text", "image", "audio", "video", "pdf"];

function modalityFlags(values) {
  if (!Array.isArray(values)) return undefined;
  return Object.fromEntries(MODALITY_NAMES.map(name => [name,
    values.some(value => typeof value === "string" && (value === name || value.startsWith(`${name}/`)))]));
}

function capabilityFlags(entry) {
  const modalities = entry?.modalities && typeof entry.modalities === "object" ? entry.modalities : {};
  const input = modalityFlags(modalities.input);
  const output = modalityFlags(modalities.output);
  const reasoning = typeof entry?.reasoning === "boolean" ? entry.reasoning : undefined;
  const toolcall = typeof entry?.tool_call === "boolean" ? entry.tool_call : undefined;
  const temperature = typeof entry?.temperature === "boolean" ? entry.temperature : undefined;
  const attachment = typeof entry?.attachment === "boolean" ? entry.attachment
    : input ? Object.entries(input).some(([kind, enabled]) => kind !== "text" && enabled) : undefined;
  return {
    ...(input ? { input } : {}),
    ...(output ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(toolcall !== undefined ? { toolcall } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
  };
}

function modelsFrom(items, prices = new Map(),
  { openAIAPI = `${SITES.org.api}/v1`, anthropicAPI = versionedBase(`${SITES.org.api}/v1`, "v1"), catalog } = {}) {
  const out = {};
  for (const item of items ?? []) {
    const id = String(item?.id ?? item?.model_name ?? "");
    if (!id) continue;
    const source = enrichModel({ ...item, id }, prices.get(id), catalog, openAIAPI);
    if (!source) continue;
    const npm = source.provider?.npm ?? "@ai-sdk/openai-compatible";
    const gemini = ["@ai-sdk/google", "@ai-sdk/google-vertex"].includes(npm);
    const url = npm === "@ai-sdk/anthropic" ? versionedBase(anthropicAPI, "v1") : modelApiBase(npm, openAIAPI);
    const wireId = typeof item?.api_id === "string" && item.api_id.trim() ? item.api_id.trim() : id;
    out[id] = {
      id,
      name: source.name ?? id,
      api: { id: gemini ? wireId.replace(/^models\//, "") : wireId, url, npm },
      provider: { npm, api: url },
      ...(source.description ? { description: source.description } : {}),
      ...(source.limit ? { limit: source.limit } : {}),
      capabilities: capabilityFlags(source),
      ...(source.variants ? { variants: source.variants } : {}),
      ...(typeof source.temperature === "boolean" ? { temperature: source.temperature } : {}),
      ...(source.release_date ? { release_date: source.release_date } : {}),
      ...(source.status ? { status: source.status } : {}),
    };
  }
  return out;
}

function declaredModels() {
  return Object.fromEntries(PRICING_FALLBACK.map(m => [m.model_name, {
    ...enrichModel(m, {}, new Map(), `${ENDPOINT}/v1`),
    api: { id: m.model_name, url: `${ENDPOINT}/v1`, npm: "@ai-sdk/openai" },
    provider: { npm: "@ai-sdk/openai", api: `${ENDPOINT}/v1` },
  }]));
}

async function pricingOf(site, signal) {
  try {
    const res = await fetch(`${site}/api/pricing`, { headers: { Accept: "application/json" }, redirect: "manual", signal });
    if (!res.ok) return new Map();
    const json = await res.json();
    if (json?.success !== true || !Array.isArray(json.data)) return new Map();
    return new Map(json.data.filter(m => typeof m?.model_name === "string").map(m => [m.model_name, m]));
  } catch { return new Map(); }
}

async function catalogOf(signal) {
  try {
    const payload = await catalogClient.catalog({ signal });
    return buildModelCatalog(payload?.models, payload?.providers);
  } catch { return new Map(); }
}

function optionalCatalog(signal, read) {
  if (signal.aborted) return Promise.resolve(new Map());
  return new Promise(resolve => {
    const finish = value => {
      signal.removeEventListener("abort", stop);
      resolve(value);
    };
    const stop = () => finish(new Map());
    signal.addEventListener("abort", stop, { once: true });
    void read(signal).then(finish, stop);
  });
}

async function modelsOf(provider, { auth, signal: parentSignal } = {}) {
  const key = apiKey(auth);
  const site = siteBase(provider, auth);
  const api = apiBase(provider, auth);
  const customEndpoint = meta(auth, "endpoint") ?? provider?.endpoint;
  // Anthropic Messages lives at <origin>/v1/messages; a bare site origin would
  // resolve to /messages (the web SPA fallback HTML) in Magpie's pluginFetch.
  const anthropicAPI = versionedBase(isURLish(customEndpoint) ? api : api, "v1");
  const endpoints = { openAIAPI: api, anthropicAPI };
  const deadline = AbortSignal.timeout(30_000);
  const signal = parentSignal ? AbortSignal.any([deadline, parentSignal]) : deadline;
  // Public enrichment should not delay the account's own model list past the host deadline.
  const enrichment = AbortSignal.any([signal, AbortSignal.timeout(7_000)]);
  const pricesPromise = optionalCatalog(enrichment, s => pricingOf(site, s));
  const catalogPromise = optionalCatalog(enrichment, catalogOf);
  if (!usableModelKey(key)) {
    const [prices, catalog] = await Promise.all([pricesPromise, catalogPromise]);
    return modelsFrom(PRICING_FALLBACK, prices, { ...endpoints, catalog });
  }
  try {
    const [res, prices, catalog] = await Promise.all([
      fetch(`${api}/models`, {
        headers: { ...headersOf(provider, auth), Authorization: `Bearer ${key}` },
        redirect: "manual", signal,
      }),
      pricesPromise,
      catalogPromise,
    ]);
    // The account's own model list is authoritative. An empty or failed list
    // means no models are known for this account; never fill in fallback IDs.
    if (!res.ok) return {};
    const json = await res.json();
    if (!Array.isArray(json?.data)) return {};
    return modelsFrom(json.data, prices, { ...endpoints, catalog });
  } catch {
    return {};
  }
}

const BALANCE_ERRORS = {
  "missing-token": "缺少有效的系统访问令牌或用户 ID",
  rejected: "余额接口拒绝了请求，请核对系统访问令牌和用户 ID",
  identity: "余额接口返回的用户 ID 缺失或与当前账号不一致",
};

function dailyWindows({ resetsAt, spend, consumption, checkin }, rate) {
  const amount = spend === null ? "金额未知" : `${(spend / rate).toFixed(4)} USD`;
  const counters = consumption ? `${consumption.requests} 次请求 · ${consumption.tokens} tokens` : "请求数未知 · tokens 未知";
  const status = checkin === "claimed" ? "本轮已签到" : checkin === "unrecorded" ? "未见签到记录" : "签到未确认";
  return [
    { name: "今日消费", display: `${amount} · ${counters}`, aside: true },
    { name: "每日签到", display: status, ...(checkin === "unknown" ? {} : { resetsAt }), aside: true },
  ];
}

async function usageOf(getAuth, provider, context) {
  const auth = await getAuth();
  if (!auth) return { windows: [] };
  // Balance prefers the site selected for model roots and falls back to the
  // other trusted AgentRouter site when that site is unavailable.
  const primary = siteBase(provider, auth);
  const alternate = primary === SITES.air.site ? SITES.org.site : SITES.air.site;
  const result = await tokenBalanceWithFallback(primary, alternate, auth, context?.signal);
  if (!result.ok) {
    const reason = BALANCE_ERRORS[result.why];
    const error = reason ? `AgentRouter：余额查询失败（${reason}）` : accountError(result.why, "余额查询");
    return { error: `${error}；剩余额度未知。`, windows: [] };
  }
  const bal = result.balance;
  const rateValue = Number(provider?.quotaPerUnit ?? 500000);
  const rate = Number.isFinite(rateValue) && rateValue > 0 ? rateValue : 500000;
  const daily = await tokenDailyReadings(result.site, auth, context?.signal);
  const left = bal.quota / rate;
  const username = meta(auth, "username");
  return {
    ...(typeof username === "string" && username.trim() ? { user: username.trim() } : {}),
    plan: "钱包余额", balance: `${left.toFixed(2)} USD`,
    windows: [
      { name: "账户额度", balance: left, amount: bal.used / rate, limit: bal.total / rate, unit: "USD" },
      ...dailyWindows(daily, rate),
    ],
  };
}

async function checkinOf(getAuth, provider, context) {
  const auth = await getAuth();
  if (!auth) return { outcome: "ineligible", message: "AgentRouter：尚未配置账号" };
  return passwordCheckin(siteBase(provider, auth), auth, context?.signal);
}

function geminiRequest(input) {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    return /(?:\/v1(?:beta)?)?\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/i.test(url.pathname) ? url : null;
  } catch { return null; }
}

function anthropicMessagesRequest(input) {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    return /\/(?:v1\/)?messages\/?$/i.test(url.pathname) ? url : null;
  } catch { return null; }
}

export const AgentRouterAuthPlugin = async (input, options = {}) => {
  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: DISPLAY_NAME, npm: "@ai-sdk/openai", api: `${ENDPOINT}/v1`,
        models: declaredModels(),
      };
      cfg.provider[PROVIDER].name = DISPLAY_NAME;
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      same(a, b) {
        const idA = meta(a, "userId"), idB = meta(b, "userId");
        if (idA && idB) return (meta(a, "site") ?? "org") === (meta(b, "site") ?? "org") && String(idA) === String(idB);
        return undefined;
      },
      methods: [
        { type: "api", label: "AgentRouter 国际站（agentrouter.org）", prompts: ACCOUNT_PROMPTS,
          // A method choice renders as buttons in Magpie. Each credential is
          // then its own native field: username, password, API key, token.
          authorize: (inputs, context) => authorizeAccount(inputs, "org", context?.signal) },
        { type: "api", label: "AgentRouter 国内站（ps.air-outer.com）", prompts: ACCOUNT_PROMPTS,
          authorize: (inputs, context) => authorizeAccount(inputs, "air", context?.signal) },
      ],
      async loader(getAuth, provider) {
        const auth = (await getAuth()) ?? {};
        return {
          apiKey: apiKey(auth) || "agentrouter",
          async fetch(input, init = {}) {
            const key = apiKey(auth);
            if (!usableModelKey(key)) return Response.json({ error: {
              type: "invalid_request_error", code: "agentrouter_missing_api_key",
              message: "尚未配置模型 API Key，请在四项凭据入口填写。系统访问令牌和账号密码不能用于模型调用。",
            } }, { status: 400 });
            const h = new Headers(input instanceof Request ? input.headers : undefined);
            new Headers(init.headers ?? {}).forEach((v, k) => h.set(k, v));
            applyHeaders(h, headersOf(provider, auth));
            for (const name of ["Authorization", "Cookie", "Proxy-Authorization", "New-Api-User", "X-Api-Key", "X-Goog-Api-Key"]) h.delete(name);
            const gemini = geminiRequest(input);
            const anthropic = anthropicMessagesRequest(input);
            let finalInput = input;
            let method = init.method ?? (input instanceof Request ? input.method : "POST");
            if (gemini) {
              if (!gemini.pathname.startsWith("/v1beta/")) gemini.pathname = "/v1beta" + gemini.pathname.replace(/^\/v1/, "");
              if (!gemini.searchParams.has("alt") && /:streamGenerateContent$/i.test(gemini.pathname)) gemini.searchParams.set("alt", "sse");
              h.set("X-Goog-Api-Key", key);
              if (gemini.searchParams.get("alt") === "sse") h.set("Accept", "text/event-stream");
              // Codex-only client identity headers do not belong on Google requests.
              h.delete("originator");
              h.delete("version");
              finalInput = String(gemini);
            } else if (anthropic) {
              if (!anthropic.pathname.startsWith("/v1/")) anthropic.pathname = "/v1" + anthropic.pathname;
              h.set("X-Api-Key", key);
              h.set("Authorization", `Bearer ${key}`);
              if (!h.get("anthropic-version")) h.set("anthropic-version", "2023-06-01");
              const ua = h.get("user-agent") ?? "";
              if (!ua.startsWith("claude-cli/")) h.set("user-agent", "claude-cli/2.1.357 (external, cli)");
              h.delete("originator");
              h.delete("version");
              if (anthropic.href !== (input instanceof Request ? input.url : String(input))) finalInput = String(anthropic);
            } else {
              h.set("Authorization", `Bearer ${key}`);
            }
            const sendInit = { ...init, method, headers: h, ...(gemini || anthropic ? { redirect: "manual" } : {}) };
            // Always pass a plain URL string plus explicit method/body so URL normalization
            // and method handling never depend on how a Request instance is re-wrapped.
            const target = finalInput instanceof URL ? finalInput.href : (finalInput instanceof Request ? finalInput.url : String(finalInput));
            if (input instanceof Request && init.body === undefined && method !== "GET" && method !== "HEAD") {
              sendInit.body = await input.text();
            }
            if (method === "GET" || method === "HEAD") delete sendInit.body;
            return explainResponse(await fetch(target, sendInit), {
              retryAfterSeconds: meta(auth, "retryAfterSeconds") ?? options?.retryAfterSeconds,
            });
          },
        };
      },
      usage: usageOf, checkin: checkinOf,
    },
    provider: { id: PROVIDER, models: (provider, context) => modelsOf(provider, context) },
    "chat.headers": async (input, output) => {
      if (!isAgentRouterProvider(input?.model?.providerID) && !isAgentRouterProvider(input?.provider?.info?.id)) return;
      if (input.sessionID) output.headers["x-session-id"] = input.sessionID;
    },
  };
};

export default AgentRouterAuthPlugin;
export const _internal = { PROVIDER, SITES, DEFAULT_HEADERS,
  parseHeaders, headersOf, applyHeaders, apiBase, siteBase, isURLish, declaredModels };
