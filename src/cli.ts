#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Chartsly, ChartslyError, chartUrl, ogUrl } from "chartsly";
import { AuthError, browserLogin, clear, configDir, DEFAULT_API, load, openInBrowser, save, storedKey } from "./auth.js";
import { chartData } from "./csv.js";
import { plan, pull, readTemplateFiles } from "./templates.js";

const HELP = `chartsly: charts and on-brand images from your terminal

  chartsly auth login [--with-token]
      Sign in through your browser. --with-token reads an API key from standard input instead,
      for a machine with no browser.
  chartsly auth status
  chartsly auth logout

  chartsly render <template> [--set layer=value]... [-o file] [--format png] [--scale 2] [--open]
      Draw a template (an ID, or a starter such as open-graph-image) and save the picture.
      --set title=Hi            a layer's main property
      --set title.color=#fde047 any other property of the layer
      --open                    open the picture when it is saved
      --no-wait                 print the render's ID at once instead of waiting for the picture
  chartsly renders list [--status done] [--template <id>] [--limit 20]
  chartsly renders get <render> [--wait]
  chartsly charts list [--q text]
  chartsly chart [data.csv] --type bar [--title T] [-o chart.png] [--format png] [--width 800] [--height 500]
      Draw a chart from CSV (a file, or standard input): first column labels, one series per other column.
      Without a key it uses the keyless chart URL, which has no account and shorter limits.
  chartsly templates list [--q text]
  chartsly templates pull [<template>...] [--dir templates]
      Write each template as a JSON file of its settings and layers, for git.
  chartsly templates push <file-or-dir> [--dry-run] [--prune]
      Make the account's templates match the files. --prune deletes layers the file lacks.
  chartsly og <page-url> --template <id>
      Print the address that gives any page its own OG image.
  chartsly whoami

Options for every command: --api-key, --json, --help.
The key is --api-key, else CHARTSLY_API_KEY, else your sign-in (chartsly auth login).
Make a key at https://chartsly.com/app/keys.
`;

