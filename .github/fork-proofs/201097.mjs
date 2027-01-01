import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { zstdDecompressSync, gunzipSync } from "node:zlib";
const root = process.env.HOME,
  source = process.cwd();
const write = (p, v) => fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
const dir = (p) => (fs.mkdirSync(p, { recursive: true, mode: 0o700 }), p);
const version = "2.1.358";
if (process.argv[2] !== "--offline") {
  assert.equal(process.platform, "linux");
  assert.ok(root.startsWith("/home/runner/") && root.endsWith("/home"));
  const archive = await fetch(
    "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-" +
      version +
      ".tgz",
  );
  assert.equal(archive.status, 200);
  const bytes = Buffer.from(await archive.arrayBuffer());
  assert.equal(
    createHash("sha512").update(bytes).digest("base64"),
    "hJzq7K+oWwLZAe6VlpCAvk2WE3ZQKybzSveBE3a+9VD5ICQHkoc+J5wu1aiabJuTafMImHES9i9CQYI6LfF1KA==",
  );
  execFileSync("tar", ["-xz", "-C", root], { input: bytes });
  execFileSync(
    "sudo",
    [
      "-n",
      "unshare",
      "--net",
      "--",
      "/bin/bash",
      "-ceu",
      'ip link set lo up; exec setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs /usr/bin/env -i HOME="$3" PATH="$4" CI=true "$5" "$6" --offline',
      "loopback",
      String(process.getuid()),
      String(process.getgid()),
      root,
      process.env.PATH,
      process.execPath,
      process.argv[1],
    ],
    { stdio: "inherit" },
  );
  process.exit(0);
}
assert.notEqual(process.getuid(), 0);
assert.deepEqual(
  fs
    .readdirSync("/sys/class/net")
    .filter(
      (n) =>
        n !== "lo" &&
        fs.existsSync("/proc/net/dev") &&
        fs.readFileSync("/proc/net/dev", "utf8").includes(n + ":"),
    ),
  [],
);
const real = fs
  .readdirSync(root + "/package", { recursive: true })
  .map((p) => root + "/package/" + p)
  .find((p) => fs.statSync(p).isFile() && fs.statSync(p).size > 50000000);
assert.ok(real);
fs.chmodSync(real, 0o700);
const claudeVersion = execFileSync(real, ["--version"], { encoding: "utf8" }).trim();
assert.ok(claudeVersion.includes(version));
console.log({ claudeVersion });
function eventStream(res, list) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(list.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
}
function claudeResponse(req, res, tool) {
  const content = tool
    ? {
        type: "tool_use",
        id: "toolu_" + randomUUID().replaceAll("-", ""),
        name: "mcp__openclaw__sessions_spawn",
        input: tool,
      }
    : { type: "text", text: "Done" };
  const message = {
    type: "message",
    id: "msg_" + randomUUID(),
    role: "assistant",
    model: req.model,
    content: [],
    usage: { input_tokens: 5, output_tokens: 1 },
    stop_reason: null,
  };
  const delta = { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null };
  if (!req.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...message, ...delta, content: [content] }));
    return;
  }
  eventStream(res, [
    { type: "message_start", message },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool ? { ...content, input: {} } : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(content.input) }
        : { type: "text_delta", text: "Done" },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}
