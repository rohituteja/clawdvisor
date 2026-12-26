// Host-mocked behavior tests: drive the real register() entry points, no gateway, no network.
// The openclaw/plugin-sdk/plugin-entry dev stub makes the default export the entry object.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import entry from "../index.mjs";

function makeHost(config) {
  const calls = { llm: [], subagent: [], messages: [] };
  const logs = { info: [], warn: [], error: [] };
  const scheduler = { queue: [], schedule(j) { this.queue.push(j); }, signal: new AbortController().signal };
  const api = {
    logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m), error: (m) => logs.error.push(m) },
    runtime: {
      config: { current: () => ({ plugins: { entries: { "advisor-ext": { config } } } }) },
      llm: {
        complete: async (req) => {
          calls.llm.push(req);
          return { text: "ADVICE\nUse the recorded evidence.", usage: { input: 1 }, stopReason: "stop", provider: "example", model: req.model, responseModel: req.model };
        },
      },
      subagent: {
        complete: async (req) => { calls.subagent.push(req); return { text: "ADVICE\nUse the recorded evidence.", stopReason: "stop" }; },
        getSessionMessages: async (req) => { calls.messages.push(req); return { messages: api.messages ?? [] }; },
      },
    },
    session: { workflow: { steerActiveRun: async () => ({ steered: false, reason: "no active run" }) } },
    runContext: { setRunContext: () => {}, getRunContext: () => undefined },
    registerTool: (factory) => { api.toolFactory = factory; },
    registerService: (svc) => { api.service = svc; },
    on: (name, fn) => { (api.hooks ??= {})[name] = fn; },
    registerRuntimeLifecycle: () => {},
    agent: { events: { registerAgentEventSubscription: (sub) => { api.events = sub; } } },
    messages: [],
  };
  entry.register(api);
  api.scheduler = scheduler;
  api.start = () => api.service.start({ scheduler });
  api.calls = calls;
  api.logs = logs;
  return api;
}

const TOOL_EVENT = (phase, id) => ({ stream: "tool", data: { phase, toolCallId: id } });
const RUN_START = { stream: "lifecycle", data: { phase: "start", runId: "r1" } };
const CTX = { getRunContext: () => ({ sessionKey: "s1" }) };

test("inert watchdog: zero provider/transcript calls, exactly one warning", () => {
  const h = makeHost({ mode: "both", everyToolCalls: 1, everyMinutes: 0, sessionKeys: ["s1"], selftest: false });
  h.start();
  h.events.handle(RUN_START, CTX);
  h.events.handle(TOOL_EVENT("start", "t1"), CTX);
  h.events.handle(TOOL_EVENT("result", "t1"), CTX);
  h.events.handle(TOOL_EVENT("start", "t2"), CTX);
  assert.equal(h.calls.llm.length, 0);
  assert.equal(h.calls.subagent.length, 0);
  assert.equal(h.calls.messages.length, 0);
  assert.equal(h.scheduler.queue.length, 0);
  const inert = h.logs.warn.filter((m) => m.includes("watchdog inert"));
  assert.equal(inert.length, 1);
  assert.ok(inert[0].includes("set reviewModel explicitly"));
});

test("queued review re-reads config: cleared reviewModel yields zero calls", async () => {
  const config = { mode: "both", everyToolCalls: 1, everyMinutes: 0, sessionKeys: ["s1"], reviewModel: "example/reviewer" };
  const h = makeHost(config);
  h.start();
  h.events.handle(RUN_START, CTX);
  h.events.handle(TOOL_EVENT("start", "t1"), CTX);
  assert.equal(h.scheduler.queue.length, 0, "pending tool call defers the review");
  h.events.handle(TOOL_EVENT("result", "t1"), CTX); // clears pending → review is due and queued
  assert.equal(h.scheduler.queue.length, 1);
  config.reviewModel = "";
  await h.scheduler.queue[0].run();
  assert.equal(h.calls.messages.length, 0, "transcript must not be read");
  assert.equal(h.calls.llm.length, 0, "provider must not be called");
});

