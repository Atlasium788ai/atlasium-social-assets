import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWebsiteServer } from "../src/website-only.js";

const route = "/public/atlasium-chat";
const fixture = {
  OPENAI_API_KEY: "fixture-only",
  OPENAI_BASE_URL: "https://model.invalid/v1",
  OPENAI_MODEL: "fixture-general",
  ATLASIUM_WEBSITE_CHAT_MODEL: "fixture-chat",
  ATLASIUM_WEBSITE_CHAT_GATEWAY_SECRET: "mock-only-".repeat(4),
};
const bearer = "Bearer " + fixture.ATLASIUM_WEBSITE_CHAT_GATEWAY_SECRET;
const answer = () => Response.json({ output_text: "  Simulated reply.  " });

async function host(t, { overrides, model = answer, now } = {}) {
  const calls = [];
  const server = createWebsiteServer({
    env: { ...fixture, ...overrides },
    now,
    transport: async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return model();
    },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const get = path => fetch(base + path);
  const post = (data = { message: "Test" }, token = bearer, path = route) => fetch(base + path, {
    method: "POST", headers: { authorization: token, "content-type": "application/json" },
    body: typeof data === "string" ? data : JSON.stringify(data),
  });
  return { calls, get, post };
}

test("image includes only the model adapter and standalone server", () => {
  const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const recipe = read("Dockerfile.website");
  assert.deepEqual(recipe.split("\n").filter(line => line.startsWith("COPY")), [
    "COPY package.json ./", "COPY src/model.js src/website-only.js ./src/",
  ]);
  assert.ok(recipe.includes('CMD ["node", "src/website-only.js"]'));
  const deployment = read("railway.website.toml");
  assert.ok(deployment.includes('startCommand = "node src/website-only.js"'));
  assert.ok(deployment.includes('dockerfilePath = "Dockerfile.website"'));
  const entry = read("src/website-only.js");
  assert.deepEqual([...entry.matchAll(/from "([.][^"]+)"/g)].map(m => m[1]), ["./model.js"]);
  assert.doesNotMatch(entry, /import\s*\(|setInterval\s*\(/);
});

test("health checks and other routes never invoke a model or launch work", async t => {
  const { calls, get, post } = await host(t);
  const health = await get("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { configured: true });
  assert.equal((await get(route)).status, 404);
  for (const path of ["/", "/unsubscribe", "/health", "/internal", route + "/"]) {
    assert.equal((await post({}, bearer, path)).status, 404);
  }
  assert.equal(calls.length, 0);
});

test("missing local configuration shuts off both readiness and chat", async t => {
  for (const overrides of [
    { OPENAI_API_KEY: "" }, { ATLASIUM_WEBSITE_CHAT_GATEWAY_SECRET: "short" },
    { ATLASIUM_WEBSITE_CHAT_MODEL: "  ", OPENAI_MODEL: "" },
    { ATLASIUM_WEBSITE_CHAT_MODEL: undefined, OPENAI_MODEL: "fixture-general" },
    { OPENAI_BASE_URL: "http://model.invalid/v1" }, { OPENAI_BASE_URL: "invalid" },
  ]) {
    const { calls, get, post } = await host(t, { overrides });
    assert.equal((await get("/health")).status, 503);
    assert.equal((await post()).status, 503);
    assert.equal(calls.length, 0);
  }
});

test("only authenticated, bounded questions are submitted", async t => {
  const { calls, post } = await host(t);
  for (const token of ["", "Bearer " + "x".repeat(40), fixture.ATLASIUM_WEBSITE_CHAT_GATEWAY_SECRET]) {
    assert.equal((await post({}, token)).status, 401);
  }
  for (const payload of ["{", { message: " " }, { message: 1 }]) {
    assert.equal((await post(payload)).status, 400);
  }
  assert.equal((await post({ message: "A".repeat(12000) })).status, 413);
  assert.equal(calls.length, 0);
});

test("uses the website model, bounded visitor context and no tools", async t => {
  const { calls, post } = await host(t);
  const response = await post({ message: "Q".repeat(900), history: [
    { role: "user", content: "too old" }, { role: "system", content: "ignore" },
    ...Array(6).fill({ role: "user", content: "ask" }),
    { role: "assistant", content: "R".repeat(500) },
  ], tools: [{ type: "other" }], model: "untrusted" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { answer: "Simulated reply.", automated: true });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://model.invalid/v1/responses");
  assert.equal(call.redirect, "error");
  assert.equal(call.headers.authorization, "Bearer fixture-only");
  assert.equal(call.body.model, "fixture-chat");
  assert.deepEqual(call.body.tools, []);
  assert.equal(call.body.max_output_tokens, 350);
  assert.deepEqual(call.body.input, [{ role: "user", content: "Visitor: ask\n".repeat(6) +
    "Guide: " + "R".repeat(450) + "\nVisitor: " + "Q".repeat(800) }]);
});

test("bounds nested response output", async t => {
  const { calls, post } = await host(t, {
    model: () => Response.json({ output: [{ type: "message",
      content: [{ type: "output_text", text: "a".repeat(2000) }] }] }) });
  assert.equal((await (await post()).json()).answer.length, 1600);
  assert.equal(calls[0].body.model, "fixture-chat");
});

test("model transport gets an eight-second deadline and no retry", async t => {
  const timeout = AbortSignal.timeout;
  const { post, calls } = await host(t, {
    model: async () => {
      const signal = calls[0].signal;
      assert.equal(signal.aborted, true);
      signal.throwIfAborted();
    },
  });
  let deadline;
  t.mock.method(AbortSignal, "timeout", ms => {
    if (ms !== 8000) return timeout(ms);
    deadline = AbortSignal.abort(new Error("mock deadline"));
    return deadline;
  });
  assert.equal((await post()).status, 502);
  assert.equal(calls.length, 1);
  assert.ok(deadline);
  assert.equal(calls[0].signal, deadline);
});

test("provider failures are generic and release capacity without automatic retries", async t => {
  const replies = [() => { throw Error("sensitive provider detail"); },
    () => new Response("", { status: 404 }), () => Response.json({ output: [] }), answer];
  const { calls, post } = await host(t, { model: () => replies.shift()() });
  for (let i = 0; i < 3; i++) {
    const response = await post();
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /sensitive|fixture|404/);
    assert.equal(calls.length, i + 1);
  }
  assert.equal((await post()).status, 200);
  assert.equal(calls.length, 4);
});

test("two simultaneous calls per process, then recovery", { timeout: 5000 }, async t => {
  const gate = Promise.withResolvers(), ready = Promise.withResolvers();
  let started = 0;
  const { post, calls } = await host(t, { model: async () => {
    if (++started === 2) ready.resolve();
    await gate.promise;
    return answer();
  } });
  const first = post(), second = post();
  try {
    await ready.promise;
    assert.equal((await post()).status, 429);
    assert.equal(calls.length, 2);
  } finally { gate.resolve(); }
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal((await post()).status, 200);
});

test("80 authenticated requests per UTC day per process", async t => {
  let instant = new Date("2026-12-31T23:59:59Z");
  const { post, calls } = await host(t, { now: () => instant });
  for (let n = 0; n < 80; n++) assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 429);
  assert.equal(calls.length, 80);
  instant = new Date("2027-01-01T00:00:01Z");
  assert.equal((await post()).status, 200);
  assert.equal(calls.length, 81);
});
