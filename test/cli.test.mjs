import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseCsv, chartData } from "../dist/csv.js";

const run = promisify(execFile);
const CLI = new URL("../bin/chartsly.js", import.meta.url).pathname;

/** A small stand-in for the API: templates and their layers, in memory. */
function fakeApi() {
  const templates = new Map();
  const layers = new Map();
  let n = 0;
  const log = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const body = await new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b ? JSON.parse(b) : undefined)); });
    log.push(`${req.method} ${url.pathname}`);
    const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(json === undefined ? "" : JSON.stringify(json)); };
    const m = url.pathname.replace("/api", "").split("/").filter(Boolean); // v1 templates id layers lid ...
    if (m[1] === "templates" && !m[2]) {
      if (req.method === "GET") return send(200, { data: [...templates.values()] });
      const t = { id: `tpl_${++n}`, width: 1200, height: 630, background: null, format: "png", ...body };
      templates.set(t.id, t); layers.set(t.id, [{ id: `lyr_${++n}`, type: "text", name: "default" }]);
      return send(201, t);
    }
    const t = templates.get(m[2]);
    if (!t) return send(404, { error: { code: "not_found", message: "no" } });
    if (m[3] === undefined) { if (req.method === "PATCH") Object.assign(t, body); return send(200, t); }
    const ls = layers.get(t.id);
    if (!m[4]) {
      if (req.method === "GET") return send(200, { data: ls });
      const l = { id: `lyr_${++n}`, ...body }; ls.push(l); return send(201, l);
    }
    const l = ls.find((x) => x.id === m[4]);
    if (!l) return send(404, { error: { code: "not_found", message: "no layer" } });
    if (req.method === "PATCH") { Object.assign(l, body); return send(200, l); }
    if (req.method === "DELETE") { ls.splice(ls.indexOf(l), 1); return send(204); }
    send(400, { error: { code: "unhandled", message: m.join("/") } });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${server.address().port}/api`, templates, layers, log, close: () => server.close() })));
}

const cli = (args, api, cwd) => run("node", [CLI, ...args], { cwd, env: { ...process.env, CHARTSLY_API_KEY: "cs_test", CHARTSLY_API_URL: api.url } });

test("CSV: quotes, thousands separators, numbers", () => {
  assert.deepEqual(parseCsv('a,b\n"x, y",2\r\n'), [["a", "b"], ["x, y", "2"]]);
  assert.deepEqual(chartData('Month,N\nJan,"1,200"\nFeb,\n').rows, [["Jan", 1200], ["Feb", null]]);
});

test("templates push makes a template and its layers, and pull reads them back", async () => {
  const api = await fakeApi();
  const dir = await mkdtemp(join(tmpdir(), "chartsly-cli-"));
  try {
    await writeFile(join(dir, "card.json"), JSON.stringify({ name: "Card", width: 800, height: 400, layers: [{ id: "a", type: "frame", name: "box" }, { id: "b", type: "text", name: "title", text: "Hello", parent: "a" }] }));
    const pushed = await cli(["templates", "push", "card.json"], api, dir);
    assert.match(pushed.stdout, /3 changes/);
    const [[id, t]] = [...api.templates];
    assert.equal(t.name, "Card");
    assert.deepEqual(api.layers.get(id).map((l) => l.name), ["box", "title"]);
    assert.equal(api.layers.get(id)[1].parent, api.layers.get(id)[0].id, "a layer's parent is the new id of its frame");

    const again = await cli(["templates", "push", "card.json", "--dry-run"], api, dir);
    assert.match(again.stdout, /up to date/, "the file now holds the new ids, so a second push has nothing to do");

    await cli(["templates", "pull", "--dir", "out"], api, dir);
    const files = await readdir(join(dir, "out"));
    assert.deepEqual(files, ["card.json"]);
    const pulled = JSON.parse(await readFile(join(dir, "out", "card.json"), "utf8"));
    assert.equal(pulled.layers[1].text, "Hello");

    pulled.layers[1].text = "Changed";
    await writeFile(join(dir, "out", "card.json"), JSON.stringify(pulled));
    const dry = await cli(["templates", "push", "out", "--dry-run"], api, dir);
    assert.match(dry.stdout, /would title: set text/);
    assert.equal(api.layers.get(id)[1].text, "Hello", "a dry run changes nothing");
    await cli(["templates", "push", "out"], api, dir);
    assert.equal(api.layers.get(id)[1].text, "Changed");
  } finally { api.close(); }
});

test("--prune deletes layers the file lacks; without it they stay", async () => {
  const api = await fakeApi();
  const dir = await mkdtemp(join(tmpdir(), "chartsly-cli-"));
  try {
    await writeFile(join(dir, "x.json"), JSON.stringify({ name: "X", layers: [{ type: "text", name: "one" }, { type: "text", name: "two" }] }));
    await cli(["templates", "push", "x.json"], api, dir);
    const file = JSON.parse(await readFile(join(dir, "x.json"), "utf8"));
    file.layers.pop();
    await writeFile(join(dir, "x.json"), JSON.stringify(file));
    await cli(["templates", "push", "x.json"], api, dir);
    const [[id]] = [...api.templates];
    assert.equal(api.layers.get(id).length, 2);
    await cli(["templates", "push", "x.json", "--prune"], api, dir);
    assert.equal(api.layers.get(id).length, 1);
  } finally { api.close(); }
});

test("a refusal prints its message and exits 1", async () => {
  const api = await fakeApi();
  try {
    await assert.rejects(cli(["templates", "push", "missing.json"], api, tmpdir()), (e) => e.code === 1 || /ENOENT/.test(e.stderr));
  } finally { api.close(); }
});

test("a refused chart URL prints the API's message", async () => {
  const server = createServer((req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
    res.end(JSON.stringify({ error: { code: "rate_limited", message: "You've used the free try-outs for this hour." } }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const dir = await mkdtemp(join(tmpdir(), "chartsly-cli-"));
  await writeFile(join(dir, "d.csv"), "Month,Signups\nJan,1\n");
  const env = { ...process.env, CHARTSLY_API_URL: `http://127.0.0.1:${server.address().port}/api`, CHARTSLY_CONFIG_DIR: dir };
  delete env.CHARTSLY_API_KEY;
  try {
    await assert.rejects(run("node", [CLI, "chart", "d.csv", "-o", "out.png"], { cwd: dir, env }), (e) => e.code === 1 && /free try-outs/.test(e.stderr));
  } finally { server.close(); }
});

// Against production, no key: a chart from a CSV file.
test("chart draws a PNG from CSV with no key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chartsly-cli-"));
  await writeFile(join(dir, "d.csv"), "Month,Signups\nJan,120\nFeb,180\nMar,260\n");
  const env = { ...process.env }; delete env.CHARTSLY_API_KEY; delete env.CHARTSLY_API_URL; env.CHARTSLY_CONFIG_DIR = dir;
  await run("node", [CLI, "chart", "d.csv", "--type", "line", "-o", "out.png"], { cwd: dir, env });
  const png = await readFile(join(dir, "out.png"));
  assert.equal(png.subarray(1, 4).toString(), "PNG");
});

// Against production with CHARTSLY_API_KEY: render a starter.
test("render draws a starter with a key", { skip: !process.env.CHARTSLY_API_KEY }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "chartsly-cli-"));
  const { stdout } = await run("node", [CLI, "render", "open-graph-image", "--set", "title=From the CLI", "-o", "og.png"], { cwd: dir });
  assert.match(stdout, /og\.png/);
  assert.equal((await readFile(join(dir, "og.png"))).subarray(1, 4).toString(), "PNG");
});
