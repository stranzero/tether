// discord login first, otherwise someone could send you their link and steal your verification

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { Dashboard } from "./dashboard.ts";
import type { Store } from "./db.ts";
import { RobloxError } from "./roblox.ts";
import type { Account } from "./rules.ts";

type Visit = {
  expires: number;
  purpose: "link" | "setup";
  guildId: string | null;
  state: string;
  step: "discord" | "roblox";
  verifier: string;
  discord: { id: string; name: string } | null;
};

export type Endpoints = {
  discordAuthorize: string;
  discordToken: string;
  discordUser: string;
  robloxAuthorize: string;
  robloxToken: string;
  robloxUserinfo: string;
  robloxRevoke: string;
};

export const ENDPOINTS: Endpoints = {
  discordAuthorize: "https://discord.com/oauth2/authorize",
  discordToken: "https://discord.com/api/v10/oauth2/token",
  discordUser: "https://discord.com/api/v10/users/@me",
  robloxAuthorize: "https://apis.roblox.com/oauth/v1/authorize",
  robloxToken: "https://apis.roblox.com/oauth/v1/token",
  robloxUserinfo: "https://apis.roblox.com/oauth/v1/userinfo",
  robloxRevoke: "https://apis.roblox.com/oauth/v1/token/revoke",
};

const VISIT_MS = 10 * 60_000;
const MAX_VISITS = 20_000;
const SESSION_MS = 7 * 24 * 3600_000;
const MAX_BODY = 8192;
const SNOWFLAKE = /^\d{15,22}$/;
const random = () => randomBytes(32).toString("base64url");
const digest = (text: string) => createHash("sha256").update(text).digest();
const sameText = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

