import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { openStore, type Store } from "../src/db.ts";
import { createAdmin } from "../src/admin.ts";
import { createDashboard } from "../src/dashboard.ts";
import { createSync } from "../src/sync.ts";
import { createWeb } from "../src/web.ts";
import { fakeClient, fakeGuild, fakeMember, fakeRoblox } from "./fakes.ts";

const GUILD = "200000000000000001";
const OTHER = "200000000000000002";
const ALICE = "100000000000000001";
const MALLORY = "100000000000000002";
const API_KEY = "k".repeat(32);
const STATE = mkdtempSync(join(tmpdir(), "tether-"));
const listen = (s: Server) =>
  new Promise<string>((done) => s.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

let challenge = "";
let revoked: string[] = [];
let robloxDown = false;
const provider = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const form = new URLSearchParams(body);
  const json = (status: number, data: unknown) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  const bearer = req.headers.authorization?.slice(7) ?? "";
  if (req.url === "/d/token") return json(form.get("client_secret") === "ds" ? 200 : 401, { access_token: form.get("code") });
  if (req.url === "/d/user") return json(200, { id: bearer, username: "<b>al</b>" });
  if (req.url === "/r/token") {
    const ok = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === challenge;
    if (robloxDown || !ok || form.get("client_secret") !== "rs") return json(400, {});
    return json(200, { access_token: form.get("code"), refresh_token: `refresh-${form.get("code")}` });
  }
  if (req.url === "/r/userinfo") return json(200, { sub: bearer, preferred_username: `user${bearer}`, nickname: "Disp" });
  if (req.url === "/r/revoke") revoked.push(form.get("token") ?? "");
  json(200, {});
});

let base = "";
let web: Server;
let store: Store;
let events: unknown[] = [];

before(async () => {
  const p = await listen(provider);
  const config = loadConfig({
    DISCORD_TOKEN: "t", DISCORD_CLIENT_ID: "dc", DISCORD_CLIENT_SECRET: "ds", ROBLOX_CLIENT_ID: "rc",
    ROBLOX_CLIENT_SECRET: "rs", BASE_URL: "http://localhost:1", API_KEY, STATE,
  });
  store = openStore(":memory:");
  const [guild, other] = [fakeGuild(GUILD), fakeGuild(OTHER, "Second")];
  fakeMember([], guild, { id: ALICE, top: 30, staff: true });
  fakeMember([], other, { id: ALICE, top: 30, staff: true });
  fakeMember([], guild, { id: MALLORY, top: 1, staff: false });
  const client = fakeClient(guild, other);
  const roblox = fakeRoblox();
  const sync = createSync(client, store, roblox);
  const dashboard = createDashboard("dc", store, roblox, createAdmin(client, store, roblox, sync));
  web = createWeb(config, store, dashboard, { ready: () => true, linked: async (e) => (events.push(e), "Roles ready.") }, {
    discordAuthorize: "https://discord.test/auth", discordToken: `${p}/d/token`, discordUser: `${p}/d/user`,
    robloxAuthorize: "https://roblox.test/auth", robloxToken: `${p}/r/token`, robloxUserinfo: `${p}/r/userinfo`,
    robloxRevoke: `${p}/r/revoke`,
  });
  base = await listen(web);
});
after(() => { web.close(); provider.close(); });
beforeEach(() => { events = []; revoked = []; robloxDown = false; store.deleteLink(ALICE); store.deleteLink(MALLORY); });

