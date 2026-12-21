import assert from "node:assert/strict";
import test from "node:test";
import plugin, { _internal } from "../src/index.mjs";

const metadata = { username: "fixture-user", password: "fixture-password", accessToken: "fixture-token", userId: "42", cookie: "session=obsolete" };
async function usage(t, response, auth = { key: "sk-fixture", metadata }, provider = {}, origins = ["https://agentrouter.org"], logs) {
  const original = globalThis.fetch, calls = [], logRequests = [];
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    const request = new URL(url);
    assert.equal(init.method ?? "GET", "GET");
    const h = new Headers(init.headers);
    assert.equal(h.get("authorization"), metadata.accessToken);
    assert.equal(h.get("new-api-user"), "42");
    assert.equal(h.has("cookie"), false);
    assert.equal(h.has("x-goog-api-key"), false);
    assert.equal(init.redirect, "manual");
    assert.equal(init.body, undefined);
    if (request.pathname.startsWith("/api/log/")) {
      logRequests.push(request);
      assert.equal(request.origin, new URL(calls.at(-1)).origin);
      return logs?.(request) ?? new Response(null, { status: 404 });
    }
    calls.push(String(url));
    assert.equal(request.origin, origins[Math.min(calls.length - 1, origins.length - 1)]);
    assert.equal(request.pathname, "/api/user/self");
    const current = Array.isArray(response) ? response[Math.min(calls.length - 1, response.length - 1)] : response;
    if (current instanceof Error) throw current;
    return current;
  };
  try { return { result: await (await plugin()).auth.usage(async () => auth, provider), calls, logRequests }; }
  finally { globalThis.fetch = original; }
}

test("the balance card keeps wallet amount and account quota distinct and never logs in", async t => {
  const { result, calls } = await usage(t, Response.json({ success: true, data: { id: 42, username: "fixture-user", quota: 75000000, used_quota: 25000000 } }));
  assert.equal(result.plan, "钱包余额");
  assert.equal(result.balance, "150.00 USD");
  assert.deepEqual(result.windows[0], { name: "账户额度", balance: 150, amount: 50, limit: 200, unit: "USD" });
  assert.equal(calls.length, 1);
});

const airAuth = { key: "sk-fixture", metadata: { ...metadata, site: "air", apiBase: "https://ps.air-outer.com/v1" } };
const balance = () => Response.json({
  success: true, data: { id: 42, username: "fixture-user", quota: 75000000, used_quota: 25000000 },
});

const today = new Date("2026-12-11T02:35:39.000Z");
const start = Date.parse("2026-12-10T16:00:00.000Z") / 1000;
const end = +today / 1000;
const midnight = Date.parse("2026-12-11T16:00:00.000Z");
const dailyLog = { type: 4, user_id: 42, created_at: start + 4 * 60, content: "每日签到成功，增加额度 20.000000 额度" };
const consumeLog = { type: 2, user_id: 42, created_at: end, prompt_tokens: 85, completion_tokens: 15 };
const stat = quota => Response.json({ success: true, data: { quota, rpm: 1, tpm: 2 } });
const history = (request, items, total = items.length) => Response.json({ success: true, data: {
  page: Number(request.searchParams.get("p")), page_size: Number(request.searchParams.get("page_size")), total, items,
} });

test("the balance column totals every page of the same site's billing log and displays the check-in countdown", async t => {
  t.mock.method(Date, "now", () => +today);
  const { result, logRequests } = await usage(t, [new Error("site unavailable"), balance()], airAuth, {},
    ["https://ps.air-outer.com", "https://agentrouter.org"], request => {
      if (request.pathname.endsWith("/stat")) return stat(1735000);
      if (request.searchParams.get("type") === "4") return history(request, [dailyLog]);
      const page = Number(request.searchParams.get("p"));
      return page <= 5 ? history(request, Array(50).fill(consumeLog), 251) :
        history(request, [{ ...consumeLog, created_at: start, prompt_tokens: 1000, completion_tokens: 37 }], 251);
    });
  assert.equal(result.balance, "150.00 USD");
  assert.deepEqual(result.windows.slice(1), [
    { name: "今日消费", display: "3.4700 USD · 251 次请求 · 26037 tokens", aside: true },
    { name: "每日签到", display: "本轮已签到", resetsAt: midnight, aside: true },
  ]);
  for (const { origin, searchParams } of logRequests) {
    assert.equal(origin, "https://agentrouter.org");
    assert.equal(searchParams.get("start_timestamp"), String(start));
    assert.equal(searchParams.get("end_timestamp"), String(end));
  }
  const pages = logRequests.filter(request => request.pathname === "/api/log/self" && request.searchParams.get("type") === "2");
  assert.deepEqual(pages.map(({ searchParams }) => [searchParams.get("p"), searchParams.get("page_size")]),
    [1, 2, 3, 4, 5, 6].map(page => [String(page), "50"]));
});

