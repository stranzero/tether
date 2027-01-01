import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGroupId } from "../src/roblox.ts";
import { DEFAULT_SETTINGS, plan, renderNickname, templateError, type Bind, type Group } from "../src/rules.ts";

const account = { id: "1", username: "builder", displayName: "Bob" };
const bind = (b: Partial<Bind>): Bind => ({
  id: 1, guildId: "g", kind: "member", groupId: "10", groupName: "Crew", groupRoleId: null, groupRoleName: null,
  minRank: null, maxRank: null, discordRoleId: "r", nickname: null, ...b,
});
const crew = (...roles: [string, string, number][]): Map<string, Group> =>
  new Map([["10", { id: "10", name: "Crew", roles: roles.map(([id, name, rank]) => ({ id, name, rank })) }]]);
const settings = { ...DEFAULT_SETTINGS, verifiedRole: "V", unverifiedRole: "U" };
const run = (o: Partial<Parameters<typeof plan>[0]>) =>
  plan({
    binds: [], settings, account, groups: new Map(), currentRoles: new Set(), discordName: "bob_d",
    rolePosition: () => 1, ...o,
  });

test("verifying swaps the unverified role for the verified one", () => {
  assert.deepEqual(run({ currentRoles: new Set(["U", "other"]) }), { add: ["V"], remove: ["U"], nickname: "Bob (@builder)" });
});

test("someone who hasn't linked loses bound roles and keeps their nickname", () => {
  const r = run({ account: null, binds: [bind({})], currentRoles: new Set(["r", "V", "other"]) });
  assert.deepEqual(r, { add: ["U"], remove: ["r", "V"], nickname: null });
});

test("each kind of bind matches the right people, including members with several group roles", () => {
  const binds = [
    bind({ discordRoleId: "everyone" }),
    bind({ kind: "guest", discordRoleId: "guest" }),
    bind({ kind: "role", groupRoleId: "a", discordRoleId: "builder" }),
    bind({ kind: "role", groupRoleId: "b", discordRoleId: "scripter" }),
    bind({ kind: "range", minRank: 100, maxRank: 200, discordRoleId: "staff" }),
    bind({ kind: "range", minRank: 201, maxRank: 255, discordRoleId: "owner" }),
  ];
  const member = run({ binds, groups: crew(["a", "Builder", 5], ["b", "Scripter", 100]) });
  assert.deepEqual(member.add.sort(), ["V", "builder", "everyone", "scripter", "staff"]);
  assert.deepEqual(run({ binds }).add.sort(), ["V", "guest"]);
});

test("a role wanted by any bind is never removed by another", () => {
  const binds = [bind({ kind: "role", groupRoleId: "x" }), bind({ kind: "role", groupRoleId: "a" })];
  assert.deepEqual(run({ binds, groups: crew(["a", "A", 1]), currentRoles: new Set(["V", "r"]) }).remove, []);
});

test("a demoted member loses the role unless the server keeps old roles", () => {
  const input = { binds: [bind({ kind: "role", groupRoleId: "a" })], currentRoles: new Set(["V", "r"]) };
  assert.deepEqual(run(input).remove, ["r"]);
  assert.deepEqual(run({ ...input, settings: { ...settings, keepRoles: true } }).remove, []);
});

test("the nickname comes from the highest Discord role that sets one", () => {
  const binds = [
    bind({ discordRoleId: "low", nickname: "low {roblox-name}" }),
    bind({ discordRoleId: "high", nickname: "[{group-rank}] {roblox-name}" }),
    bind({ discordRoleId: "top" }),
  ];
  const r = run({ binds, groups: crew(["a", "Cadet", 1], ["b", "Captain", 9]), rolePosition: (id) => ({ low: 1, high: 2, top: 3 })[id] ?? 0 });
  assert.equal(r.nickname, "[Captain] builder");
});

test("nicknames fit Discord's limit without splitting an emoji", () => {
  const who = { account: { ...account, displayName: "x".repeat(20), username: "y".repeat(20) }, discordName: "d", groupRank: "r" };
  assert.equal(renderNickname("{smart-name}", who), "y".repeat(20));
  const cut = renderNickname("{discord-name}", { ...who, discordName: "z".repeat(31) + "😀" });
  assert.equal(cut, "z".repeat(31));
  assert.equal(renderNickname("{discord-name}", { ...who, discordName: "{roblox-id}" }), "{roblox-id}");
});

test("bad templates and group links are caught", () => {
  assert.match(templateError("{rank}")!, /don't know \{rank\}/);
  assert.equal(templateError("[{group-rank}] {smart-name}"), null);
  assert.equal(parseGroupId(" 123 "), "123");
  assert.equal(parseGroupId("https://www.roblox.com/groups/456/Some-Name#!/about"), "456");
  assert.equal(parseGroupId("https://www.roblox.com/communities/789/Name"), "789");
  assert.equal(parseGroupId("hello 12"), null);
});