class Browser {
  cookie = "";
  async get(path: string) {
    const res = await fetch(base + path, { redirect: "manual", headers: this.cookie ? { cookie: this.cookie } : {} });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!;
    const location = res.headers.get("location");
    const query = location ? new URL(location, base).searchParams : new URLSearchParams();
    if (query.has("code_challenge")) challenge = query.get("code_challenge")!;
    return { status: res.status, query, location, text: await res.text(), set };
  }
  async login(discordId: string) {
    const first = await this.get(`/login?guild=${GUILD}`);
    return this.get(`/discord/callback?code=${discordId}&state=${first.query.get("state")}`);
  }
  async post(path: string, body: unknown, origin = "http://localhost:1") {
    const res = await fetch(base + path, { method: "POST", headers: { cookie: this.cookie, origin }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  async toRoblox(discordId: string, guild = "") {
    const first = await this.get(`/start${guild}`);
    return this.get(`/discord/callback?code=${discordId}&state=${first.query.get("state")}`);
  }
}

test("a full login links the accounts, then hands Roblox access back", async () => {
  const b = new Browser();
  const first = await b.get(`/start?guild=${MALLORY}`);
  assert.equal(first.query.get("scope"), "identify");
  assert.match(first.set!, /HttpOnly; SameSite=Lax/);
  const second = await b.get(`/discord/callback?code=${ALICE}&state=${first.query.get("state")}`);
  assert.ok(second.location!.startsWith("https://roblox.test/auth?"));
  assert.equal(second.query.get("scope"), "openid profile");
  assert.equal(second.query.get("code_challenge_method"), "S256");
  assert.equal(second.query.has("prompt"), false);
  const done = await b.get(`/roblox/callback?code=55&state=${second.query.get("state")}`);
  assert.equal(done.status, 200);
  assert.match(done.text, /user55/);
  assert.ok(!done.text.includes("<b>al</b>"), "names are escaped");
  const link = store.linkByDiscord(ALICE)!;
  assert.deepEqual([link.id, link.username, link.displayName], ["55", "user55", "Disp"]);
  assert.deepEqual(events, [
    { discordId: ALICE, account: { id: "55", username: "user55", displayName: "Disp" }, displaced: null, guildId: MALLORY },
  ]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(revoked, ["refresh-55"]);
});

test("a login link sent to someone else can't link their Roblox account", async () => {
  const mallory = new Browser();
  const atRoblox = await mallory.toRoblox(MALLORY);
  const victim = new Browser();
  const res = await victim.get(`/roblox/callback?code=55&state=${atRoblox.query.get("state")}`);
  assert.equal(res.status, 400);
  assert.equal(store.linkByRoblox("55"), null);
});

test("a wrong state, a replay, a skipped step and a cancel all link nothing", async () => {
  const b = new Browser();
  await b.toRoblox(ALICE);
  assert.equal((await b.get("/roblox/callback?code=55&state=wrong")).status, 400);

  const c = new Browser();
  const first = await c.get("/start");
  assert.equal((await c.get(`/roblox/callback?code=55&state=${first.query.get("state")}`)).status, 400);

  const d = new Browser();
  const r = await d.toRoblox(ALICE);
  const cancelled = await d.get(`/roblox/callback?error=access_denied&state=${r.query.get("state")}`);
  assert.match(cancelled.text, /cancelled/);
  assert.equal(store.linkByDiscord(ALICE), null);

  const e = new Browser();
  const ok = await e.toRoblox(ALICE);
  const kept = e.cookie;
  const url = `/roblox/callback?code=55&state=${ok.query.get("state")}`;
  assert.equal((await e.get(url)).status, 200);
  e.cookie = kept;
  assert.equal((await e.get(url)).status, 400);
});

test("a Roblox failure is explained and links nothing", async () => {
  robloxDown = true;
  const b = new Browser();
  const r = await b.toRoblox(ALICE);
  const res = await b.get(`/roblox/callback?code=55&state=${r.query.get("state")}`);
  assert.equal(res.status, 502);
  assert.equal(store.linkByDiscord(ALICE), null);
});

test("a Roblox account moves when it's linked to a new Discord account", () => {
  const account = { id: "9", username: "u", displayName: "u" };
  assert.equal(store.saveLink(ALICE, account), null);
  assert.equal(store.saveLink(MALLORY, account), ALICE);
  assert.equal(store.linkByDiscord(ALICE), null);
  assert.equal(store.saveLink(MALLORY, { ...account, id: "10" }), null);
  assert.equal(store.linkByRoblox("9"), null);
});

test("the lookup API needs the key", async () => {
  store.saveLink(ALICE, { id: "9", username: "u", displayName: "d" });
  assert.equal((await fetch(`${base}/api/discord/${ALICE}`)).status, 401);
  const headers = { authorization: `Bearer ${API_KEY}` };
  const found = await (await fetch(`${base}/api/roblox/9`, { headers })).json();
  assert.equal((found as { discordID: string }).discordID, ALICE);
  assert.deepEqual(await (await fetch(`${base}/api/roblox/1`, { headers })).json(), { verified: false });
});

const API = `/dashboard/api/server/${GUILD}`;

test("the setup pages need a login, and the Discord login leads back to the right server", async () => {
  const b = new Browser();
  assert.equal((await b.get(`/dashboard/${GUILD}`)).location, `/login?guild=${GUILD}`);
  assert.equal((await b.get(API)).status, 401);
  const done = await b.login(ALICE);
  assert.equal(done.location, `/dashboard/${GUILD}`);
  assert.match((await b.get(`/dashboard/${GUILD}`)).text, /dashboard\.js/);
  const list = JSON.parse((await b.get("/dashboard/api/servers")).text);
  assert.deepEqual(list.servers.map((s: { id: string }) => s.id), [GUILD, OTHER]);
  const cookie = b.cookie;
  assert.equal((await b.post("/dashboard/api/logout", {})).status, 200);
  b.cookie = cookie;
  assert.equal((await b.get(API)).status, 401, "the old cookie stops working");
});

test("someone who isn't staff can't see or change a server", async () => {
  const b = new Browser();
  await b.login(MALLORY);
  assert.deepEqual(JSON.parse((await b.get("/dashboard/api/servers")).text).servers, []);
  assert.equal((await b.get(API)).status, 404);
  assert.equal((await b.post(`${API}/bind`, { groupId: "10", kind: "member", roleId: "1005" })).status, 404);
  assert.equal(store.binds(GUILD).length, 0);
});

test("another website can't make changes with someone's login", async () => {
  const b = new Browser();
  await b.login(ALICE);
  assert.equal((await b.post(`${API}/bind`, { groupId: "10", kind: "member", roleId: "1005" }, "https://evil.test")).status, 403);
  assert.equal(store.binds(GUILD).length, 0);
});

test("a server can be set up from the website, then copied to a second one", async () => {
  const b = new Browser();
  await b.login(ALICE);
  const found = await b.post(`${API}/group`, { group: "https://www.roblox.com/communities/10/Crew" });
  assert.deepEqual(found.body.ranks.map((r: { name: string }) => r.name), ["Staff", "Member"]);
  assert.match((await b.post(`${API}/group`, { group: "999" })).body.error, /can't find/);

  const high = await b.post(`${API}/bind`, { groupId: "10", kind: "role", rankId: "2", roleId: "1040" });
  assert.equal(high.status, 400);
  assert.equal(high.body.error, "Admin isn't below your own highest role, so you can't use it.");

  const one = await b.post(`${API}/bind`, { groupId: "10", kind: "role", rankId: "2", roleId: "1005" });
  assert.equal(one.body.binds[0].label, "Staff");
  const made = await b.post(`${API}/bind`, { groupId: "10", kind: "guest", roleId: null });
  assert.ok(made.body.roles.some((r: { name: string }) => r.name === "Not in Crew"), "a missing role is created");
  const matched = await b.post(`${API}/match`, { groupId: "10", create: false });
  assert.equal(matched.body.notes[0], "Set up 2 of 2 ranks.");
  assert.equal(matched.body.binds.length, 3, "matching again adds no duplicates");
  const set = await b.post(`${API}/settings`, { verifiedRole: "1001", nickname: "[{group-rank}] {roblox-name}" });
  assert.equal(set.body.settings.verifiedRole, "1001");
  assert.match((await b.post(`${API}/settings`, { nickname: "{nope}" })).body.error, /don't know/);

  const copied = await b.post(`/dashboard/api/server/${OTHER}/copy`, { from: GUILD });
  assert.equal(copied.body.notes[0], "Copied 3 role rules from First.");
  assert.equal(copied.body.settings.nickname, "[{group-rank}] {roblox-name}");

  const removed = await b.post(`${API}/remove-group`, { groupId: "10" });
  assert.equal(removed.body.binds.length, 0);
  assert.equal(store.binds(OTHER).length, 3, "the second server keeps its own copy");
});

test("the demo video appears once there is one, and can be fetched in pieces", async () => {
  assert.equal((await fetch(`${base}/demo`)).status, 404);
  writeFileSync(join(STATE, "demo.mp4"), "0123456789");
  assert.match(await (await fetch(`${base}/demo`)).text(), /<video/);
  const get = async (range: string) => {
    const res = await fetch(`${base}/demo.mp4`, { headers: range ? { range } : {} });
    return [res.status, res.headers.get("content-range"), await res.text()];
  };
  assert.deepEqual(await get(""), [200, null, "0123456789"]);
  assert.deepEqual(await get("bytes=2-4"), [206, "bytes 2-4/10", "234"]);
  assert.deepEqual(await get("bytes=7-"), [206, "bytes 7-9/10", "789"]);
  assert.deepEqual(await get("bytes=-3"), [206, "bytes 7-9/10", "789"]);
  assert.deepEqual(await get("bytes=50-"), [416, "bytes */10", ""]);
});