class VisitError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box;
    font: 17px/1.55 system-ui, sans-serif; background: light-dark(#f4f5f7, #15171a); color: light-dark(#1b1d21, #eceef1); }
  main { max-width: 34rem; width: 100%; }
  h1 { font-size: 1.7rem; line-height: 1.2; margin: 0 0 .6rem; }
  h2 { font-size: 1.1rem; margin: 1.6rem 0 .3rem; }
  p { margin: 0 0 .8rem; overflow-wrap: anywhere; }
  a { color: light-dark(#0b57c2, #8ab8ff); }
  video { display: block; width: 100%; aspect-ratio: 16 / 9; border-radius: 8px; margin: 0 0 1rem; background: #000; }
  main:has(video) { max-width: 60rem; }
  .button { display: inline-block; margin-top: .6rem; padding: .7rem 1.2rem; border-radius: 8px;
    background: light-dark(#1b1d21, #eceef1); color: light-dark(#fff, #15171a); text-decoration: none; font-weight: 600; }`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title === "Tether" ? title : `${title} · Tether`)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><link rel="icon" href="/logo.png">
<style>${STYLE}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

const asset = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url));

export function createWeb(
  config: Config,
  store: Store,
  dashboard: Dashboard,
  hooks: {
    ready: () => boolean;
    linked: (e: { discordId: string; account: Account; displaced: string | null; guildId: string | null }) => Promise<string>;
  },
  endpoints: Endpoints = ENDPOINTS,
) {
  const visits = new Map<string, Visit>();
  const secure = config.baseUrl.startsWith("https:");
  const prefix = secure ? "__Host-" : "";
  const cookieName = `${prefix}visit`;
  const sessionName = `${prefix}session`;
  const assets: Record<string, { type: string; body: Buffer }> = {
    "/dashboard.js": { type: "text/javascript; charset=utf-8", body: asset("dashboard.js") },
    "/logo.png": { type: "image/png", body: asset("logo.png") },
    "/dashboard.css": { type: "text/css; charset=utf-8", body: asset("dashboard.css") },
  };
  const shell = asset("dashboard.html");
  const discordRedirect = `${config.baseUrl}/discord/callback`;
  const robloxRedirect = `${config.baseUrl}/roblox/callback`;

  const sweep = setInterval(() => {
    for (const [id, visit] of visits) if (visit.expires < Date.now()) visits.delete(id);
  }, 60_000);
  sweep.unref();

  const readCookie = (req: IncomingMessage, name: string) =>
    (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

  const setCookie = (res: ServerResponse, value: string, seconds: number, name = cookieName) =>
    res.setHeader(
      "Set-Cookie",
      `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? "; Secure" : ""}`,
    );

  const redirect = (res: ServerResponse, base: string, params: Record<string, string>) => {
    res.writeHead(302, { Location: `${base}?${new URLSearchParams(params)}` }).end();
  };

  const sendPage = (res: ServerResponse, status: number, title: string, body: string) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(page(title, body));
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  };

  async function requestJson<T>(who: string, url: string, init: RequestInit): Promise<T> {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return (await res.json()) as T;
      await res.body?.cancel();
      console.error(`${who} answered ${res.status} for ${new URL(url).pathname}`);
    } catch (error) {
      console.error(`${who} request failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    throw new VisitError(`${who} didn't complete the login. Please try again in a minute.`, 502);
  }

  function startVisit(res: ServerResponse, visit: Omit<Visit, "expires">) {
    if (visits.size >= MAX_VISITS) throw new VisitError("Too many people are verifying right now. Try again shortly.", 503);
    const id = random();
    visits.set(id, { ...visit, expires: Date.now() + VISIT_MS });
    setCookie(res, id, VISIT_MS / 1000);
  }

  function takeVisit(req: IncomingMessage, url: URL, step: Visit["step"]): { visit: Visit; code: string } {
    const id = readCookie(req, cookieName);
    const visit = id ? visits.get(id) : undefined;
    if (id) visits.delete(id);
    if (!visit || visit.expires < Date.now()) {
      throw new VisitError(
        "This login expired, or it finished in a different browser from the one it started in. Please start again. If it keeps happening, copy the link into your normal browser.",
      );
    }
    if (visit.step !== step || !sameText(url.searchParams.get("state") ?? "", visit.state)) {
      throw new VisitError("This login didn't match the one you started. Run /verify again.");
    }
    if (url.searchParams.get("error") === "access_denied") {
      throw new VisitError("You cancelled the login, so nothing was linked. Run /verify if you change your mind.");
    }
    const code = url.searchParams.get("code");
    if (!code) throw new VisitError("The login didn't complete. Run /verify again.");
    return { visit, code };
  }

  function start(res: ServerResponse, url: URL, purpose: Visit["purpose"]) {
    const guild = url.searchParams.get("guild");
    const state = random();
    startVisit(res, {
      purpose,
      guildId: guild && SNOWFLAKE.test(guild) ? guild : null,
      state,
      step: "discord",
      verifier: "",
      discord: null,
    });
    redirect(res, endpoints.discordAuthorize, {
      client_id: config.discordClientId,
      redirect_uri: discordRedirect,
      response_type: "code",
      scope: "identify",
      state,
      prompt: "none",
    });
  }

  async function discordCallback(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { visit, code } = takeVisit(req, url, "discord");
    const token = await requestJson<{ access_token: string }>("Discord", endpoints.discordToken, {
      method: "POST",
      body: new URLSearchParams({
        client_id: config.discordClientId,
        client_secret: config.discordClientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: discordRedirect,
      }),
    });
    const user = await requestJson<{ id: string; username: string }>("Discord", endpoints.discordUser, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (!SNOWFLAKE.test(user.id)) throw new VisitError("Discord didn't say who you are. Please try again.", 502);

    if (visit.purpose === "setup") {
      const token = random();
      store.saveSession(digest(token).toString("hex"), { id: user.id, name: user.username }, Date.now() + SESSION_MS);
      setCookie(res, token, SESSION_MS / 1000, sessionName);
      res.writeHead(302, { Location: visit.guildId ? `/dashboard/${visit.guildId}` : "/dashboard" }).end();
      return;
    }

    const state = random();
    const verifier = random();
    startVisit(res, {
      purpose: "link",
      guildId: visit.guildId,
      state,
      step: "roblox",
      verifier,
      discord: { id: user.id, name: user.username },
    });
    redirect(res, endpoints.robloxAuthorize, {
      client_id: config.robloxClientId,
      redirect_uri: robloxRedirect,
      response_type: "code",
      scope: "openid profile",
      state,
      code_challenge: digest(verifier).toString("base64url"),
      code_challenge_method: "S256",
      // roblox errors if prompt leaves out consent
    });
  }

  async function robloxCallback(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { visit, code } = takeVisit(req, url, "roblox");
    setCookie(res, "", 0);
    const discord = visit.discord!;
    const client = { client_id: config.robloxClientId, client_secret: config.robloxClientSecret };
    const token = await requestJson<{ access_token: string; refresh_token?: string }>("Roblox", endpoints.robloxToken, {
      method: "POST",
      body: new URLSearchParams({ ...client, grant_type: "authorization_code", code, code_verifier: visit.verifier }),
    });
    type UserInfo = { sub: string; preferred_username?: string; nickname?: string };
    const info = await requestJson<UserInfo>("Roblox", endpoints.robloxUserinfo, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (!/^\d+$/.test(info.sub) || !info.preferred_username) {
      throw new VisitError("Roblox didn't say who you are. Please try again.", 502);
    }

    if (token.refresh_token) {
      fetch(endpoints.robloxRevoke, {
        method: "POST",
        body: new URLSearchParams({ ...client, token: token.refresh_token }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => console.error("Could not revoke a Roblox token"));
    }

    const account: Account = {
      id: info.sub,
      username: info.preferred_username,
      displayName: info.nickname || info.preferred_username,
    };
    const displaced = store.saveLink(discord.id, account);
    const note = await hooks.linked({ discordId: discord.id, account, displaced, guildId: visit.guildId });
    sendPage(
      res,
      200,
      "You're verified",
      `<p>Discord <strong>${escapeHtml(discord.name)}</strong> is now linked to Roblox <strong>${escapeHtml(account.username)}</strong>.</p>
       <p>${escapeHtml(note)}</p>`,
    );
  }

  function api(req: IncomingMessage, res: ServerResponse, path: string) {
    if (!config.apiKey) return sendJson(res, 404, { error: "not found" });
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!key || !sameText(key, config.apiKey)) return sendJson(res, 401, { error: "bad api key" });
    const [, kind, id] = /^\/api\/(discord|roblox)\/(\d{1,22})$/.exec(path) ?? [];
    if (!kind || !id) return sendJson(res, 404, { error: "not found" });
    const link = kind === "discord" ? store.linkByDiscord(id) : store.linkByRoblox(id);
    if (!link) return sendJson(res, 200, { verified: false });
    sendJson(res, 200, {
      verified: true,
      discordID: link.discordId,
      robloxID: link.id,
      robloxUsername: link.username,
      robloxDisplayName: link.displayName,
    });
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) throw new VisitError("That request is too big.", 413);
      chunks.push(chunk);
    }
    try {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
    } catch {
    }
    throw new VisitError("That request couldn't be read.");
  }

  async function dashboardApi(req: IncomingMessage, res: ServerResponse, path: string) {
    try {
      const token = readCookie(req, sessionName);
      const hash = token ? digest(token).toString("hex") : "";
      const user = token ? store.session(hash) : null;
      if (!user) return sendJson(res, 401, { error: "Please log in again." });
      if (req.method === "POST" && req.headers.origin !== config.baseUrl) return sendJson(res, 403, { error: "Wrong origin." });
      if (!hooks.ready()) return sendJson(res, 503, { error: "The bot is still connecting to Discord. Try again in a moment." });

      const [, guildId, action] = /^\/dashboard\/api\/server\/(\d{15,22})(?:\/([a-z-]+))?$/.exec(path) ?? [];
      let reply = { status: 404, body: { error: "Not found." } as unknown };
      if (req.method === "POST" && path === "/dashboard/api/logout") {
        store.deleteSession(hash);
        setCookie(res, "", 0, sessionName);
        reply = { status: 200, body: {} };
      } else if (req.method === "GET" && path === "/dashboard/api/servers") reply = await dashboard.servers(user);
      else if (req.method === "GET" && guildId && !action) reply = await dashboard.server(user.id, guildId);
      else if (req.method === "POST" && guildId && action) reply = await dashboard.act(user.id, guildId, action, await readBody(req));
      sendJson(res, reply.status, reply.body);
    } catch (error) {
      if (error instanceof VisitError) return sendJson(res, error.status, { error: error.message });
      if (error instanceof RobloxError) return sendJson(res, 502, { error: "Roblox isn't answering right now. Try again in a minute." });
      console.error("Dashboard request failed:", error);
      sendJson(res, 500, { error: "Something went wrong on our side. Please try again." });
    }
  }

  const demoFile = join(config.stateDir, "demo.mp4");

  function sendDemo(req: IncomingMessage, res: ServerResponse) {
    const { size } = statSync(demoFile);
    const [, from = "", to = ""] = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "") ?? [];
    const partial = from !== "" || to !== "";
    const start = from !== "" ? Number(from) : to !== "" ? Math.max(0, size - Number(to)) : 0;
    const end = from !== "" && to !== "" ? Math.min(Number(to), size - 1) : size - 1;
    if (start > end) return void res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    res.writeHead(partial ? 206 : 200, {
      "Content-Type": "video/mp4",
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      ...(partial && { "Content-Range": `bytes ${start}-${end}/${size}` }),
    });
    createReadStream(demoFile, { start, end }).on("error", () => res.destroy()).pipe(res);
  }

  function dashboardPage(res: ServerResponse) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' https://cdn.discordapp.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(shell);
  }

  const contact = config.contact
    ? `<h2>Contact</h2><p>${escapeHtml(config.contact)}</p>`
    : "";

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/dashboard/api/")) return dashboardApi(req, res, url.pathname);
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    if (url.pathname.startsWith("/api/")) return api(req, res, url.pathname);
    const file = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
    if (file) return void res.writeHead(200, { "Content-Type": file.type }).end(file.body);
    if (/^\/dashboard(\/\d{15,22})?$/.test(url.pathname)) {
      const token = readCookie(req, sessionName);
      if (token && store.session(digest(token).toString("hex"))) return dashboardPage(res);
      const guild = url.pathname.split("/")[2];
      return void res.writeHead(302, { Location: guild ? `/login?guild=${guild}` : "/login" }).end();
    }
    if (url.pathname === "/demo.mp4" && existsSync(demoFile)) return sendDemo(req, res);
    if (url.pathname === "/demo" && existsSync(demoFile)) {
      return sendPage(res, 200, "Tether demo", `<p>How linking a Roblox account with Tether works.</p>
        <video controls playsinline preload="metadata" src="/demo.mp4"></video><p><a href="/">Tether</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>`);
    }
    switch (url.pathname) {
      case "/":
        return sendPage(res, 200, "Tether", `<p>Link your Roblox account to your Discord account to get your roles.</p>
          <p><a class="button" href="/start">Link my account</a></p><p>Run a Discord server? <a href="/dashboard">Set it up here</a>.</p><p><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>`);
      case "/start":
        return start(res, url, "link");
      case "/login":
        return start(res, url, "setup");
      case "/discord/callback":
        return discordCallback(req, res, url);
      case "/roblox/callback":
        return robloxCallback(req, res, url);
      case "/healthz":
        return sendJson(res, hooks.ready() ? 200 : 503, { ok: hooks.ready() });
      case "/privacy":
        return sendPage(res, 200, "Privacy", `<p>Tether is a Discord bot that links a Roblox account to a Discord account so that Discord servers can give out the right roles.</p>
          <h2>What is stored</h2><p>Your Discord user ID, your Roblox user ID, username and display name, and the date you linked them. If you log in to set up a server, your Discord username is kept with that login for up to 7 days. Your Roblox login details are never seen, and the access Roblox grants is used once to read your name and then handed back.</p>
          <h2>Who can see it</h2><p>Members of Discord servers using this bot can look up which Roblox account you linked.${config.apiKey ? " It may also be used by Roblox games run by the same owner." : ""} It is not sold or used for advertising.</p>
          <h2>Deleting it</h2><p>Run <strong>/unlink</strong> in any server with the bot. The link is deleted straight away. A server may have its own log of when you linked, and backups can keep a copy for a while.</p>${contact}`);
      case "/terms":
        return sendPage(res, 200, "Terms", `<p>Only link a Roblox account that belongs to you. Don't try to break the service or use it to pretend to be someone else.</p>
          <p>The service is provided as it is and may change or stop at any time. Servers using the bot decide their own roles and rules. Tether is not made or endorsed by Roblox or Discord.</p>${contact}`);
      default:
        return sendPage(res, 404, "Page not found", `<p>There's nothing here.</p>`);
    }
  }

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    route(req, res).catch((error: unknown) => {
      if (!(error instanceof VisitError)) console.error("Web request failed:", error);
      if (res.headersSent) return void res.end();
      const known = error instanceof VisitError;
      sendPage(
        res,
        known ? error.status : 500,
        "That didn't work",
        `<p>${escapeHtml(known ? error.message : "Something went wrong on our side. Please try again in a minute.")}</p>`,
      );
    });
  });
  server.on("close", () => clearInterval(sweep));
  return server;
}