function plugin(api) {
  api.registerService({
    id: "proof-ingress",
    start({ config }) {
      const root = process.env.PROOF_DIR;
      const send = async () => {
        const { sender, tag } = JSON.parse(fs.readFileSync(root + "/request", "utf8"));
        fs.unlinkSync(root + "/request");
        const cfg = config;
        const body = "Please check the workspace. " + tag;
        const ctx = {
          Body: body,
          BodyForAgent: body,
          RawBody: body,
          CommandBody: body,
          SenderId: sender,
          SenderName: sender,
          From: "telegram:group:-100001",
          To: "telegram:-100001",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "group",
          GroupSubject: "Example",
          SessionKey: "agent:main:telegram:group:-100001",
          MessageSid: tag,
          WasMentioned: true,
          CommandAuthorized: true,
          Timestamp: Date.now(),
        };
        const deliver = async (payload) => {
          if (!payload.isError && payload.text?.includes("Done"))
            fs.writeFileSync(root + "/delivered", "1");
          if (payload.isError)
            fs.appendFileSync(root + "/error", String(payload.text).slice(0, 400));
        };
        await api.runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
          ctx,
          cfg,
          dispatcherOptions: {
            deliver,
            onError: (e) => fs.appendFileSync(root + "/error", String(e).slice(0, 400)),
          },
        });
      };
      fs.writeFileSync(root + "/registered", "1");
      const timer = setInterval(() => {
        if (!fs.existsSync(root + "/request")) return;
        clearInterval(timer);
        send()
          .catch((e) => fs.appendFileSync(root + "/error", String(e).slice(0, 400)))
          .finally(() => fs.writeFileSync(root + "/finished", "1"));
      }, 250);
      timer.unref();
    },
  });
}
const kind = "metadata-list";
const home = dir(root + "/" + kind),
  bin = dir(home + "/bin"),
  workspace = dir(home + "/workspace");
const pluginDir = dir(home + "/ingress"),
  state = dir(home + "/state");
const tag = "proof-" + kind,
  childTag = "child-" + randomUUID();
const label = "hidden-" + randomUUID().slice(0, 8);
const requester = "agent:main:telegram:group:-100001";
const faults = [];
// The requester releases requesterTurnRunId on settlement. Keep the actual
// turn live until the authenticated read has been compared with SQLite.
const liveRead = Promise.withResolvers();
let sent = false,
  accepted = false,
  parentPid,
  childPid;