test("an explicitly empty day can show zero spend and no check-in record", async t => {
  t.mock.method(Date, "now", () => +today);
  const { result } = await usage(t, balance(), undefined, {}, undefined,
    request => request.pathname.endsWith("/stat") ? stat(0) : history(request, []));
  assert.deepEqual(result.windows.slice(1).map(row => row.display), ["0.0000 USD · 0 次请求 · 0 tokens", "未见签到记录"]);
});

test("the check-in log can be found on a later page even if other system logs exist today", async t => {
  t.mock.method(Date, "now", () => +today);
  const other = { ...dailyLog, content: "其他系统日志" };
  const { result, logRequests } = await usage(t, balance(), undefined, {}, undefined, request => {
    if (request.pathname.endsWith("/stat")) return stat(50);
    if (request.searchParams.get("type") === "2") return history(request, [consumeLog]);
    return request.searchParams.get("p") === "1" ? history(request, Array(20).fill(other), 21) : history(request, [dailyLog], 21);
  });
  assert.equal(logRequests.filter(request => request.searchParams.get("type") === "4").length, 2);
  assert.deepEqual(result.windows.slice(1).map(row => row.display), ["0.0001 USD · 1 次请求 · 100 tokens", "本轮已签到"]);
});

test("missing statistics and logs from outside the date or account cannot imply zero or signed in", async t => {
  t.mock.method(Date, "now", () => +today);
  for (const overrides of [{ created_at: start - 1 }, { user_id: 99 }]) {
    const { result } = await usage(t, balance(), undefined, {}, undefined, request => {
      if (request.pathname.endsWith("/stat")) return stat(null);
      const row = request.searchParams.get("type") === "2" ? consumeLog : dailyLog;
      return history(request, [{ ...row, ...overrides }]);
    });
    assert.equal(result.balance, "150.00 USD");
    assert.deepEqual(result.windows.slice(1), [
      { name: "今日消费", display: "金额未知 · 请求数未知 · tokens 未知", aside: true },
      { name: "每日签到", display: "签到未确认", aside: true },
    ]);
    assert.equal(result.error, undefined);
    assert.equal(result.signIn, undefined);
  }
});

test("incomplete or changing consumption pages preserve verified spend and check-in, without partial counters", async t => {
  t.mock.method(Date, "now", () => +today);
  for (const lastPage of [
    () => new Response(null, { status: 503 }),
    request => history(request, [consumeLog, consumeLog], 52),
    request => history(request, [], 51),
    request => history(request, [{ ...consumeLog, completion_tokens: null }], 51),
  ]) {
    const { result } = await usage(t, balance(), undefined, {}, undefined, request => {
      if (request.pathname.endsWith("/stat")) return stat(1735000);
      if (request.searchParams.get("type") === "4") return history(request, [dailyLog]);
      return request.searchParams.get("p") === "1" ? history(request, Array(50).fill(consumeLog), 51) : lastPage(request);
    });
    assert.equal(result.windows[1].display, "3.4700 USD · 请求数未知 · tokens 未知");
    assert.equal(result.windows[2].display, "本轮已签到");
    assert.equal(result.error, undefined);
  }
});

test("the day filters and countdown roll over exactly at Beijing midnight", async t => {
  let now = midnight - 1000;
  t.mock.method(Date, "now", () => now);
  for (const [dayStart, status] of [[start, "本轮已签到"], [midnight / 1000, "未见签到记录"]]) {
    const { result, logRequests } = await usage(t, balance(), undefined, {}, undefined, request => {
      if (request.pathname.endsWith("/stat")) return stat(0);
      const claimed = now < midnight && request.searchParams.get("type") === "4";
      return history(request, claimed ? [dailyLog] : []);
    });
    assert.equal(result.windows[2].display, status);
    assert.equal(result.windows[2].resetsAt, (dayStart + 86400) * 1000);
    assert.ok(logRequests.every(request => request.searchParams.get("start_timestamp") === String(dayStart) &&
      request.searchParams.get("end_timestamp") === String(now / 1000)));
    now = midnight;
  }
});

test("a domestic-site account prefers its own balance endpoint", async t => {
  const { result, calls } = await usage(t, balance(), airAuth, {}, ["https://ps.air-outer.com"]);
  assert.equal(result.balance, "150.00 USD");
  assert.deepEqual(calls, ["https://ps.air-outer.com/api/user/self"]);
});

test("Magpie account deduplication matches site and userId while missing auth returns empty windows", async t => {
  const p = await plugin();
  assert.equal(p.auth.same({ metadata: { site: "org", userId: "42" } }, { metadata: { userId: "42" } }), true);
  assert.equal(p.auth.same({ metadata: { site: "air", userId: "42" } }, { metadata: { site: "org", userId: "42" } }), false);
  assert.equal(p.auth.same({ metadata: { site: "air", userId: "42" } }, { metadata: { site: "air", userId: "99" } }), false);
  assert.equal(p.auth.same({ key: "sk-a" }, { key: "sk-b" }), undefined);
  const empty = await usage(t, null, null);
  assert.deepEqual(empty.calls, []);
  assert.deepEqual(empty.result, { windows: [] });
});

