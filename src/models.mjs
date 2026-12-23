// Model capability and thinking-tier metadata comes from the public models.dev
// catalog mirrored at models.opencode.ai. The live AgentRouter model list still
// decides what an account can use; this catalog only fills in metadata for
// those live model IDs. Fields the catalog does not publish stay unset.
export const MODELS_DEV_BASE_URL = "https://models.opencode.ai";

// The catalog can list the same bare model ID under several providers. Prefer
// the provider that publishes the model itself, matching magpie-uniontech.
const PROVIDER_PRIORITY = [
  "deepseek", "zhipuai", "moonshotai", "minimax", "alibaba",
  "openai", "anthropic", "google", "xai", "mistral",
];

function providerRank(provider) {
  const rank = PROVIDER_PRIORITY.indexOf(provider);
  return rank === -1 ? PROVIDER_PRIORITY.length : rank;
}

export function buildModelCatalog(models, providers) {
  const catalog = new Map();
  const ranks = new Map();
  if (!models || typeof models !== "object") return catalog;
  for (const [key, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") continue;
    const slash = key.indexOf("/");
    if (slash < 1) continue;
    const provider = key.slice(0, slash);
    const id = key.slice(slash + 1);
    if (!id) continue;
    const modelID = id.toLowerCase();
    const rank = providerRank(provider);
    const previousRank = ranks.get(modelID);
    if (previousRank !== undefined && previousRank <= rank) continue;
    ranks.set(modelID, rank);
    const fields = { ...entry };
    delete fields.id;
    const reasoningOptions = providers?.[provider]?.models?.[id]?.reasoning_options;
    catalog.set(modelID, {
      ...fields,
      ...(Array.isArray(reasoningOptions) && reasoningOptions.length
        ? { reasoning_options: reasoningOptions }
        : {}),
    });
  }
  return catalog;
}

function variantsFromReasoning(meta) {
  const options = Array.isArray(meta?.reasoning_options) ? meta.reasoning_options : [];
  const effort = options.find(x => x?.type === "effort" && Array.isArray(x.values))?.values;
  if (!effort?.length) return undefined;
  const variants = {};
  for (const value of effort) {
    const level = typeof value === "string" ? value.trim() : "";
    if (level && level !== "default") variants[level] = { reasoningEffort: level };
  }
  return Object.keys(variants).length ? variants : undefined;
}

// Last successful public pricing snapshot is a safe pre-login fallback. A
// signed-in account's /v1/models list always decides what it actually serves.
export const PRICING_FALLBACK = [
  { model_name: "gpt-6.2-astra", name: "GPT-6.2 Astra", supported_endpoint_types: ["openai"] },
  { model_name: "gpt-6.2-sol", name: "GPT-6.2 Sol", supported_endpoint_types: ["openai"] },
];

export function agentRouterProtocol(...ids) {
  for (const id of ids) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim().toLowerCase().replace(/^models\//, "");
    const bare = trimmed.split("/").at(-1);
    if (bare.startsWith("claude") || trimmed.startsWith("anthropic/")) return "@ai-sdk/anthropic";
    if (bare.startsWith("gemini") || trimmed.startsWith("google/")) return "@ai-sdk/google";
    if (/^(?:gpt|chatgpt|codex)(?:[-_.0-9]|$)/i.test(bare) || /^o[134](?:[-_.]|$)/i.test(bare) ||
        trimmed.startsWith("openai/")) return "@ai-sdk/openai";
  }
  return undefined;
}

export function modelApiBase(npm, openAIBase) {
  const stripped = String(openAIBase ?? "https://agentrouter.org/v1").replace(/\/+$/, "").replace(/\/v1(?:beta)?$/i, "");
  if (npm === "@ai-sdk/google" || npm === "@ai-sdk/google-vertex") return `${stripped}/v1beta`;
  // Anthropic Messages and OpenAI Responses both live under /v1 on AgentRouter.
  return `${stripped}/v1`;
}

export function enrichModel(model, pricing = {}, catalog = new Map(), apiUrl = "https://agentrouter.org/v1") {
  // A display name is never the model ID when a machine ID is present; using
  // "GPT-6.2 Sol" here would bypass the gpt-* protocol default below.
  const id = String(model?.id ?? model?.model_name ?? model?.name ?? pricing?.model_name ?? "");
  if (!id) return null;
  const meta = catalog instanceof Map ? catalog.get(id.toLowerCase()) ?? {} : catalog?.[id] ?? {};
  const result = { ...meta, name: model?.name ?? model?.display_name ?? meta.name ?? id };
  const context = Number(model?.context_length ?? model?.context_window ?? model?.limit?.context);
  const input = Number(model?.max_input_tokens ?? model?.limit?.input);
  const output = Number(model?.max_output_tokens ?? model?.max_tokens ?? model?.limit?.output);
  const liveLimit = {
    ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
    ...(Number.isSafeInteger(input) && input > 0 ? { input } : {}),
    ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
  };
  if (Object.keys(liveLimit).length) result.limit = { ...(meta.limit ?? {}), ...liveLimit };
  if (Array.isArray(model?.supported_endpoint_types) && model.supported_endpoint_types.length) {
    result.endpoints = [...model.supported_endpoint_types];
  } else if (Array.isArray(pricing?.supported_endpoint_types) && pricing.supported_endpoint_types.length) {
    result.endpoints = [...pricing.supported_endpoint_types];
  }
  const variants = variantsFromReasoning({
    ...meta,
    ...(Array.isArray(model?.reasoning_options)
      ? { reasoning_options: model.reasoning_options }
      : {}),
  });
  if (variants) result.variants = variants;
  const canonical = String(model?.canonical_model_id ?? meta.canonical_model_id ?? "");
  const endpointTypes = result.endpoints ?? [];
  // "openai" covers both Chat Completions and Responses in AgentRouter's
  // pricing data, so it alone cannot choose between their SDK packages.
  const endpointNpm = endpointTypes.length > 0 && !endpointTypes.includes("openai")
    && endpointTypes.includes("anthropic") ? "@ai-sdk/anthropic" : undefined;
  const defaultNpm = canonical.startsWith("openai/") ? "@ai-sdk/openai"
    : canonical.startsWith("anthropic/") ? "@ai-sdk/anthropic"
      : endpointNpm ?? meta.provider?.npm ?? "@ai-sdk/openai-compatible";
  const provider = model?.provider && typeof model.provider === "object" ? model.provider : meta.provider;
  result.provider = {
    // Each model family speaks its own native protocol; provider.npm is what
    // Magpie's config hook reads, while api.npm serves the models hook.
    npm: agentRouterProtocol(model?.api_id, id, canonical) ?? (endpointNpm || undefined) ?? provider?.npm ?? defaultNpm,
  };
  result.provider.api = modelApiBase(result.provider.npm, model?.api ?? apiUrl);
  if (model?.description) result.description = model.description;
  if (model?.modalities) result.modalities = model.modalities;
  for (const name of ["reasoning", "tool_call", "attachment", "structured_output", "temperature"]) {
    if (typeof model?.[name] === "boolean") result[name] = model[name];
  }
  return result;
}