test("watchdog review proceeds when reviewModel is configured", async () => {
  const config = { mode: "both", everyToolCalls: 1, everyMinutes: 0, sessionKeys: ["s1"], reviewModel: "example/reviewer" };
  const h = makeHost(config);
  h.start();
  h.events.handle(RUN_START, CTX);
  h.events.handle(TOOL_EVENT("start", "t1"), CTX);
  h.events.handle(TOOL_EVENT("result", "t1"), CTX); // clears pending → review queued
  assert.equal(h.scheduler.queue.length, 1);
  h.messages = [{ role: "user", content: "do the thing" }];
  await h.scheduler.queue[0].run();
  assert.equal(h.calls.messages.length, 1);
  assert.equal(h.calls.llm.length, 1);
  assert.equal(h.calls.llm[0].model, "example/reviewer");
});

test("empty ranks: tool hidden; warning names the active main id once per model", () => {
  const h = makeHost({ mode: "tool", sessionKeys: [], selftest: false });
  h.start();
  const mk = (ref) => ({ sessionKey: "s", runId: "r", activeModel: { modelRef: ref }, agentId: "main" });
  assert.equal(h.toolFactory(mk("example/main-model")), null);
  assert.equal(h.toolFactory(mk("example/main-model")), null); // deduped: one warning per main model
  assert.equal(h.toolFactory(mk("example/other-main")), null);
  const hidden = h.logs.warn.filter((m) => m.includes("consult_advisor hidden"));
  assert.equal(hidden.length, 2);
  assert.ok(hidden[0].includes("example/main-model"), hidden[0]);
  assert.ok(hidden[1].includes("example/other-main"), hidden[1]);
  assert.equal(h.calls.llm.length, 0);
});

async function consultOnce(config, messages = [{ role: "user", content: "do the thing" }]) {
  const h = makeHost(config);
  h.start();
  const tool = h.toolFactory({ sessionKey: "s", runId: "r1", activeModel: { modelRef: "example/main-model" }, agentId: "main" });
  assert.ok(tool, "tool must be visible with ranked advisor chain");
  h.messages = messages;
  const res = await tool.execute("call-1", {}, undefined);
  return { h, tool, res };
}

const RANKED = { mode: "tool", sessionKeys: ["s"], advisorModels: ["example/advisor"], modelRanks: { "example/main-model": 10, "example/advisor": 20 } };

test("reasoning/thinking own-properties are absent when unset", async () => {
  const { h } = await consultOnce({ ...RANKED });
  assert.equal(h.calls.llm.length, 1);
  assert.ok(!Object.hasOwn(h.calls.llm[0], "reasoning"), "llm.complete must not carry reasoning when unset");
});

test("reasoning propagates when configured", async () => {
  const { h } = await consultOnce({ ...RANKED, reviewReasoning: "high" });
  assert.equal(h.calls.llm.length, 1);
  assert.equal(h.calls.llm[0].reasoning, "high");
});

test("fallback subagent.complete carries no thinking when unset; propagates when set", async () => {
  const rejectLlm = {
    ...RANKED,
  };
  const h1 = makeHost(rejectLlm);
  h1.start();
  h1.runtime.llm.complete = async (req) => { h1.calls.llm.push(req); throw new Error("invalid value for reasoning"); };
  const tool1 = h1.toolFactory({ sessionKey: "s", runId: "r1", activeModel: { modelRef: "example/main-model" }, agentId: "main" });
  h1.messages = [{ role: "user", content: "do the thing" }];
  const r1 = await tool1.execute("call-1", {}, undefined);
  assert.equal(r1.details.state, "advised");
  assert.equal(h1.calls.subagent.length, 1);
  assert.ok(!Object.hasOwn(h1.calls.subagent[0], "thinking"), "fallback must not carry thinking when unset");

  const h2 = makeHost({ ...RANKED, reviewReasoning: "high" });
  h2.start();
  h2.runtime.llm.complete = async (req) => { h2.calls.llm.push(req); throw new Error("unsupported reasoning value"); };
  const tool2 = h2.toolFactory({ sessionKey: "s", runId: "r1", activeModel: { modelRef: "example/main-model" }, agentId: "main" });
  h2.messages = [{ role: "user", content: "do the thing" }];
  await tool2.execute("call-1", {}, undefined);
  assert.equal(h2.calls.subagent[0].thinking, "high");
});