const server = http.createServer(async (q, r) => {
  try {
    let body = [];
    for await (const part of q) body.push(part);
    const url = new URL(q.url, "http://localhost").pathname;
    if (q.method !== "POST" || !url.endsWith("/messages")) {
      r.writeHead(404);
      r.end("{}");
      return;
    }
    let data = Buffer.concat(body);
    if (q.headers["content-encoding"] === "zstd") data = zstdDecompressSync(data);
    if (q.headers["content-encoding"] === "gzip") data = gunzipSync(data);
    const req = JSON.parse(data);
    const text = JSON.stringify(req.messages ?? req.input ?? []);
    const tools = (req.tools ?? []).flatMap((t) => [t.name, ...(t.tools ?? []).map((k) => k.name)]);
    const marker = text.includes(tag);
    let tool;
    const pid = url.match(/^\/client-(\d+)\//)?.[1];
    if (marker && pid && !parentPid) parentPid = pid;
    if (text.includes(childTag) && !marker) childPid = pid;
    if (marker) {
      const responses = (req.messages ?? [])
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((x) => x.type === "tool_result");
      const result = JSON.stringify(responses.at(-1) ?? {});
      if (!sent && tools.includes("mcp__openclaw__sessions_spawn")) {
        sent = true;
        tool = { task: childTag, label };
      } else if (sent && result.includes("accepted")) {
        accepted = true;
        await liveRead.promise;
      }
    }
    claudeResponse(req, r, tool);
  } catch (e) {
    faults.push(e.name);
    r.writeHead(500);
    r.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + server.address().port;
const port = server.address().port + 1;
const launcher = bin + "/claude";
write(
  launcher,
  [
    "#!/bin/sh",
    "export ANTHROPIC_BASE_URL=" +
      base +
      "/client-$$ ANTHROPIC_API_KEY=fixture CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ENABLE_TOOL_SEARCH=false",
    "exec " + real + ' "$@"',
  ].join("\n") + "\n",
);
fs.chmodSync(launcher, 0o700);
write(
  pluginDir + "/index.mjs",
  'import fs from "node:fs"; export default {id:"proof-ingress",name:"Proof ingress",description:"Synthetic group turn",register:' +
    plugin.toString() +
    "};",
);
write(pluginDir + "/openclaw.plugin.json", {
  id: "proof-ingress",
  name: "Proof ingress",
  activation: { onStartup: true },
  configSchema: { type: "object", properties: {}, additionalProperties: false },
});
write(pluginDir + "/package.json", {
  name: "proof-ingress",
  type: "module",
  version: "1.0.0",
  openclaw: { extensions: ["./index.mjs"] },
});
const config = {
  gateway: {
    mode: "local",
    port,
    bind: "loopback",
    auth: { mode: "token", token: randomUUID() },
    controlUi: { enabled: false },
    tools: { allow: ["sessions_spawn", "subagents"] },
  },
  agents: {
    defaults: {
      workspace,
      skipBootstrap: true,
      timeoutSeconds: 125,
      thinkingDefault: "off",
      model: { primary: "claude-cli/claude-sonnet-4-6" },
      sandbox: { mode: "off" },
      subagents: { maxSpawnDepth: 1 },
    },
    entries: { main: { workspace } },
  },
  tools: {
    toolSearch: { enabled: false },
    toolsBySender: {
      "id:reader": { deny: ["web_fetch"] },
    },
  },
  plugins: {
    allow: ["proof-ingress", "anthropic"],
    slots: { memory: "none" },
    load: { paths: [pluginDir] },
    entries: {
      "proof-ingress": { enabled: true },
      anthropic: { enabled: true },
    },
  },
};
write(state + "/openclaw.json", config);
const env = {
  HOME: home,
  PATH: bin + ":" + process.env.PATH,
  PROOF_DIR: home,
  OPENCLAW_HOME: home,
  OPENCLAW_CONFIG_PATH: state + "/openclaw.json",
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_GATEWAY_TOKEN: config.gateway.auth.token,
  OPENCLAW_NO_RESPAWN: "1",
  OPENCLAW_DISABLE_RESPAWN: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_UPDATE_CHECK: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
  OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS: "1",
  NO_COLOR: "1",
  CI: "1",
  ANTHROPIC_API_KEY: "fixture",
  CLAUDE_CONFIG_DIR: dir(home + "/claude"),
};
function persisted() {
  const db = new DatabaseSync(state + "/state/openclaw.sqlite", { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT run_id, child_session_key, requester_session_key, requester_store_path, payload_json FROM subagent_runs",
      )
      .all();
    assert.equal(rows.length, 1);
    const row = rows[0];
    const payload = JSON.parse(row.payload_json);
    const run = payload.parentCompletion ?? payload;
    assert.ok(
      row.requester_session_key === requester &&
        row.requester_store_path &&
        row.child_session_key !== requester,
      "requester identity",
    );
    assert.ok(
      run.requesterAgentId === "main" && run.runId === row.run_id && run.generation >= 1,
      "persisted parent turn",
    );
    assert.ok(
      row.payload_json.includes(childTag) && row.payload_json.includes(label),
      "persisted task and label",
    );
    return run;
  } finally {
    db.close();
  }
}
async function inspect(runId, overrides = {}, sessionKey = requester) {
  const res = await fetch("http://127.0.0.1:" + port + "/tools/invoke", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + config.gateway.auth.token,
    },
    body: JSON.stringify({
      tool: "subagents",
      sessionKey,
      args: { action: "list", metadataOnly: true, runId, ...overrides },
    }),
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(
    ![tag, childTag, label, home, "Done"].some((x) => text.includes(x)),
    "hidden task, label, paths and transcript",
  );
  const { ok, result } = JSON.parse(text);
  assert.ok(ok && result.content.length === 1 && result.content[0].type === "text");
  assert.deepEqual(JSON.parse(result.content[0].text), result.details);
  return result.details;
}
function only(record, allowed) {
  if (record !== undefined)
    assert.ok(
      Object.keys(record).every((key) => allowed.includes(key)),
      "unexpected metadata field",
    );
}
async function verify(stored) {
  const { runId, generation, requesterTurnRunId } = stored;
  const hit = await inspect(runId);
  only(hit, ["status", "action", "run"]);
  assert.equal(hit.action, "list");
  assert.equal(hit.status, "ok");
  const run = hit.run;
  only(run, ["runId", "generation", "requesterTurnRunId", "delivery", "wake"]);
  assert.ok(
    run.runId === runId &&
      run.generation === generation &&
      run.requesterTurnRunId === requesterTurnRunId,
    "requester metadata matches SQLite",
  );
  const { wake, delivery } = run;
  only(wake, ["requesterRunId", "rearmGeneration", "batchRunIds"]);
  only(delivery, ["status", "requesterDelivery", "requesterVisibleFinal"]);
  only(delivery?.requesterDelivery, ["state"]);
  only(delivery?.requesterVisibleFinal, ["requesterTurnRunId", "batchRunIds"]);
  for (const batch of [wake?.batchRunIds, delivery?.requesterVisibleFinal?.batchRunIds])
    if (batch !== undefined) assert.deepEqual(batch, [runId]);
  const matching = await inspect(runId, { expectedGeneration: generation });
  assert.ok(matching.status === "ok" && matching.run.requesterTurnRunId === requesterTurnRunId);
  const denied = { action: "list", status: "unavailable" };
  assert.deepEqual(await inspect(randomUUID()), denied);
  assert.deepEqual(await inspect(runId, { expectedGeneration: generation + 1 }), denied);
  assert.deepEqual(
    await inspect(runId, { expectedRearmGeneration: (wake?.rearmGeneration ?? 0) + 100 }),
    denied,
  );
  assert.deepEqual(await inspect(runId, {}, "agent:main:telegram:group:-100002"), denied);
  console.log({
    requesterTurnMatches: true,
    requesterTurnPresent: !!requesterTurnRunId,
    hiddenTextAbsent: true,
    deniedControls: 4,
    delivery: delivery?.status,
    wake: !!wake,
  });
}
let original;
async function boot(reopen) {
  fs.rmSync(home + "/registered", { force: true });
  const g = spawn(
    process.execPath,
    ["dist/index.js", "gateway", "--port", String(port), "--bind", "loopback"],
    { cwd: source, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const closed = new Promise((ok) => g.once("close", ok));
  for (const stream of [g.stdout, g.stderr]) stream.resume();
  async function until(predicate, seconds) {
    for (let i = 0; i < seconds * 4; i++) {
      if (g.exitCode !== null || g.signalCode) throw Error("gateway exited");
      if (await predicate()) return;
      await wait(250);
    }
    throw Error("deadline");
  }
  try {
    await until(
      async () =>
        fs.existsSync(home + "/registered") &&
        (await fetch("http://127.0.0.1:" + port + "/health")
          .then((r) => r.ok)
          .catch(() => false)),
      85,
    );
    console.log({ gatewayReady: true, reopen });
    if (!reopen) {
      write(home + "/request", { sender: "reader", tag });
      await until(() => accepted || fs.existsSync(home + "/finished"), 160);
      console.log({ sent, accepted });
      assert.ok(sent && accepted, "native sessions_spawn accepted");
      original = persisted();
      assert.ok(original.requesterTurnRunId, "live requester turn persisted");
      await verify(original);
      liveRead.resolve();
      await until(() => fs.existsSync(home + "/finished"), 160);
      if (accepted && !childPid) await until(() => childPid, 50);
      const delivered = fs.existsSync(home + "/delivered");
      const failed = fs.existsSync(home + "/error");
      const distinctChild = !!childPid && !!parentPid && parentPid !== childPid;
      console.log({ sent, accepted, delivered, failed, distinctChild });
      assert.ok(sent && accepted && delivered && !failed && distinctChild);
      await until(() => persisted().execution.status === "terminal", 60);
    }
    const stored = persisted();
    assert.ok(
      original.runId === stored.runId &&
        (!stored.requesterTurnRunId || original.requesterTurnRunId === stored.requesterTurnRunId) &&
        original.generation === stored.generation,
    );
    if (reopen) await verify(stored);
    assert.equal(faults.length, 0);
  } finally {
    liveRead.resolve();
    try {
      process.kill(-g.pid, "SIGTERM");
    } catch {}
    await Promise.race([closed, wait(12000, undefined, { ref: false })]);
    try {
      process.kill(-g.pid, "SIGKILL");
    } catch {}
  }
  assert.ok(g.exitCode !== null);
}
try {
  await boot(false);
  await boot(true);
  console.log("PASS: native subagents list metadata before and after Gateway restart");
} finally {
  server.closeAllConnections();
  server.close();
}