test("balance falls back to the international site when the domestic site is unavailable", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), balance()], airAuth, {},
    ["https://ps.air-outer.com", "https://agentrouter.org"]);
  assert.equal(result.balance, "150.00 USD");
  assert.deepEqual(calls, [
    "https://ps.air-outer.com/api/user/self",
    "https://agentrouter.org/api/user/self",
  ]);
});

test("balance falls back to the domestic site when the international site is unavailable", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), balance()], undefined, {},
    ["https://agentrouter.org", "https://ps.air-outer.com"]);
  assert.equal(result.balance, "150.00 USD");
  assert.deepEqual(calls, [
    "https://agentrouter.org/api/user/self",
    "https://ps.air-outer.com/api/user/self",
  ]);
});

test("balance stops after one fallback when both sites fail", async t => {
  const { result, calls } = await usage(t, [new Response("<html>waf</html>"), new Response("<html>waf</html>")], undefined, {},
    ["https://agentrouter.org", "https://ps.air-outer.com"]);
  assert.equal(result.balance, undefined);
  assert.match(result.error, /验证码拦截/);
  assert.equal(calls.length, 2);
});

test("real zero balance stays zero", async t => {
  const { result } = await usage(t, Response.json({ success: true, data: { id: 42, quota: 0, used_quota: 500000 } }));
  assert.equal(result.balance, "0.00 USD");
  assert.deepEqual(result.windows[0], { name: "账户额度", balance: 0, amount: 1, limit: 1, unit: "USD" });
});

for (const [name, response] of [
  ["captcha", new Response("<html>" + metadata.accessToken)],
  ["token rejection", Response.json({ success: false, message: metadata.accessToken })],
  ["HTTP 401", Response.json({ success: false }, { status: 401 })],
  ["HTTP 403", Response.json({ success: false }, { status: 403 })],
  ["wrong account", Response.json({ success: true, data: { id: 99, quota: 1, used_quota: 1 } })],
  ["missing identity", Response.json({ success: true, data: { quota: 1, used_quota: 1 } })],
  ["missing quota", Response.json({ success: true, data: { id: 42 } })],
  ["invalid quota", Response.json({ success: true, data: { id: 42, quota: null, used_quota: -1 } })],
  ["HTTP failure", Response.json({ success: true, data: { id: 42, quota: 1, used_quota: 1 } }, { status: 500 })],
  ["network", new Error(metadata.password)],
]) test(name + " never falls back to another credential", async t => {
  const siteFailure = ["captcha", "HTTP failure", "network"].includes(name);
  const { result, calls, logRequests } = await usage(t, response, undefined, {}, siteFailure
    ? ["https://agentrouter.org", "https://ps.air-outer.com"]
    : ["https://agentrouter.org"]);
  assert.equal(result.balance, undefined);
  assert.deepEqual(logRequests, []);
  assert.deepEqual(result.windows, []);
  assert.equal(result.signIn, undefined);
  assert.match(result.error, /剩余额度未知/);
  if (["token rejection", "HTTP 401", "HTTP 403"].includes(name)) assert.match(result.error, /余额接口拒绝了请求.*系统访问令牌/);
  if (["wrong account", "missing identity"].includes(name)) assert.match(result.error, /用户 ID 缺失或与当前账号不一致/);
  assert.doesNotMatch(result.error, /重登|重新登录|登录过期|账号密码/);
  assert.equal(calls.length, siteFailure ? 2 : 1);
  for (const secret of [metadata.password, metadata.accessToken, metadata.cookie, "sk-fixture"]) assert.equal(result.error.includes(secret), false);
});

test("missing management token or ID makes no request", async t => {
  for (const md of [{ username: metadata.username, password: metadata.password }, { accessToken: metadata.accessToken }]) {
    const { result, calls } = await usage(t, null, { key: "sk-fixture", metadata: md });
    assert.equal(calls.length, 0);
    assert.deepEqual(result.windows, []);
    assert.match(result.error, /系统访问令牌|登录会话/);
  }
});

test("endpoint compatibility and declared models are preserved", () => {
  assert.equal("DECLARED_MODELS" in _internal, false);
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "sk-fixture" } }), "https://agentrouter.org/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test/v1" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({}, { metadata: { endpoint: "https://relay.test/v1/" } }), "https://relay.test/v1");
  assert.equal(_internal.apiBase({ endpoint: "https://relay.test/v1" }, { metadata: {} }), "https://relay.test/v1");
  assert.deepEqual(Object.keys(_internal.declaredModels()), ["gpt-6.2-astra", "gpt-6.2-sol"]);
});