// ---- fake Claude CLI (spawned, records argv/env/stdin; contains no host paths) ----

const HELP_TEXT = [
  "Usage: claude [options] [prompt]",
  "  --tools <tools...>          Comma-separated list of tools, empty for none",
  "  --strict-mcp-config         Only use MCP servers specified in --mcp-config",
  "  --no-session-persistence    Disable session persistence",
  "  --setting-sources <sources> Comma-separated list of setting sources to load",
  "  --mcp-config <configs...>   Load MCP servers from JSON strings",
  "",
].join("\n");

const recorder = (logPath, body) =>
  `#!/usr/bin/env node
import fs from "node:fs";
const LOG = ${JSON.stringify(logPath)};
const argv = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { stdin += d; });
process.stdin.on("end", () => {
  const env = Object.keys(process.env).filter((k) => ["PATH", "HOME", "LANG", "ANTHROPIC_API_KEY", "OPENCLAW_TEST_SECRET", "OPENCLAW_GATEWAY_TOKEN", "ANTHROPIC_AUTH_TOKEN"].includes(k));
  fs.appendFileSync(LOG, JSON.stringify({ argv, env, stdinLen: stdin.length, stdinHead: stdin.slice(0, 120) }) + "\\n");
${body}
});
`;

const FULL_BODY = `
if (argv[0] === "--help") process.stdout.write(${JSON.stringify(HELP_TEXT)});
else if (argv[0] === "--version") process.stdout.write("9.9.0 (fake)\\n");
else process.stdout.write("ADVICE\\nTrust the transcript evidence.\\n");
`;

const MISSING_FLAG_BODY = `
if (argv[0] === "--help") process.stdout.write("Usage: claude\\n  --tools <tools...> tools\\n  --bare minimal\\n");
else { process.stderr.write("error: unrecognized option --strict-mcp-config\\n"); process.exitCode = 2; }
`;

const SLEEP_BODY = `
if (argv[0] === "--help") process.stdout.write(${JSON.stringify(HELP_TEXT)});
else setTimeout(() => { process.stdout.write("ADVICE\\ntoo late\\n"); }, 10000);
`;

async function writeFake(dir, name, body) {
  const bin = path.join(dir, name);
  await writeFile(bin, recorder(path.join(dir, "calls.jsonl"), body));
  await chmod(bin, 0o755);
  return bin;
}

