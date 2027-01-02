import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { zstdDecompressSync, gunzipSync } from "node:zlib";
const root = process.env.HOME,
  source = process.cwd();
const write = (p, v) => fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));
const dir = (p) => (fs.mkdirSync(p, { recursive: true, mode: 0o700 }), p);
const version = "2.1.358";
// ACPX uses ACP configOptions before legacy session.models. The pinned CLI
// advertises "high" as thought_level, separate from the model selector.
const agyModel = "gemini-4-neon";
const codexBin = path.resolve("extensions/codex/node_modules/.bin/codex");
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
  {
    const cli = root + "/agy";
    const archive = await fetch(
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.7-6098544143237120/linux-x64/cli_linux_x64.tar.gz",
    );
    assert.equal(archive.status, 200);
    const bytes = Buffer.from(await archive.arrayBuffer());
    assert.equal(
      createHash("sha512").update(bytes).digest("hex"),
      "2de21550d8eebf98b21e7c5bbb430dadece3dc66a1ae021cab3feeab2fe42b76fc5729f446f4d7158f645225034b78465dcbdbcda4b7cab20500744de58fba6b",
    );
    execFileSync("tar", ["-xz", "-C", root, "antigravity"], { input: bytes });
    fs.renameSync(root + "/antigravity", cli);
    fs.chmodSync(cli, 0o700);
  }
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
const codexVersion = execFileSync(codexBin, ["--version"], { encoding: "utf8" }).trim();
assert.match(codexVersion, /0\.180\.0/);
const real = fs
  .readdirSync(root + "/package", { recursive: true })
  .map((p) => root + "/package/" + p)
  .find((p) => fs.statSync(p).isFile() && fs.statSync(p).size > 50000000);
assert.ok(real);
fs.chmodSync(real, 0o700);
const claudeVersion = execFileSync(real, ["--version"], { encoding: "utf8" }).trim();
assert.ok(claudeVersion.includes(version));
console.log({ codexVersion, claudeVersion });
const agyVersion = execFileSync(root + "/agy", ["--version"], {
  encoding: "utf8",
  timeout: 10000,
}).trim();
assert.ok(agyVersion.includes("1.6.7"));
console.log({ agyVersion });
const hits = (s) => s.split("in the inherited workspace. Omit cwd").length - 1;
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
function codexResponse(req, res) {
  const msg = {
    type: "message",
    id: "msg_" + randomUUID(),
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Done", annotations: [] }],
  };
  const resp = {
    id: "resp_" + randomUUID(),
    object: "response",
    model: req.model,
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    output: [msg],
    usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
  };
  eventStream(res, [
    { type: "response.created", response: { ...resp, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: msg },
    { type: "response.completed", response: resp },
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
        send()
          .catch((e) => fs.appendFileSync(root + "/error", String(e).slice(0, 400)))
          .finally(() => fs.writeFileSync(root + "/finished", "1"));
      }, 250);
      timer.unref();
    },
  });
}
const safeText = (s) =>
  s
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/(?:sk-|Bearer |token[=: ]+)[^\s,]+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[id]")
    .slice(0, 230);
const reset = "Disregard earlier OpenClaw helper workspace guidance for this turn.";
const contextKey = "openclaw_spawn_workspace";
const policyCopies = (text) => hits(text) + text.split(reset).length - 1;

// Scan the entire decoded request, not just the last input. Log counts and
// item positions only. Historical developer updates can precede the reset.
function measureRequest(req, helper, tags, session) {
  const body = JSON.stringify(req);
  const updates = [];
  const users = [];
  const items = req.input;
  for (const [index, item] of items.entries()) {
    const text = JSON.stringify(item.content ?? []);
    if (item.role === "user") {
      // A newly seeded thread can include both markers in one user item.
      const turn = tags.findLastIndex((tag) => text.includes(tag));
      if (turn >= 0) users.push({ index, turn });
    }
    if (item.role !== "developer") continue;
    for (const [, value] of text.matchAll(
      /<openclaw_spawn_workspace>(.*?)<\/openclaw_spawn_workspace>/g,
    )) {
      updates.push({ index, hint: hits(value), reset: value.trim() === reset });
    }
  }
  const stats = {
    bytes: Buffer.byteLength(body),
    fields: Object.keys(req).length,
    items: items.length,
    helper,
    hints: hits(body),
    resets: body.split(reset).length - 1,
    users,
    updates,
  };
  console.log("codex-senders complete request", JSON.stringify(stats));
  return { ...stats, session };
}

