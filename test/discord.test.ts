import assert from "node:assert/strict";
import { test } from "node:test";
import { ApplicationCommandOptionType, type Client } from "discord.js";
import { COMMANDS, createCommands } from "../src/commands.ts";
import type { Config } from "../src/config.ts";
import { openStore } from "../src/db.ts";
import { createAdmin } from "../src/admin.ts";
import { RobloxError } from "../src/roblox.ts";
import { createSync } from "../src/sync.ts";
import { fakeGuild, fakeMember, fakeRoblox as roblox } from "./fakes.ts";

const bind = (discordRoleId: string, groupRoleId: string) => ({
  guildId: "g", kind: "role" as const, groupId: "10", groupName: "Crew", groupRoleId, groupRoleName: "x",
  minRank: null, maxRank: null, discordRoleId, nickname: null,
});

test("commands are well formed: required options come before optional ones", () => {
  const check = (options: readonly { type: number; required?: boolean; name: string; options?: unknown }[] = []) => {
    const flags = options.filter((o) => o.type > ApplicationCommandOptionType.SubcommandGroup).map((o) => o.required === true);
    assert.deepEqual(flags, [...flags].sort((a, b) => Number(b) - Number(a)));
    for (const o of options) check(o.options as never);
  };
  for (const c of COMMANDS) check((c as { options?: never }).options);
  assert.equal(new Set(COMMANDS.map((c) => c.name)).size, COMMANDS.length);
});

test("sync applies changes, updates a renamed account and reports roles it can't give", async () => {
  const store = openStore(":memory:");
  store.saveLink("5", { id: "77", username: "old", displayName: "old" });
  store.saveBind(bind("Staff", "2"));
  store.saveBind(bind("AboveBot", "2"));
  store.saveBind(bind("Member", "1"));
  const { member, calls } = fakeMember(["Member", "Admin"]);
  const result = await createSync({} as Client, store, roblox()).member(member);
  assert.deepEqual(calls, ["+Staff", "-Member", "nick newname"]);
  assert.match(result.problems.join(), /AboveBot/);
  assert.equal(store.linkByDiscord("5")!.username, "newname");
});

test("nobody loses roles when Roblox is down", async () => {
  const store = openStore(":memory:");
  store.saveLink("5", { id: "77", username: "old", displayName: "old" });
  store.saveBind(bind("Staff", "2"));
  const { member, calls } = fakeMember(["Staff"]);
  const down = roblox({ userGroups: async () => { throw new RobloxError("down"); } });
  await assert.rejects(createSync({} as Client, store, down).member(member), RobloxError);
  assert.deepEqual(calls, []);
});

async function runBind(sub: string, values: Record<string, unknown>, who: { top: number; staff?: boolean; owner?: boolean }) {
  const store = openStore(":memory:");
  const guild = fakeGuild();
  const { member } = fakeMember([], guild, { id: who.owner ? "owner" : "5", top: who.top, staff: who.staff ?? true });
  let said = "";
  const reply = async (b: { embeds: { data: { description?: string } }[] }) => void (said = b.embeds[0]!.data.description ?? "");
  const i = {
    commandName: "bind", guildId: "g", user: member.user, member, guild, deferred: false, replied: false,
    memberPermissions: member.permissions,
    options: {
      getSubcommand: () => sub, getString: (n: string) => values[n] ?? null, getInteger: (n: string) => values[n] ?? null,
      getBoolean: (n: string) => values[n] ?? null, getRole: (n: string) => guild.roles.cache.get(values[n] as string),
    },
    inCachedGuild: () => true, isAutocomplete: () => false, isChatInputCommand: () => true, isRepliable: () => true,
    async deferReply() { i.deferred = true; }, editReply: reply, reply,
  };
  const rbx = roblox();
  const sync = createSync({} as Client, store, rbx);
  const admin = createAdmin({} as Client, store, rbx, sync);
  await createCommands({ baseUrl: "https://x" } as Config, store, rbx, sync, admin)(i as never);
  return { said, binds: store.binds("g") };
}

test("binding works by rank name, and the base Member role means everyone", async () => {
  const staff = await runBind("rank", { group: "10", rank: "staff", role: "Staff" }, { top: 30 });
  assert.deepEqual([staff.binds[0]!.kind, staff.binds[0]!.groupRoleId], ["role", "2"]);
  const base = await runBind("rank", { group: "10", rank: "id:base", role: "Member" }, { top: 30 });
  assert.equal(base.binds[0]!.kind, "member");
  const missing = await runBind("rank", { group: "10", rank: "nope", role: "Staff" }, { top: 30 });
  assert.match(missing.said, /no role called/);
});

test("staff can't bind a role at or above their own, but the owner can", async () => {
  const values = { group: "10", role: "Admin" };
  const blocked = await runBind("everyone", values, { top: 40 });
  assert.match(blocked.said, /isn't below your own/);
  assert.equal(blocked.binds.length, 0);
  assert.equal((await runBind("everyone", values, { top: 1, owner: true })).binds.length, 1);
  const whole = await runBind("whole-group", { group: "10" }, { top: 3 });
  assert.deepEqual(whole.binds.map((b) => b.discordRoleId), ["Member"]);
});

test("people without staff permissions can't bind", async () => {
  const r = await runBind("everyone", { group: "10", role: "Member" }, { top: 99, staff: false });
  assert.match(r.said, /Manage Server/);
  assert.equal(r.binds.length, 0);
});