async function readLog(dir) {
  try {
    return (await readFile(path.join(dir, "calls.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

test("claudeBin propagates; hardened argv, env allowlist, and transcript-on-stdin are recorded", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  process.env.OPENCLAW_TEST_SECRET = "canary-secret";
  try {
    const bin = await writeFake(dir, "claude-full", FULL_BODY);
    const { h, res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 }, claudeBin: bin });
    assert.equal(res.details.state, "advised", JSON.stringify(res.details));
    assert.equal(res.details.model, "claude-cli");
    const calls = await readLog(dir);
    assert.equal(calls.length, 2, "preflight --help + one consult");
    assert.deepEqual(calls[0].argv, ["--help"]);
    assert.deepEqual(calls[1].argv, ["-p", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", "", "--mcp-config", '{"mcpServers":{}}']);
    assert.ok(calls[1].stdinHead.includes("You are an advisor reading this conversation"), calls[1].stdinHead);
    assert.ok(calls[1].stdinLen > 100, "transcript must reach stdin");
    assert.ok(calls[1].env.includes("PATH"), "child needs PATH");
    for (const c of calls) {
      assert.ok(!c.env.includes("OPENCLAW_TEST_SECRET"), "gateway secret must not reach the child");
      assert.ok(!c.env.includes("OPENCLAW_GATEWAY_TOKEN"));
      assert.ok(!c.env.includes("ANTHROPIC_AUTH_TOKEN"));
      assert.ok(!c.argv.includes("-c") && !c.argv.includes("-l"), "no shell invocation");
    }
  } finally {
    delete process.env.OPENCLAW_TEST_SECRET;
    await rm(dir, { recursive: true, force: true });
  }
});

test("default claudeBin resolves to bare claude on PATH", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  const savedPath = process.env.PATH;
  try {
    await writeFake(dir, "claude", FULL_BODY);
    process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
    const { h, res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 } });
    assert.equal(res.details.state, "advised");
    const calls = await readLog(dir);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].argv[0], "-p");
  } finally {
    process.env.PATH = savedPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test("fail closed: help missing a required flag blocks the transcript", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  try {
    const bin = await writeFake(dir, "claude-bad", MISSING_FLAG_BODY);
    const { res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 }, claudeBin: bin });
    assert.equal(res.details.state, "unavailable");
    assert.equal(res.details.error, "claude_cli_missing");
    const calls = await readLog(dir);
    assert.equal(calls.length, 1, "capability probe only; no transcript-bearing run");
    assert.deepEqual(calls[0].argv, ["--help"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fail closed: missing executable yields claude_cli_missing with no transcript", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  try {
    const { h, res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 }, claudeBin: path.join(dir, "no-such-claude") });
    assert.equal(res.details.error, "claude_cli_missing");
    assert.equal((await readLog(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fail closed: relative claudeBin is rejected before spawn", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  try {
    const { res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 }, claudeBin: "some/relative/claude" });
    assert.equal(res.details.error, "claude_cli_missing");
    assert.equal((await readLog(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tool timeout bounds the claude run; no transcript-less hangs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aext-test-"));
  try {
    const bin = await writeFake(dir, "claude-sleep", SLEEP_BODY);
    const t0 = Date.now();
    const { res } = await consultOnce({ ...RANKED, advisorModels: ["claude-cli"], modelRanks: { "example/main-model": 10, "claude-cli": 40 }, claudeBin: bin, toolTimeoutMs: 1000 });
    const elapsed = Date.now() - t0;
    assert.equal(res.details.state, "unavailable");
    assert.equal(res.details.error, "timeout");
    assert.ok(elapsed < 4000, `expected ~1s budget, got ${elapsed}ms`);
    const calls = await readLog(dir);
    assert.equal(calls.length, 2, "preflight + one bounded attempt");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config: legacy logSessionKey accepted with deprecation warn; code defaults match schema defaults", () => {
  const h1 = makeHost({ logSessionKey: "agent:main:<channel>:direct:<id>", selftest: false });
  h1.start();
  assert.ok(h1.logs.warn.some((m) => m.includes("logSessionKey is deprecated")), JSON.stringify(h1.logs.warn));

  const h2 = makeHost({ selftest: false });
  h2.start();
  const bare = h2.logs.info.find((m) => m.includes("started mode="));
  assert.ok(bare.includes("mode=both"), bare);
  assert.ok(bare.includes("everyMinutes=30"), bare);
  assert.ok(bare.includes("toolTimeoutMs=75000"), bare);
  assert.ok(bare.includes("maxCallsPerRun=5"), bare);
  assert.ok(bare.includes("excludes=1"), bare);
  assert.ok(h2.logs.warn.some((m) => m.includes("watchdog inert")), "empty default reviewModel keeps the watchdog inert");

  const h3 = makeHost({ selftest: false, mode: "both", everyMinutes: 30, everyToolCalls: 0, sessionKeys: [], defaultOn: false, excludePatterns: [":group:"], toolTimeoutMs: 75000, maxCallsPerRun: 5 });
  h3.start();
  const explicit = h3.logs.info.find((m) => m.includes("started mode="));
  assert.equal(explicit, bare, "defaults are identical with and without schema defaults applied");
});

test("ignoreAgents: by agent id or bot account, no reviews and no consult tool", () => {
  const h = makeHost({ ...RANKED, defaultOn: true, ignoreAgents: ["Trading"] });
  const tracked = [];
  h.runContext.setRunContext = (r) => tracked.push(r.value.sessionKey);
  const seen = (sessionKey) => {
    h.hooks.before_agent_reply({}, { sessionKey, runId: "r", trigger: "user" });
    const tool = h.toolFactory({ sessionKey, runId: "r", activeModel: { modelRef: "example/main-model" }, agentId: "main" });
    return [tracked.includes(sessionKey), tool !== null];
  };
  assert.deepEqual(seen("agent:trading:main"), [false, false]);
  assert.deepEqual(seen("agent:main:telegram:trading:direct:1"), [false, false]);
  assert.deepEqual(seen("agent:main:telegram:direct:1"), [true, true]);
  assert.deepEqual(seen("agent:other:imessage:direct:1"), [true, true]);
  assert.deepEqual(seen("agent:main:trading-notes"), [true, true]);
});

const DEFAULTS = { advisorModels: ["example/advisor"], modelRanks: { "example/main-model": 10, "example/advisor": 20 } };
const GROUP = "agent:main:telegram:group:1";
const toolFor = (h, sessionKey) => h.toolFactory({ sessionKey, runId: "r", activeModel: { modelRef: "example/main-model" }, agentId: "main" });

test("consult_advisor honours excludePatterns and ignoreAgents, and stays in normal sessions by default", () => {
  const h = makeHost({ ...DEFAULTS });
  assert.equal(toolFor(h, GROUP), null);
  assert.ok(toolFor(h, "agent:main:telegram:direct:1"));
  assert.equal(toolFor(makeHost({ ...DEFAULTS, ignoreAgents: ["trading"] }), "agent:trading:main"), null);
  assert.ok(toolFor(makeHost({ ...DEFAULTS, excludePatterns: [] }), GROUP));
});

test("consult execute re-checks exclusions after a config reload: no transcript read, no provider call", async () => {
  const config = { ...DEFAULTS, excludePatterns: [] };
  const h = makeHost(config);
  const tool = toolFor(h, GROUP);
  config.excludePatterns = [":group:"];
  h.messages = [{ role: "user", content: "do the thing" }];
  const res = await tool.execute("call-1", {}, undefined);
  assert.equal(res.details.error, "session_excluded");
  assert.equal(h.calls.messages.length, 0);
  assert.equal(h.calls.llm.length, 0);
});

// gateway.roles set: the background read returns [] without an error, so reviews use the running turn's messages.
const REVIEW = { mode: "both", everyToolCalls: 1, everyMinutes: 0, sessionKeys: ["s1"], reviewModel: "example/reviewer", selftest: false };
const toolResult = (text) => ({ role: "toolResult", toolCallId: "t1", toolName: "exec", content: [{ type: "text", text }] });
function runningTurn(config, sessionKey = "s1") {
  const h = makeHost(config);
  h.start();
  const write = (message) => h.hooks.before_message_write({ message }, { sessionKey });
  h.hooks.llm_input({ prompt: "context\n\nfix the build", historyMessages: [{ role: "user", content: "earlier question" }] }, { sessionKey, runId: "r1" });
  h.events.handle(RUN_START, CTX);
  h.events.handle(TOOL_EVENT("start", "t1"), CTX);
  assert.equal(write({ role: "user", content: "fix the build" }), undefined, "the hook must not rewrite messages");
  write({ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "exec", arguments: { command: "make" } }] });
  write(toolResult("build failed"));
  h.events.handle(TOOL_EVENT("result", "t1"), CTX);
  return h;
}
const sent = (h) => JSON.stringify(h.calls.llm.map((c) => c.messages));

test("empty background read: the review uses the running turn's messages, prompt once", async () => {
  const h = runningTurn(REVIEW);
  await h.scheduler.queue[0].run();
  assert.equal(h.calls.llm.length, 1);
  for (const text of ["earlier question", "fix the build", "build failed"]) assert.equal(sent(h).split(text).length, 2, text);
});

test("readable stored chat still wins over the running turn's copy", async () => {
  const h = runningTurn(REVIEW);
  h.messages = [{ role: "user", content: "stored chat" }];
  await h.scheduler.queue[0].run();
  assert.ok(sent(h).includes("stored chat"));
  assert.ok(!sent(h).includes("build failed"));
});

test("the running turn's copy is dropped at run end and never kept for excluded sessions", async () => {
  const ended = runningTurn(REVIEW);
  ended.events.handle({ stream: "lifecycle", runId: "r1", data: { phase: "end" } }, CTX);
  const excluded = runningTurn({ ...REVIEW, excludePatterns: ["s1"] });
  for (const h of [ended, excluded]) {
    for (const job of h.scheduler.queue) await job.run();
    assert.equal(h.calls.llm.length, 0);
  }
});