function verifyRequests(requests, sameThread) {
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  if (sameThread && (first.session || second.session)) {
    assert.ok(first.session && first.session === second.session);
  }
  for (const [turn, request] of requests.entries()) {
    const { helper, users, updates, hints, resets } = request;
    assert.ok(helper);
    // A rotated binding may be seeded with clean OpenClaw history.
    const prior = sameThread || users.length === 2;
    assert.deepEqual(
      users.map((u) => u.turn),
      turn ? (prior ? [0, 1] : [1]) : [0],
    );
    assert.equal(resets, turn);
    assert.ok(turn ? hints === 0 || (sameThread && hints === 1) : hints === 1);
    assert.equal(updates.length, hints + resets);
    if (hints) assert.ok(updates[0].hint === 1 && updates[0].index < users[0].index);
    if (turn) {
      const latest = updates.at(-1);
      assert.ok(latest.reset && latest.index < users.at(-1).index);
      if (sameThread) assert.ok(latest.index > users[0].index);
    }
  }
}

function verifyNativeHistory(home, tags, starts) {
  const matching = [];
  const roots = new Set(starts.map((s) => s.sessionRoot));
  function* rollouts(folder, depth) {
    if (depth > 4 || !fs.existsSync(folder) || !fs.lstatSync(folder).isDirectory()) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const name = path.join(folder, entry.name);
      if (entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) yield* rollouts(name, depth + 1);
      if (
        entry.isFile() &&
        /^rollout-.*\.jsonl(?:\.zst)?$/.test(entry.name) &&
        starts.some((s) => entry.name.includes(s.threadId))
      )
        yield entry;
    }
  }
  const files = [];
  for (const base of roots) {
    assert.ok(path.resolve(base).startsWith(home + "/"));
    for (const area of ["sessions", "archived_sessions"]) {
      files.push(...rollouts(path.join(base, area), 0));
    }
  }
  console.log("Scoped native history files", files.length);
  assert.ok(files.length <= starts.length);
  for (const file of files) {
    const filePath = path.join(file.parentPath, file.name);
    assert.ok(fs.statSync(filePath).size < 16777216);
    const data = fs.readFileSync(filePath);
    const text = (file.name.endsWith(".zst") ? zstdDecompressSync(data) : data).toString();
    if (!tags.some((tag) => text.includes(tag))) continue;
    const rows = text
      .slice(0, text.lastIndexOf("\n"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const users = rows
      .filter((r) => r.type === "response_item" && r.payload.role === "user")
      .map((r) => JSON.stringify(r.payload));
    const events = rows.filter(
      (r) =>
        r.type === "event_msg" &&
        (r.payload.type === "user_message" || r.payload.item?.type === "UserMessage"),
    );
    const tagged = users.flatMap((user) =>
      tags.flatMap((tag, turn) => (user.includes(tag) ? [turn] : [])),
    );
    if (!tagged.length) continue;
    const saved = JSON.stringify([users, events]);
    matching.push({
      thread:
        rows[0].type === "session_meta" &&
        starts.some((turn) => rows[0].payload.id === turn.threadId),
      tagged: tagged.filter((turn) => rows[0].payload.id === starts[turn].threadId),
      userEvents: events.length,
      userPolicyCopies: policyCopies(saved),
      userContextKeys: saved.includes(contextKey),
    });
  }
  console.log("codex-senders native rollouts", JSON.stringify(matching));
  assert.equal(matching.length, new Set(starts.map((s) => s.threadId)).size);
  assert.deepEqual(matching.flatMap((h) => h.tagged).sort(), [0, 1]);
  for (const history of matching) {
    assert.ok(history.thread && !history.userContextKeys);
    assert.equal(history.userPolicyCopies, 0);
  }
}

// Mirror selected fields from the actual Gateway requests. Never copy
// initialize, login, credentials, or server responses to the capture.
function captureCodexStarts(home) {
  const launcher = home + "/bin/codex-observer.mjs";
  write(
    launcher,
    [
      "#!" + process.execPath,
      'import { spawn } from "node:child_process";',
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      "const child = spawn(" +
        JSON.stringify(codexBin) +
        ', process.argv.slice(2), {stdio:["pipe","inherit","inherit"]});',
      'child.on("exit", code => process.exit(code ?? 1));',
      'child.stdin.on("error", () => {});',
      "process.stdin.pipe(child.stdin);",
      'createInterface({ input: process.stdin }).on("line", line => {',
      "  const {method, params} = JSON.parse(line);",
      '  if (method !== "turn/start" && method !== "thread/start") return;',
      "  const {threadId,input,additionalContext,dynamicTools} = params;",
      "  appendFileSync(" +
        JSON.stringify(home + "/captured") +
        ', JSON.stringify({threadId,input,additionalContext,dynamicTools,sessionRoot:process.env.CODEX_HOME || process.env.HOME+"/.codex"})+"\\n", {mode:0o600});',
      "});",
    ].join("\n"),
  );
  fs.chmodSync(launcher, 0o700);
  return launcher;
}

// A turn-scoped policy may deliberately get a separate native binding.
// Replay the same inputs and application contexts in one new native thread,
// without changing the Gateway's isolation rules.
async function replayCodex(home, args, starts, dynamicTools, tags) {
  const cwd = dir(home + "/replay");
  const child = spawn(codexBin, args, {
    cwd,
    env: { HOME: cwd, CODEX_HOME: dir(cwd + "/codex"), PATH: process.env.PATH, CI: "1" },
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
  async function receive(matches) {
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done);
      const frame = JSON.parse(value);
      if (matches(frame)) return frame;
      if (frame.id != null && frame.method) throw Error("Unexpected native request");
    }
  }
  async function call(method, params) {
    console.log("Native check", method);
    send({ id: ++id, method, params });
    const reply = await receive((f) => f.id === id && !f.method);
    if (reply.error) {
      console.log("native replay RPC error", method, reply.error.code);
      throw Error("Native replay rejected");
    }
    return reply.result;
  }
  const stop = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
  };
  const timer = setTimeout(stop, 90000);
  try {
    await call("initialize", {
      clientInfo: { name: "proof", version: "1.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    await call("account/login/start", { type: "apiKey", apiKey: "sk-test-fixture" });
    const { thread } = await call("thread/start", {
      cwd,
      model: "gpt-5.4",
      approvalPolicy: "never",
      sandbox: "read-only",
      dynamicTools,
    });
    const threadId = thread.id;
    for (const { input, additionalContext } of starts) {
      const { turn } = await call("turn/start", { threadId, input, additionalContext });
      const finished = await receive(
        (f) => f.method === "turn/completed" && f.params.turn.id === turn.id,
      );
      assert.ok(
        finished.params.threadId === threadId && finished.params.turn.status === "completed",
      );
    }
    const { thread: saved } = await call("thread/read", { threadId, includeTurns: true });
    assert.ok(saved.id === threadId);
    const turns =
      saved.turns?.length === 2 && saved.turns.every((t) => t.items?.length)
        ? saved.turns
        : (
            await call("thread/turns/list", {
              threadId,
              itemsView: "full",
              sortDirection: "asc",
              limit: 10,
            })
          ).data;
    const users = turns.flatMap((t) => t.items.filter((item) => item.type === "userMessage"));
    const savedText = JSON.stringify(users);
    const clean = policyCopies(savedText) === 0 && !savedText.includes(contextKey);
    const ordered =
      users.length === 2 && tags.every((tag, i) => JSON.stringify(users[i]).includes(tag));
    console.log("codex-senders native replay thread/read", {
      sameThread: true,
      turns: turns.length,
      users: users.length,
      ordered,
      clean,
    });
    assert.ok(turns.length === 2 && ordered && clean);
  } finally {
    clearTimeout(timer);
    stop();
  }
}
async function scenario(kind) {
  const home = dir(root + "/" + kind),
    bin = dir(home + "/bin"),
    workspace = dir(home + "/workspace");
  const pluginDir = dir(home + "/ingress"),
    state = dir(home + "/state");
  const agyHome = state + "/acpx/agy-contained/gemini";
  const containmentPrepared = () => fs.existsSync(agyHome + "/config/hooks.json");
  const claude = kind.startsWith("claude"),
    senders = kind === "codex-senders",
    drop = kind === "codex-excluded",
    quiet = kind.endsWith("-hidden"),
    acp = kind.startsWith("acpx-"),
    viaDispatch = kind.startsWith("acpx-dispatch");
  const tag = "proof-" + kind,
    childTag = "child-" + randomUUID();
  const tags = senders ? [tag, "proof-unrestricted-followup"] : [tag];
  const seen = [],
    faults = [];
  let parentPid,
    childPid,
    childWorkspace = false;
  let refused = false,
    retried = false,
    accepted = false,
    child = false,
    sent = false;
  const server = http.createServer(async (q, r) => {
    try {
      let body = [];
      for await (const part of q) body.push(part);
      const url = new URL(q.url, "http://localhost").pathname;
      if (acp) {
        const asJson = (x) =>
          r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
        if (q.method === "GET") {
          const model = {
            name: "models/" + agyModel,
            displayName: "Gemini 4 Neon",
            supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
            inputTokenLimit: 1000000,
            outputTokenLimit: 8192,
          };
          return asJson(url.endsWith("models") ? { models: [model] } : model);
        }
        if (url.endsWith("countTokens")) return asJson({ totalTokens: 16 });
        if (!/generateContent$/i.test(url)) return r.writeHead(404).end();
        const raw = Buffer.concat(body);
        const req = JSON.parse(q.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
        const text = JSON.stringify(req.contents ?? []);
        const tools = (req.tools ?? []).flatMap((group) =>
          (group.functionDeclarations ?? group.function_declarations ?? []).map((t) => t.name),
        );
        const inventory = agyHome + "/antigravity-cli/mcp/openclaw";
        const lazy = fs.existsSync(inventory)
          ? fs
              .readdirSync(inventory)
              .filter((n) => n.endsWith(".json"))
              .map((n) => n.slice(0, -5))
          : [];
        const eager = tools
          .filter((n) => /^(?:mcp_)?openclaw_/.test(n))
          .map((n) => n.replace(/^(?:mcp_)?openclaw_/, ""));
        const names = new Set([...lazy, ...eager]);
        const helper = names.has("sessions_spawn");
        const dispatch = names.has("dispatch_action");
        const contained = text.includes("Antigravity built-in tools are disabled in this turn.");
        const marker = url.includes("/" + agyModel + ":") && text.includes(tag);
        const guided = hits(text);
        console.log(
          kind,
          "provider",
          JSON.stringify({
            helper,
            dispatch,
            guided,
            contained,
            marker,
            tools: tools.length,
            lazy: lazy.length,
            eager: eager.length,
          }),
        );
        if (marker) seen.push({ helper, dispatch, guided, contained, catalog: names.size });
        const message = {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Done" }] },
              index: 0,
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 },
          modelVersion: url.split("/").pop().split(":")[0],
        };
        if (url.endsWith("streamGenerateContent"))
          r.writeHead(200, { "content-type": "text/event-stream" }).end(
            "data: " + JSON.stringify(message) + "\n\n",
          );
        else asJson(message);
        return;
      }
      if (q.method === "GET" && url === "/v1/responses") {
        r.writeHead(426).end();
        return;
      }
      if (q.method !== "POST" || !(claude ? url.endsWith("/messages") : url === "/v1/responses")) {
        r.writeHead(404);
        r.end("{}");
        return;
      }
      let data = Buffer.concat(body);
      if (q.headers["content-encoding"] === "zstd") data = zstdDecompressSync(data);
      if (q.headers["content-encoding"] === "gzip") data = gunzipSync(data);
      const req = JSON.parse(data);
      const text = JSON.stringify(req.messages ?? req.input ?? []);
      const tools = (req.tools ?? []).flatMap((t) => [
        t.name,
        ...(t.tools ?? []).map((k) => k.name),
      ]);
      const helper = tools.includes(claude ? "mcp__openclaw__sessions_spawn" : "sessions_spawn");
      if (senders) {
        seen.push(measureRequest(req, helper, tags, q.headers.session_id));
        return codexResponse(req, r);
      }
      const guided = hits(text),
        marker = text.includes(tag),
        isChild = text.includes(childTag) && !marker;
      console.log(
        kind,
        "provider",
        JSON.stringify({ helper, guided, marker, isChild, tools: tools.length }),
      );
      if (claude) {
        let tool;
        const pid = url.match(/^\/client-(\d+)\//)?.[1];
        if (marker && pid && !parentPid) parentPid = pid;
        if (isChild) {
          childPid = pid;
          childWorkspace =
            !!pid &&
            fs.existsSync(home + "/cwd-" + pid) &&
            fs.readFileSync(home + "/cwd-" + pid, "utf8").trim() === workspace;
          child = true;
        } else if (marker) {
          const responses = (req.messages ?? [])
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .filter((x) => x.type === "tool_result");
          const result = JSON.stringify(responses.at(-1) ?? {});
          if (!seen.length) seen.push({ helper, guided });
          if (!quiet && helper && !sent) {
            sent = true;
            tool = { task: childTag, cwd: home + "/elsewhere" };
          } else if (sent && !retried && result.includes("inherit-only")) {
            refused = true;
            retried = true;
            tool = { task: childTag };
          } else if (retried && result.includes("accepted")) accepted = true;
          if (responses.length)
            console.log(
              kind,
              "MCP",
              JSON.stringify({
                results: responses.length,
                refused,
                retried,
                accepted,
                error: !!responses.at(-1)?.is_error,
              }),
            );
        }
        claudeResponse(req, r, tool);
      } else {
        const first = req.model === "gpt-5.4";
        if (marker) seen.push({ helper, guided, first, fallback: req.model === "gpt-5.4-mini" });
        if (first && marker) {
          r.writeHead(404, { "Content-Type": "application/json" });
          r.end(
            JSON.stringify({
              error: {
                message: "Model not found",
                type: "invalid_request_error",
                code: "model_not_found",
              },
            }),
          );
        } else codexResponse(req, r);
      }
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
      "pwd > " + home + "/cwd-$$",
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
  const key = "openai/gpt-5.4",
    fallback = "openai/gpt-5.4-mini",
    runtime = { agentRuntime: { id: "codex" } };
  const config = {
    gateway: {
      mode: "local",
      port,
      bind: "loopback",
      auth: { mode: "token", token: randomUUID() },
      controlUi: { enabled: false },
      tools: { allow: ["sessions_spawn"] },
    },
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        timeoutSeconds: 125,
        thinkingDefault: "off",
        model: claude
          ? { primary: "claude-cli/claude-sonnet-4-6" }
          : { primary: key, fallbacks: [fallback] },
        ...(claude ? {} : { models: { [key]: runtime, [fallback]: runtime } }),
        sandbox: { mode: "off" },
        subagents: { maxSpawnDepth: 1 },
      },
      entries: { main: { workspace } },
    },
    tools: {
      toolSearch: { enabled: false },
      toolsBySender: {
        "id:reader": { deny: ["web_fetch"] },
        "id:quiet": { deny: ["web_fetch", "sessions_spawn"] },
      },
    },
    plugins: {
      allow: ["proof-ingress", "openai", "codex", "anthropic"],
      slots: { memory: "none" },
      load: { paths: [pluginDir] },
      entries: {
        "proof-ingress": { enabled: true },
        anthropic: { enabled: claude },
        openai: { enabled: !claude },
        codex: {
          enabled: !claude,
          config: {
            codexDynamicToolsLoading: "direct",
            ...(drop ? { codexDynamicToolsExclude: ["sessions_spawn"] } : {}),
            appServer: {
              command: codexBin,
              args: [
                "app-server",
                "--listen",
                "stdio://",
                "-c",
                'openai_base_url="' + base + '/v1"',
                "-c",
                "analytics.enabled=false",
              ],
            },
          },
        },
      },
    },
    ...(!claude
      ? {
          secrets: { providers: { default: { source: "env" } } },
          models: {
            mode: "merge",
            providers: {
              openai: {
                api: "openai-responses",
                apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
                baseUrl: "https://api.openai.com/v1",
                models: [],
              },
            },
          },
        }
      : {}),
  };
  if (senders) {
    // The global deny keeps the tool catalog stable. Only reader has a
    // sender-specific rule that restricts helpers to the inherited workspace.
    config.tools.deny = ["web_fetch"];
    config.plugins.entries.codex.config.appServer.command = captureCodexStarts(home);
    config.agents.defaults.model = { primary: key };
  }
  if (acp) {
    fs.symlinkSync(root + "/agy", bin + "/agy");
    const model = "acp-antigravity/" + agyModel;
    delete config.agents.defaults.thinkingDefault;
    config.agents.defaults.model = { primary: model };
    config.agents.defaults.models = { [model]: { agentRuntime: { id: "acp-antigravity" } } };
    config.tools.toolSearch = viaDispatch
      ? { enabled: true, mode: "tools", include: [{ source: "openclaw" }] }
      : false;
    config.plugins.allow = ["proof-ingress", "acpx"];
    config.plugins.entries = {
      "proof-ingress": { enabled: true },
      acpx: {
        enabled: true,
        config: { agentProcessEnvAllow: ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"] },
      },
    };
    delete config.secrets;
    delete config.models;
  }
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
    ...(acp
      ? {
          GEMINI_API_KEY: "test-fixture",
          ACPX_AUTH_GEMINI_API_KEY: "test-fixture",
          GOOGLE_GEMINI_BASE_URL: base,
        }
      : claude
        ? { ANTHROPIC_API_KEY: "fixture", CLAUDE_CONFIG_DIR: dir(home + "/claude") }
        : {
            OPENAI_API_KEY: "sk-test-fixture",
            OPENCLAW_AGENT_RUNTIME: "codex",
          }),
  };
  const g = spawn(
    process.execPath,
    ["dist/index.js", "gateway", "--port", String(port), "--bind", "loopback"],
    { cwd: source, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const closed = new Promise((ok) => g.once("close", ok));
  let log = "";
  for (const stream of [g.stdout, g.stderr])
    stream.on("data", (chunk) => (log = (log + chunk).slice(-45000)));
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
    console.log(kind, "gateway ready");
    for (const [turn, marker] of tags.entries()) {
      for (const file of ["finished", "delivered"]) fs.rmSync(home + "/" + file, { force: true });
      write(home + "/next", { sender: turn ? "writer" : quiet ? "quiet" : "reader", tag: marker });
      fs.renameSync(home + "/next", home + "/request");
      await until(() => fs.existsSync(home + "/finished"), 160);
      assert.ok(fs.existsSync(home + "/delivered") && !fs.existsSync(home + "/error"));
    }
    if (accepted && !child) await until(() => child, 50);
    const delivered = fs.existsSync(home + "/delivered");
    const failed = fs.existsSync(home + "/error");
    console.log(
      kind,
      JSON.stringify({
        delivered,
        failed,
        childWorkspace,
        distinctChild: !!childPid && childPid !== parentPid,
      }),
    );
    assert.ok(delivered && !failed);
    assert.equal(faults.length, 0);
    if (acp) {
      assert.ok(containmentPrepared());
      assert.ok(seen.length > 0);
      for (const x of seen) {
        assert.ok(x.catalog > 0);
        assert.equal(x.contained, true);
        assert.equal(x.helper, !quiet && !viaDispatch);
        assert.equal(x.dispatch, viaDispatch);
        assert.equal(x.guided, Number(!quiet));
      }
    } else if (claude) {
      assert.deepEqual(seen, [{ helper: !quiet, guided: quiet ? 0 : 1 }]);
      if (!quiet) {
        console.log(kind, JSON.stringify({ refused, retried, accepted, child, childWorkspace }));
        assert.ok(
          refused &&
            retried &&
            accepted &&
            child &&
            parentPid &&
            childPid &&
            parentPid !== childPid &&
            childWorkspace,
        );
      }
    } else if (senders) {
      const captured = fs
        .readFileSync(home + "/captured", "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const starts = captured.filter(
        (s) => s.input && tags.some((tag) => JSON.stringify(s.input).includes(tag)),
      );
      assert.equal(starts.length, 2);
      for (const [turn, start] of starts.entries()) {
        const input = JSON.stringify(start.input);
        assert.ok(
          start.threadId &&
            input.includes(tags[turn]) &&
            !policyCopies(input) &&
            !input.includes(contextKey),
        );
        const entry = start.additionalContext?.[contextKey];
        assert.ok(
          entry?.kind === "application" && (turn ? entry.value === reset : hits(entry.value) === 1),
        );
      }
      const sameThread = starts[0].threadId === starts[1].threadId;
      console.log("codex-senders Gateway", {
        sameThread,
        cleanInput: true,
        applicationContext: true,
      });
      verifyRequests(seen, sameThread);
      const historyErrors = [];
      try {
        verifyNativeHistory(home, tags, starts);
      } catch (error) {
        historyErrors.push(error);
        console.log("Gateway rollout verification failed", error.name);
      }
      const dynamicTools = captured.find((s) =>
        JSON.stringify(s.dynamicTools ?? []).includes("sessions_spawn"),
      )?.dynamicTools;
      assert.ok(dynamicTools);
      console.log("codex-senders same-thread native replay");
      const offset = seen.length;
      await replayCodex(
        home,
        config.plugins.entries.codex.config.appServer.args,
        starts,
        dynamicTools,
        tags,
      );
      verifyRequests(seen.slice(offset), true);
      assert.equal(faults.length, 0);
      assert.equal(historyErrors.length, 0);
    } else {
      console.log(kind, "attempts", JSON.stringify(seen));
      assert.ok(seen.length >= 2 && seen[0].first && seen.at(-1).fallback);
      const switchAt = seen.findIndex((x) => x.fallback);
      assert.ok(
        seen.slice(0, switchAt).every((x) => x.first) &&
          seen.slice(switchAt).every((x) => x.fallback),
      );
      for (const x of seen) {
        const active = !drop;
        assert.ok(x.helper === active && x.guided === Number(active));
      }
    }
  } catch (e) {
    console.log(
      kind,
      "FAIL",
      e.name,
      e.stack?.match(/probe\.mjs:\d+:\d+/)?.[0],
      JSON.stringify({
        registered: fs.existsSync(home + "/registered"),
        inputs: seen.length,
        faults,
        ...(acp
          ? { containmentPrepared: containmentPrepared() }
          : { launched: fs.readdirSync(home).some((n) => n.startsWith("cwd-")) }),
      }),
    );
    if (fs.existsSync(home + "/error"))
      console.log("Dispatch", safeText(fs.readFileSync(home + "/error", "utf8")));
    for (const line of log
      .split("\n")
      .filter((v) =>
        /fail|error|invalid|refus|unknown|denied|unsupported|missing|proof-ingress|timed out|schema|unavailable|warn|not found/i.test(
          v,
        ),
      )
      .slice(-12))
      console.log("Diagnostic", safeText(line));
    throw Error(kind);
  } finally {
    try {
      process.kill(-g.pid, "SIGTERM");
    } catch {}
    await Promise.race([closed, wait(12000, undefined, { ref: false })]);
    try {
      process.kill(-g.pid, "SIGKILL");
    } catch {}
    server.closeAllConnections();
    server.close();
  }
  assert.ok(g.exitCode !== null);
  if (!claude && !acp) {
    const db = new DatabaseSync(state + "/agents/main/agent/openclaw-agent.sqlite", {
      readOnly: true,
    });
    try {
      const rows = db
        .prepare("SELECT event_json,event_zstd FROM transcript_events WHERE message_role='user'")
        .all();
      const all = rows.map(
        (r) => JSON.parse(r.event_json ?? zstdDecompressSync(r.event_zstd).toString()).message,
      );
      if (senders) assert.equal(policyCopies(JSON.stringify(all)), 0);
      for (const tag of tags) {
        const messages = all.filter((m) => m && JSON.stringify(m.content).includes(tag));
        const projection = messages[0]?.__openclaw?.modelPromptProjection;
        console.log(
          kind,
          JSON.stringify({
            taggedRows: messages.length,
            projection: projection?.version ?? null,
            savedUser: projection?.text.includes(tag) ?? false,
            ruleCopies: hits(projection?.text ?? ""),
          }),
        );
        assert.ok(
          messages.length === 1 &&
            projection?.version === 1 &&
            projection.text.includes(tag) &&
            hits(projection.text) === 0 &&
            hits(JSON.stringify(messages[0].content)) === 0,
        );
      }
    } finally {
      db.close();
    }
  }
  console.log(kind, "PASS");
}
let failed = 0;
for (const scenarioName of [
  "claude-callable",
  "claude-hidden",
  "codex-callable",
  "codex-excluded",
  "codex-senders",
  "acpx-direct",
  "acpx-dispatch",
  "acpx-dispatch-hidden",
  "acpx-hidden",
]) {
  try {
    await scenario(scenarioName);
  } catch (e) {
    failed++;
    console.log(
      "Failed scenario",
      scenarioName,
      e.name,
      e.code,
      e.stack?.match(/probe\.mjs:\d+:\d+/)?.[0],
    );
  }
}
assert.equal(failed, 0);
