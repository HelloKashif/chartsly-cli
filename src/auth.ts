import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

/** What `chartsly auth login` keeps: a sign-in's tokens, or a key given with --with-token. */
export interface Credentials {
  /** The API's address these were made for, such as https://chartsly.com/api. */
  api: string;
  /** A key given with --with-token; it does not expire. */
  api_key?: string;
  /** From signing in in the browser (OAuth): a key that lasts an hour and the token that renews it. */
  client_id?: string;
  access_token?: string;
  refresh_token?: string;
  /** When access_token stops working, in milliseconds since 1970. */
  expires_at?: number;
  /** The team signed in to, for `auth status`. */
  team?: string;
}

export const DEFAULT_API = "https://chartsly.com/api";
const CLIENT_NAME = "Chartsly CLI";

/** The folder the sign-in is kept in: $CHARTSLY_CONFIG_DIR, else the OS's config folder. */
export function configDir(): string {
  if (process.env.CHARTSLY_CONFIG_DIR) return process.env.CHARTSLY_CONFIG_DIR;
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "chartsly");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "chartsly");
}

const file = () => join(configDir(), "auth.json");

export async function load(): Promise<Credentials | null> {
  try {
    return JSON.parse(await readFile(file(), "utf8"));
  } catch {
    return null;
  }
}

/** Writes the credentials readable by this user only (0600, in a 0700 folder). */
export async function save(c: Credentials): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeFile(file(), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  await chmod(file(), 0o600);
}

export async function clear(): Promise<boolean> {
  const had = (await load()) !== null;
  await rm(file(), { force: true });
  return had;
}

/** The site an API address belongs to: https://chartsly.com for https://chartsly.com/api. */
export const siteOf = (api: string) => api.replace(/\/+$/, "").replace(/\/api$/, "");

const b64url = (b: Buffer) => b.toString("base64url");

class AuthError extends Error {}
export { AuthError };

async function post(url: string, body: Record<string, unknown>, form = false): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json", "user-agent": "chartsly-cli" },
    body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new AuthError(json.error_description ?? json.error?.message ?? json.error ?? `${url} answered ${res.status}`);
  return json;
}

/** Opens an address in the browser: $BROWSER when set, else the OS's opener. Never throws. */
export function openInBrowser(url: string): void {
  const [cmd, args] = process.env.BROWSER
    ? [process.env.BROWSER, [url]]
    : process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The address is printed too, so a person can open it themselves.
  }
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0"><div style="text-align:center"><h1 style="font-size:22px">${title}</h1><p>${text}</p></div>`;

/**
 * Signs in through the browser (OAuth 2.1 with PKCE, as `gh auth login` does): registers the CLI
 * as an app, waits on a loopback address for the browser to come back with a code, and trades the
 * code for a key that lasts an hour and a refresh token.
 */
export async function browserLogin(api: string, say: (line: string) => void, timeoutMs = 5 * 60_000): Promise<Credentials> {
  const site = siteOf(api);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));

  const server = createServer();
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", () => ok()));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  try {
    const { client_id } = await post(`${site}/api/oauth/register`, { client_name: CLIENT_NAME, redirect_uris: ["http://127.0.0.1/callback"] });
    const authorize = new URL(`${site}/api/oauth/authorize`);
    for (const [k, v] of Object.entries({ response_type: "code", client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state })) authorize.searchParams.set(k, v);

    const code = new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new AuthError("No answer from the browser in 5 minutes. Run chartsly auth login again.")), timeoutMs);
      server.on("request", (req, res) => {
        const u = new URL(req.url ?? "/", redirectUri);
        if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const done = (status: number, title: string, text: string, result: () => void) => {
          res.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" }).end(PAGE(title, text));
          clearTimeout(timer);
          result();
        };
        const iss = u.searchParams.get("iss");
        if (u.searchParams.get("state") !== state || (iss !== null && iss !== site)) return done(400, "This sign-in is not the one the CLI started", "Run chartsly auth login again.", () => fail(new AuthError("The browser came back from another sign-in. Run chartsly auth login again.")));
        const error = u.searchParams.get("error");
        if (error) return done(200, "Not connected", "You can close this tab.", () => fail(new AuthError(error === "access_denied" ? "The sign-in was cancelled in the browser." : `The sign-in failed: ${error}.`)));
        done(200, "Chartsly CLI is connected", "You can close this tab and go back to your terminal.", () => ok(u.searchParams.get("code") ?? ""));
      });
    });

    say(`Opening ${site} in your browser to approve the Chartsly CLI.`);
    say(`If it does not open, go to:\n  ${authorize}`);
    openInBrowser(authorize.toString());
    const token = await post(`${site}/api/oauth/token`, { grant_type: "authorization_code", code: await code, code_verifier: verifier, redirect_uri: redirectUri, client_id }, true);
    return { api, client_id, access_token: token.access_token, refresh_token: token.refresh_token, expires_at: Date.now() + (token.expires_in ?? 3600) * 1000 };
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

/**
 * The key the stored sign-in gives, renewed first when it ends within a minute. A refresh token
 * works once, so another chartsly that renewed it first is read back from the file.
 */
export async function storedKey(c: Credentials): Promise<string | undefined> {
  if (c.api_key) return c.api_key;
  if (!c.access_token) return undefined;
  if ((c.expires_at ?? 0) > Date.now() + 60_000) return c.access_token;
  try {
    const token = await post(`${siteOf(c.api)}/api/oauth/token`, { grant_type: "refresh_token", refresh_token: c.refresh_token ?? "", client_id: c.client_id ?? "" }, true);
    const renewed = { ...c, access_token: token.access_token, refresh_token: token.refresh_token, expires_at: Date.now() + (token.expires_in ?? 3600) * 1000 };
    await save(renewed);
    return renewed.access_token;
  } catch (e) {
    const now = await load();
    if (now?.access_token && now.access_token !== c.access_token && (now.expires_at ?? 0) > Date.now()) return now.access_token;
    throw new AuthError(`Your sign-in has ended (${(e as Error).message}). Run chartsly auth login.`);
  }
}
