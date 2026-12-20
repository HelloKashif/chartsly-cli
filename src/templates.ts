import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Chartsly } from "chartsly";

type Layer = Record<string, any>;
export interface TemplateFile { id?: string; name: string; width?: number; height?: number; background?: string | null; format?: string; layers: Layer[] }

const TEMPLATE_FIELDS = ["name", "width", "height", "background", "format"] as const;
/** Fields of a layer the API answers but a change never sends. */
const FIXED = new Set(["id", "type", "parent"]);

/** A layer as it is kept in a file: what it sets, not every property it could. */
const withoutNulls = (layer: Layer): Layer => Object.fromEntries(Object.entries(layer).filter(([, v]) => v !== null && v !== undefined));

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "template";

/** A template as the file it is kept in: its settings and its layers in drawing order. */
export async function pullOne(api: Chartsly, id: string): Promise<TemplateFile> {
  const t: any = await api.templates.get(id);
  const { data } = await api.templates.layers.list(id);
  const file: TemplateFile = { id: t.id, name: t.name, width: t.width, height: t.height, background: t.background ?? null, format: t.format, layers: data.map(withoutNulls) };
  return file;
}

export async function pull(api: Chartsly, dir: string, ids: string[]): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const wanted: string[] = ids.length ? ids : (await collect(api.templates.all())).map((t: any) => t.id);
  const written: string[] = [];
  const used = new Set<string>();
  for (const id of wanted) {
    const file = await pullOne(api, id);
    let name = slug(file.name);
    if (used.has(name)) name = `${name}-${id.slice(-6)}`;
    used.add(name);
    const path = join(dir, `${name}.json`);
    await writeFile(path, JSON.stringify(file, null, 2) + "\n");
    written.push(path);
  }
  return written;
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const x of it) out.push(x); return out; }

export type Step = { kind: "create-template" | "update-template" | "create-layer" | "update-layer" | "move-layer" | "delete-layer"; template: string; layer?: string; detail: string; run: () => Promise<void> };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What would make the template in the account match the file, as steps that can be shown, then run. */
export async function plan(api: Chartsly, file: TemplateFile, options: { prune?: boolean } = {}): Promise<{ steps: Step[]; templateId: () => string | undefined }> {
  const steps: Step[] = [];
  let id = file.id;
  let remote: any = null;
  let remoteLayers: Layer[] = [];
  if (id) {
    try {
      remote = await api.templates.get(id);
      remoteLayers = (await api.templates.layers.list(id)).data;
    } catch (e: any) {
      if (e.status !== 404) throw e;
      remote = null;
    }
  }
  const ids = new Map<string, string>(); // a layer's id in the file -> its id in the account
  if (!remote) {
    steps.push({
      kind: "create-template", template: file.name, detail: `new template "${file.name}"`,
      run: async () => {
        const body: any = { name: file.name };
        for (const k of ["width", "height", "background", "format"] as const) if ((file as any)[k] != null) body[k] = (file as any)[k];
        const made: any = await api.templates.create(body);
        id = made.id;
        // A new template starts without layers (or with its own default ones): clear them so the file is the whole truth.
        for (const l of (await api.templates.layers.list(id!)).data) await api.templates.layers.delete(id!, l.id as string);
      },
    });
  } else {
    const patch: Record<string, unknown> = {};
    for (const k of TEMPLATE_FIELDS) if (k in file && !same((file as any)[k], remote[k])) patch[k] = (file as any)[k];
    if (Object.keys(patch).length) steps.push({ kind: "update-template", template: id!, detail: `set ${Object.keys(patch).join(", ")}`, run: async () => { await api.templates.update(id!, patch as any); } });
  }
  const remoteById = new Map(remoteLayers.map((l) => [l.id, l]));
  for (const layer of file.layers) {
    const have = layer.id ? remoteById.get(layer.id) : undefined;
    const label = layer.name ?? layer.id ?? layer.type;
    if (have) {
      ids.set(layer.id, have.id);
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(layer)) if (!FIXED.has(k) && !same(v, have[k])) patch[k] = v;
      if (Object.keys(patch).length) steps.push({ kind: "update-layer", template: id ?? file.name, layer: label, detail: `${label}: set ${Object.keys(patch).join(", ")}`, run: async () => { await api.templates.layers.update(id!, have.id, patch as any); } });
      if ((layer.parent ?? null) !== (have.parent ?? null)) steps.push({ kind: "move-layer", template: id ?? file.name, layer: label, detail: `${label}: move to ${layer.parent ?? "the canvas"}`, run: async () => { await api.templates.layers.move(id!, have.id, { parent: layer.parent ? ids.get(layer.parent) ?? layer.parent : undefined }); } });
    } else {
      steps.push({
        kind: "create-layer", template: id ?? file.name, layer: label, detail: `add ${layer.type} "${label}"`,
        run: async () => {
          const { id: fileId, parent, ...rest } = layer;
          const made: any = await api.templates.layers.create(id!, { ...rest, ...(parent ? { parent: ids.get(parent) ?? parent } : {}) } as any);
          if (fileId) ids.set(fileId, made.id);
        },
      });
    }
  }
  if (options.prune) {
    const kept = new Set(file.layers.map((l) => l.id));
    for (const l of remoteLayers) if (!kept.has(l.id)) steps.push({ kind: "delete-layer", template: id!, layer: l.name ?? l.id, detail: `delete "${l.name ?? l.id}"`, run: async () => { await api.templates.layers.delete(id!, l.id); } });
  }
  return { steps, templateId: () => id };
}

export async function readTemplateFiles(path: string): Promise<Array<{ path: string; file: TemplateFile }>> {
  const { stat } = await import("node:fs/promises");
  const info = await stat(path);
  const paths = info.isDirectory() ? (await readdir(path)).filter((f) => f.endsWith(".json")).sort().map((f) => join(path, f)) : [path];
  const out = [];
  for (const p of paths) out.push({ path: p, file: JSON.parse(await readFile(p, "utf8")) as TemplateFile });
  return out;
}
