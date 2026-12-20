import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const CLI = new URL("../bin/chartsly.js", import.meta.url).pathname;

/** A stand-in for Chartsly's sign-in (OAuth with PKCE) and the few API routes the CLI lists. */
function fakeChartsly({ badState = false } = {}) {
  const log = [];
  const state = { codes: new Map(), tokens: new Set(), refresh: new Set(), n: 0, renders: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin());
    const raw = await new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
    const send = (status, json, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(json === undefined ? "" : JSON.stringify(json)); };
    const auth = req.headers.authorization ?? "";
    log.push(`${req.method} ${url.pathname} ${auth.slice(7, 11)}`);
    if (url.pathname === "/api/oauth/register") {
      const body = JSON.parse(raw);
      assert.deepEqual(body.redirect_uris, ["http://127.0.0.1/callback"]);
      return send(201, { client_id: "cli_1", client_name: body.client_name });
    }
    if (url.pathname === "/api/oauth/authorize") {
      const q = url.searchParams;
      assert.equal(q.get("code_challenge_method"), "S256");
      const code = `code_${++state.n}`;
      state.codes.set(code, { challenge: q.get("code_challenge"), redirect: q.get("redirect_uri") });
      const back = `${q.get("redirect_uri")}?code=${code}&state=${badState ? "other" : q.get("state")}&iss=${encodeURIComponent(origin())}`;
      res.writeHead(302, { location: back }); return res.end();
    }
    if (url.pathname === "/api/oauth/token") {
      const f = new URLSearchParams(raw);
      const issue = () => { const t = `cso_${++state.n}`, r = `csr_${state.n}`; state.tokens.add(t); state.refresh.add(r); return send(200, { access_token: t, token_type: "Bearer", expires_in: 3600, refresh_token: r }); };
      if (f.get("grant_type") === "authorization_code") {
        const c = state.codes.get(f.get("code"));
        const ok = c && c.redirect === f.get("redirect_uri") && createHash("sha256").update(f.get("code_verifier")).digest("base64url") === c.challenge;
        if (!ok) return send(400, { error: "invalid_grant" });
        state.codes.delete(f.get("code"));
        return issue();
      }
      if (f.get("grant_type") === "refresh_token" && state.refresh.delete(f.get("refresh_token"))) return issue();
      return send(400, { error: "invalid_grant", error_description: "The refresh token is not valid." });
    }
    if (url.pathname === "/file.png") { res.writeHead(200, { "content-type": "image/png" }); return res.end("PNG"); }
    const key = auth.slice(7);
    if (!state.tokens.has(key) && key !== "cs_given" && key !== "cs_env") return send(401, { error: { code: "unauthenticated", message: "The API key is not valid or was withdrawn." } });
    if (url.pathname === "/api/v1/account") return send(200, { id: "acc_1", name: key === "cs_env" ? "Env team" : "Acme", renders: 7 });
    if (url.pathname === "/api/v1/charts") return send(200, { data: [{ id: "cht_1", type: "bar", name: "Signups", published_at: "2026-12-01T00:00:00Z" }] });
    if (url.pathname === "/api/v1/renders" && req.method === "GET") return send(200, { data: [{ id: "rnd_1", status: "done", template: "tpl_1", url: `${origin()}/file.png` }, { id: "rnd_2", status: "failed", error: { message: "no" } }], next: "more" });
    if (url.pathname === "/api/v1/renders" && req.method === "POST") {
      const body = JSON.parse(raw);
      return send(202, { id: "rnd_9", status: "queued", ...(body.wait === false ? { wait: false } : {}) });
    }
    if (url.pathname === "/api/v1/renders/rnd_9") return send(200, ++state.renders < 2 ? { id: "rnd_9", status: "rendering" } : { id: "rnd_9", status: "done", format: "png", url: `${origin()}/file.png` });
    send(404, { error: { code: "not_found", message: url.pathname } });
  });
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ api: `${origin()}/api`, log, state, close: () => server.close() })));
}