const common = { "api-key": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const;

function fail(message: string, code = 1): never {
  process.stderr.write(`chartsly: ${message}\n`);
  process.exit(code);
}

const apiUrl = (stored: { api?: string } | null) => (process.env.CHARTSLY_API_URL ?? stored?.api ?? DEFAULT_API).replace(/\/+$/, "");

/** The key a command uses: --api-key, then CHARTSLY_API_KEY, then the stored sign-in. */
async function resolveKey(flag?: string): Promise<{ key?: string; source: string; api: string }> {
  const stored = await load();
  const api = apiUrl(stored);
  if (flag) return { key: flag, source: "--api-key", api };
  const env = process.env.CHARTSLY_API_KEY ?? process.env.CHARTSLY_KEY;
  if (env) return { key: env, source: "CHARTSLY_API_KEY", api };
  if (stored && stored.api.replace(/\/+$/, "") === api) return { key: await storedKey(stored), source: stored.api_key ? "a key given to auth login" : "your browser sign-in", api };
  return { source: "none", api };
}

async function client(flag?: string): Promise<Chartsly> {
  const { key, api } = await resolveKey(flag);
  if (!key) fail("You are not signed in. Run chartsly auth login, or set CHARTSLY_API_KEY (make a key at https://chartsly.com/app/keys).");
  return new Chartsly({ apiKey: key, baseUrl: api });
}

const readAll = async (n: number, items: AsyncIterable<any>) => {
  const out: any[] = [];
  for await (const x of items) { out.push(x); if (out.length >= n) break; }
  return out;
};

const extFor = (format: string) => (format === "jpeg" ? "jpg" : format);

function parseSets(sets: string[]): Record<string, any> {
  const mods: Record<string, any> = {};
  for (const s of sets) {
    const eq = s.indexOf("=");
    if (eq < 1) fail(`--set wants layer=value, got "${s}".`);
    const key = s.slice(0, eq);
    const raw = s.slice(eq + 1);
    const [layer, ...rest] = key.split(".");
    const prop = rest.join(".");
    const value = /^(-?\d+(\.\d+)?|true|false|null)$/.test(raw) && prop !== "text" ? JSON.parse(raw) : raw;
    if (!prop) { mods[layer] = typeof mods[layer] === "object" && mods[layer] !== null ? { ...mods[layer], text: value } : value; continue; }
    if (typeof mods[layer] !== "object" || mods[layer] === null) mods[layer] = mods[layer] === undefined ? {} : { text: mods[layer] };
    mods[layer][prop] = value;
  }
  return mods;
}

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new ChartslyError(res.status, { error: { code: "download_failed", message: `The picture could not be read (${res.status}).` } });
  return new Uint8Array(await res.arrayBuffer());
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") { process.stdout.write(HELP); return; }

  const run = async () => {
    switch (command) {
      case "render": {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, set: { type: "string", multiple: true }, format: { type: "string" }, scale: { type: "string" }, output: { type: "string", short: "o" }, wait: { type: "boolean" }, "no-wait": { type: "boolean" }, open: { type: "boolean" } } });
        if (values.help) return void process.stdout.write(HELP);
        const [template] = positionals;
        if (!template) fail("render needs a template: chartsly render <template> --set title=Hi -o out.png");
        const api = await client(values["api-key"]);
        const format = values.format ?? (values.output?.match(/\.(png|jpe?g|webp|svg|pdf|gif|mp4)$/i)?.[1].toLowerCase().replace("jpg", "jpeg"));
        const render: any = await api.renders.create({ template, modifications: parseSets(values.set ?? []), ...(format ? { format: format as any } : {}), ...(values.scale ? { scale: Number(values.scale) } : {}), ...(values["no-wait"] ? { wait: false } : {}) });
        if (values["no-wait"]) {
          process.stdout.write(values.json ? JSON.stringify(render) + "\n" : `${render.id}  ${render.status}\n`);
          return;
        }
        const out = values.output ?? `${template.replace(/[^\w.-]+/g, "-")}.${extFor(render.format ?? format ?? "png")}`;
        await writeFile(out, await download(render.url));
        if (values.json) process.stdout.write(JSON.stringify({ ...render, file: out }) + "\n");
        else process.stdout.write(`${out}  ${render.url}\n`);
        if (values.open) openInBrowser(resolve(out));
        return;
      }
      case "chart": {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, type: { type: "string", default: "bar" }, title: { type: "string" }, format: { type: "string" }, width: { type: "string" }, height: { type: "string" }, scale: { type: "string" }, output: { type: "string", short: "o" } } });
        if (values.help) return void process.stdout.write(HELP);
        const csv = positionals[0] && positionals[0] !== "-" ? await readFile(positionals[0], "utf8") : await readStdin();
        const { columns, rows } = chartData(csv);
        const format = values.format ?? values.output?.match(/\.(png|jpe?g|webp|svg|pdf)$/i)?.[1].toLowerCase().replace("jpg", "jpeg") ?? "png";
        const { key, api: baseUrl } = await resolveKey(values["api-key"]);
        let bytes: Uint8Array;
        let url: string | undefined;
        if (key) {
          const api = new Chartsly({ apiKey: key, baseUrl });
          const render: any = await api.renders.create({ chart: { type: values.type, columns, rows, ...(values.title ? { title: values.title } : {}) } as any, format: format as any, ...(values.width ? { width: Number(values.width) } : {}), ...(values.height ? { height: Number(values.height) } : {}), ...(values.scale ? { scale: Number(values.scale) } : {}) });
          url = render.url;
          bytes = await download(render.url);
        } else {
          if (columns.length > 21) fail("Without a key a chart takes up to 20 series. Set CHARTSLY_API_KEY for more.");
          url = chartUrl({
            type: values.type as any, labels: rows.map((r) => r[0] ?? ""), series: columns.slice(1).map((_, i) => rows.map((r) => (typeof r[i + 1] === "number" ? (r[i + 1] as number) : null))),
            seriesLabels: columns.slice(1), title: values.title, format: format as any, width: values.width ? Number(values.width) : undefined, height: values.height ? Number(values.height) : undefined, scale: values.scale ? Number(values.scale) : undefined,
          });
          bytes = await download(url);
          url = undefined; // a keyless picture has no stored copy
        }
        const out = values.output ?? `chart.${extFor(format)}`;
        await writeFile(out, bytes);
        process.stdout.write(values.json ? JSON.stringify({ file: out, url }) + "\n" : `${out}${url ? `  ${url}` : ""}\n`);
        return;
      }
      case "templates": {
        const [sub, ...args] = rest;
        const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...common, dir: { type: "string", default: "templates" }, "dry-run": { type: "boolean" }, prune: { type: "boolean" }, q: { type: "string" } } });
        if (values.help || !sub) return void process.stdout.write(HELP);
        const api = await client(values["api-key"]);
        if (sub === "list") {
          const out: any[] = [];
          for await (const t of api.templates.all(values.q ? { q: values.q } : {})) out.push(t);
          if (values.json) process.stdout.write(JSON.stringify(out) + "\n");
          else for (const t of out) process.stdout.write(`${t.id}  ${t.width}x${t.height}  ${t.name}\n`);
          return;
        }
        if (sub === "pull") {
          const written = await pull(api, values.dir!, positionals);
          for (const w of written) process.stdout.write(`${w}\n`);
          return;
        }
        if (sub === "push") {
          if (!positionals[0]) fail("push needs a file or a folder: chartsly templates push templates/");
          let total = 0;
          for (const { path, file } of await readTemplateFiles(positionals[0])) {
            const { steps, templateId } = await plan(api, file, { prune: values.prune });
            process.stdout.write(`${path}: ${steps.length ? `${steps.length} change${steps.length === 1 ? "" : "s"}` : "up to date"}\n`);
            for (const s of steps) process.stdout.write(`  ${values["dry-run"] ? "would " : ""}${s.detail}\n`);
            total += steps.length;
            if (values["dry-run"]) continue;
            for (const s of steps) await s.run();
            // A new template or layer has an id now: write it into the file, so the next push finds it instead of making it again.
            const id = templateId();
            if (id && steps.some((s) => s.kind === "create-template" || s.kind === "create-layer")) await writeFile(path, JSON.stringify(await pullOneFor(api, id), null, 2) + "\n");
          }
          if (values.json) process.stdout.write(JSON.stringify({ changes: total, dry_run: !!values["dry-run"] }) + "\n");
          return;
        }
        fail(`unknown templates command "${sub}". Try: list, pull, push.`);
      }
      case "charts": {
        const [sub, ...args] = rest;
        const { values } = parseArgs({ args, options: { ...common, q: { type: "string" } } });
        if (values.help || sub !== "list") return void (sub && sub !== "list" ? fail(`unknown charts command "${sub}". Try: list.`) : process.stdout.write(HELP));
        const out: any[] = [];
        for await (const c of (await client(values["api-key"])).charts.all(values.q ? { q: values.q } : {})) out.push(c);
        if (values.json) process.stdout.write(JSON.stringify(out) + "\n");
        else for (const c of out) process.stdout.write(`${c.id}  ${c.type}  ${c.published_at ? "published" : "draft"}  ${c.name}\n`);
        return;
      }
      case "renders": {
        const [sub, ...args] = rest;
        const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...common, status: { type: "string" }, template: { type: "string" }, limit: { type: "string", default: "20" }, wait: { type: "boolean" } } });
        if (values.help || !sub) return void process.stdout.write(HELP);
        const api = await client(values["api-key"]);
        const line = (r: any) => `${r.id}  ${r.status}  ${r.created_at ?? ""}  ${r.template ?? ""}  ${r.url ?? r.error?.message ?? ""}`;
        if (sub === "list") {
          const out = await readAll(Number(values.limit) || 20, api.renders.all({ ...(values.status ? { status: values.status as any } : {}), ...(values.template ? { template: values.template } : {}) }));
          if (values.json) process.stdout.write(JSON.stringify(out) + "\n");
          else for (const r of out) process.stdout.write(line(r) + "\n");
          return;
        }
        if (sub === "get") {
          if (!positionals[0]) fail("get needs a render: chartsly renders get <render>");
          const r: any = values.wait ? await api.renders.wait(positionals[0]) : await api.renders.get(positionals[0]);
          process.stdout.write(values.json ? JSON.stringify(r) + "\n" : line(r) + "\n");
          return;
        }
        fail(`unknown renders command "${sub}". Try: list, get.`);
      }
      case "auth": {
        const [sub, ...args] = rest;
        const { values } = parseArgs({ args, options: { ...common, "with-token": { type: "boolean" } } });
        if (values.help || !sub) return void process.stdout.write(HELP);
        if (sub === "login") {
          const api = apiUrl(await load());
          let saved;
          if (values["with-token"]) {
            const key = (await readStdin()).trim();
            if (!key) fail("--with-token reads a key from standard input: chartsly auth login --with-token < key.txt");
            saved = { api, api_key: key };
          } else {
            saved = await browserLogin(api, (l) => process.stderr.write(l + "\n"));
          }
          const account: any = await new Chartsly({ apiKey: saved.api_key ?? saved.access_token, baseUrl: api }).account.get();
          await save({ ...saved, team: account.name });
          process.stdout.write(`Logged in to ${account.name}. The sign-in is kept in ${configDir()}.\n`);
          if (process.env.CHARTSLY_API_KEY) process.stderr.write("CHARTSLY_API_KEY is set, and it is used before this sign-in.\n");
          return;
        }
        if (sub === "status") {
          const { key, source, api } = await resolveKey(values["api-key"]);
          if (!key) fail("You are not signed in. Run chartsly auth login.");
          const account: any = await new Chartsly({ apiKey: key, baseUrl: api }).account.get();
          if (values.json) process.stdout.write(JSON.stringify({ team: account.name, source, api }) + "\n");
          else process.stdout.write(`Logged in to ${account.name} with ${source}${api === DEFAULT_API ? "" : ` at ${api}`}.\n${account.renders ?? 0} renders this month.\n`);
          return;
        }
        if (sub === "logout") {
          const stored = await load();
          if (!(await clear())) fail("You are not signed in.");
          process.stdout.write("Logged out.\n");
          if (stored?.access_token) process.stdout.write(`To end the CLI's access as well, disconnect "Chartsly CLI" under Connected apps at ${stored.api.replace(/\/api\/?$/, "")}/app/mcp.\n`);
          if (process.env.CHARTSLY_API_KEY) process.stderr.write("CHARTSLY_API_KEY is still set in this shell.\n");
          return;
        }
        fail(`unknown auth command "${sub}". Try: login, status, logout.`);
      }
      case "og": {
        const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { ...common, template: { type: "string" } } });
        if (!positionals[0] || !values.template) fail("og needs a page and a template: chartsly og https://example.com/post --template <id>");
        process.stdout.write(`${ogUrl(values.template, positionals[0])}\n`);
        return;
      }
      case "whoami": {
        const { values } = parseArgs({ args: rest, options: common });
        const account: any = await (await client(values["api-key"])).account.get();
        process.stdout.write(values.json ? JSON.stringify(account) + "\n" : `${account.name}  ${account.renders ?? 0} renders this month\n`);
        return;
      }
      default:
        fail(`unknown command "${command}". Run chartsly --help.`);
    }
  };

  try {
    await run();
  } catch (e) {
    if (e instanceof AuthError) fail(e.message);
    if (e instanceof ChartslyError) {
      fail(`${e.message}${e.layer ? ` (layer ${e.layer})` : e.param ? ` (${e.param})` : ""}${e.docUrl ? `\n  ${e.docUrl}` : ""}`, 1);
    }
    if ((e as any)?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || (e as any)?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") fail((e as Error).message, 2);
    throw e;
  }
}

async function pullOneFor(api: Chartsly, id: string) {
  const { pullOne } = await import("./templates.js");
  return pullOne(api, id);
}

// Run when started as the program (through npm's bin link or shim too), not when imported.
const started = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (started === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
