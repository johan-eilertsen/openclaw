import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
const root = process.env.HOME;
assert.equal(process.platform, "linux");
assert.ok(root.startsWith("/home/runner/") && root.endsWith("/home"));
const cli = root + "/agy";
if (process.argv[2] !== "--offline") {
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
console.log(
  "agy",
  execFileSync(cli, ["--version"], { encoding: "utf8", timeout: 10000 }).trim().slice(0, 100),
);
const home = root + "/app",
  gemini = home + "/gemini",
  cwd = home + "/cwd",
  cliDir = gemini + "/antigravity-cli";
for (const p of [cwd, cliDir]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
fs.writeFileSync(
  cliDir + "/settings.json",
  JSON.stringify({
    toolPermission: "request-review",
    agentMode: "",
    permissions: { allow: [], ask: [], deny: [] },
  }),
);
let userRequests = 0,
  delivered = false;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost").pathname;
    console.log("provider", req.method, url.replace(/[^a-z0-9_./:-]/gi, "?").slice(0, 128));
    const sendJson = (x) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
    const model = {
      name: "models/gemini-3-flash-preview",
      displayName: "Gemini 3 Flash",
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      inputTokenLimit: 1000000,
      outputTokenLimit: 8192,
    };
    if (req.method === "GET") return sendJson(url.endsWith("models") ? { models: [model] } : model);
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
    if (url.endsWith("countTokens")) return sendJson({ totalTokens: 16 });
    if (!/generateContent$/i.test(url)) return res.writeHead(404).end();
    if (JSON.stringify(body).includes("proof-marker")) userRequests++;
    const message = {
      candidates: [
        { content: { role: "model", parts: [{ text: "Done" }] }, index: 0, finishReason: "STOP" },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 },
      modelVersion: url.split("/").pop().split(":")[0],
    };
    if (url.endsWith("streamGenerateContent"))
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end("data: " + JSON.stringify(message) + "\n\n");
    else sendJson(message);
  } catch (e) {
    console.log("fixture error", e.name);
    res.writeHead(500).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const env = {
  HOME: home,
  PATH: process.env.PATH,
  GEMINI_API_KEY: "test-fixture",
  GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:" + server.address().port,
  CI: "1",
};
const child = spawn(
  cli,
  ["acp", "--gemini-dir", gemini, "--include-default-customizations=false"],
  { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
);
let nextId = 0;
const pending = new Map();
function request(method, params) {
  console.log("call", method);
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(Error("Timeout " + method)), 30000);
    pending.set(id, (x) => {
      clearTimeout(timer);
      if (x.error) {
        console.log(
          method,
          "error",
          x.error.code,
          String(x.error.message)
            .replace(/[^a-zA-Z0-9. _-]/g, " ")
            .slice(0, 140),
        );
        reject(Error("failure " + method));
      } else resolve(x.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
  });
}
child.stderr.on("data", (b) => {
  let t = b
    .toString()
    .match(
      /unknown flag[^\n]{0,90}|authentication required|failed to (?:authenticate|initialize)|invalid API key|network is unreachable/gi,
    );
  if (t) console.log("agy", t.slice(-2));
});
child.once("exit", (code) => {
  console.log("agent exit", code);
  for (const op of pending.values()) op({ error: { code, message: "process exited" } });
});
createInterface({ input: child.stdout }).on("line", (line) => {
  const x = JSON.parse(line);
  if (x.method) {
    if (
      x.params?.update?.sessionUpdate === "agent_message_chunk" &&
      x.params.update.content?.text?.includes("Done")
    )
      delivered = true;
    if (x.id !== undefined)
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: x.id,
          error: { code: -32601, message: "Not supported" },
        }) + "\n",
      );
  } else if (pending.has(x.id)) {
    pending.get(x.id)(x);
    pending.delete(x.id);
  }
});
try {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "proof", version: "1.0" },
  });
  const methods = (init.authMethods ?? []).map((m) => m.id);
  console.log("auth methods", methods, "MCP", init.agentCapabilities?.mcpCapabilities);
  if (methods.includes("gemini-api-key"))
    await request("authenticate", { methodId: "gemini-api-key" });
  const session = await request("session/new", { cwd, mcpServers: [] });
  console.log(
    "session",
    JSON.stringify({
      model: session.models?.currentModelId,
      models: session.models?.availableModels?.map((m) => m.modelId),
      options: session.configOptions?.map((c) => [c.id, c.currentValue]),
    }).slice(0, 1100),
  );
  const output = await request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "Respond Done. proof-marker" }],
  });
  console.log("result", { stopReason: output.stopReason, userRequests, delivered });
  assert.ok(userRequests > 0 && delivered);
  assert.equal(output.stopReason, "end_turn");
} finally {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
  server.closeAllConnections();
  server.close();
}