/** Runs the CLI with its own config folder and a "browser" that follows the sign-in's redirects. */
async function setup(fake) {
  const dir = await mkdtemp(join(tmpdir(), "chartsly-auth-"));
  const browser = join(dir, "browser.mjs");
  await writeFile(browser, `#!/usr/bin/env node\nawait fetch(process.argv[2]);\n`);
  await chmod(browser, 0o755);
  const run = (args, { env = {}, input } = {}) => new Promise((ok) => {
    const child = spawn("node", [CLI, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, CHARTSLY_CONFIG_DIR: join(dir, "config"), CHARTSLY_API_URL: fake.api, BROWSER: browser, ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => ok({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
  return { dir, run, file: join(dir, "config", "auth.json") };
}

test("auth login signs in through the browser, keeps the tokens private, and lists with them", async () => {
  const fake = await fakeChartsly();
  try {
    const { run, file } = await setup(fake);
    const login = await run(["auth", "login"]);
    assert.equal(login.code, 0, login.stderr);
    assert.match(login.stdout, /Logged in to Acme/);
    assert.match(login.stderr, /oauth\/authorize\?/, "the address is printed for a browser that does not open");
    const stored = JSON.parse(await readFile(file, "utf8"));
    assert.match(stored.access_token, /^cso_/);
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const status = await run(["auth", "status"]);
    assert.match(status.stdout, /Logged in to Acme with your browser sign-in/);

    const charts = await run(["charts", "list"]);
    assert.match(charts.stdout, /cht_1 {2}bar {2}published {2}Signups/);
    const renders = await run(["renders", "list", "--limit", "1"]);
    assert.equal(renders.stdout.trim().split("\n").length, 1, "--limit stops after one, before the next page");
    assert.match(renders.stdout, /rnd_1 {2}done/);
  } finally { fake.close(); }
});

test("an ended sign-in is renewed with its refresh token, once", async () => {
  const fake = await fakeChartsly();
  try {
    const { run, file } = await setup(fake);
    await run(["auth", "login"]);
    const before = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...before, expires_at: 0 }));
    const listed = await run(["charts", "list"]);
    assert.equal(listed.code, 0, listed.stderr);
    const after = JSON.parse(await readFile(file, "utf8"));
    assert.notEqual(after.access_token, before.access_token);
    assert.notEqual(after.refresh_token, before.refresh_token);
    assert.ok(!fake.state.refresh.has(before.refresh_token), "the old refresh token is spent");

    await writeFile(file, JSON.stringify({ ...after, expires_at: 0, refresh_token: "csr_spent" }));
    const ended = await run(["charts", "list"]);
    assert.equal(ended.code, 1);
    assert.match(ended.stderr, /Run chartsly auth login/);
  } finally { fake.close(); }
});

test("auth logout forgets the sign-in", async () => {
  const fake = await fakeChartsly();
  try {
    const { run, file } = await setup(fake);
    await run(["auth", "login"]);
    const out = await run(["auth", "logout"]);
    assert.match(out.stdout, /Logged out[\s\S]*Connected apps/);
    await assert.rejects(stat(file));
    const status = await run(["auth", "status"]);
    assert.equal(status.code, 1);
    assert.match(status.stderr, /not signed in/);
  } finally { fake.close(); }
});

test("a sign-in that comes back with another state is refused", async () => {
  const fake = await fakeChartsly({ badState: true });
  try {
    const { run, file } = await setup(fake);
    const login = await run(["auth", "login"]);
    assert.equal(login.code, 1);
    assert.match(login.stderr, /another sign-in/);
    await assert.rejects(stat(file));
  } finally { fake.close(); }
});

test("--with-token keeps a key from standard input; CHARTSLY_API_KEY still wins", async () => {
  const fake = await fakeChartsly();
  try {
    const { run, file } = await setup(fake);
    const login = await run(["auth", "login", "--with-token"], { input: "cs_given\n" });
    assert.equal(login.code, 0, login.stderr);
    assert.equal(JSON.parse(await readFile(file, "utf8")).api_key, "cs_given");
    assert.match((await run(["auth", "status"])).stdout, /Acme with a key given to auth login/);
    assert.match((await run(["auth", "status"], { env: { CHARTSLY_API_KEY: "cs_env" } })).stdout, /Env team with CHARTSLY_API_KEY/);
  } finally { fake.close(); }
});

test("render waits for a queued render and saves it; --no-wait prints its ID", async () => {
  const fake = await fakeChartsly();
  try {
    const { run, dir } = await setup(fake);
    const env = { CHARTSLY_API_KEY: "cs_given" };
    const waited = await run(["render", "tpl_1", "--set", "title=Hi", "--wait"], { env });
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /^tpl_1\.png {2}http/);
    assert.equal(await readFile(join(dir, "tpl_1.png"), "utf8"), "PNG");
    const queued = await run(["render", "tpl_1", "--no-wait"], { env });
    assert.equal(queued.stdout, "rnd_9  queued\n");
  } finally { fake.close(); }
});
