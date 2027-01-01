import { ChannelType, Collection, PermissionsBitField, type Client, type Guild, type GuildMember } from "discord.js";
import type { Roblox } from "../src/roblox.ts";

const crew = {
  id: "10", name: "Crew",
  roles: [
    { id: "base", name: "Member", rank: 1, isBase: true },
    { id: "1", name: "Member", rank: 1, isBase: false },
    { id: "2", name: "Staff", rank: 200, isBase: false },
  ],
};

export const fakeRoblox = (over: Partial<Roblox> = {}): Roblox => ({
  user: async (id) => ({ id, username: "newname", displayName: "newname" }),
  userGroups: async () => new Map([["10", { id: "10", name: "Crew", roles: [{ id: "2", name: "Staff", rank: 200 }] }]]),
  group: async (id) => (id === "10" ? crew : null),
  ...over,
});

const fakeRole = (id: string, name: string, position: number) => ({
  id, name, position, editable: position < 50, managed: false, color: 0, hexColor: "#000000",
  comparePositionTo: (o: { position: number }) => position - o.position,
});

export function fakeGuild(id = "g", name = "First"): Guild {
  const wanted: [string, number][] = [["Staff", 5], ["Member", 2], ["V", 1], ["Admin", 40], ["AboveBot", 90]];
  const roles = new Collection(
    wanted.map(([n, p]) => fakeRole(id === "g" ? n : String(1000 + p), n, p)).map((r) => [r.id, r]),
  );
  let next = 5000;
  const members = new Collection<string, unknown>();
  const everything = { permissionsFor: () => new PermissionsBitField(PermissionsBitField.All) };
  const guild = {
    id, name, ownerId: "owner", memberCount: 3, iconURL: () => null,
    roles: {
      cache: roles,
      create: async (o: { name: string }) => {
        const role = fakeRole(String(next++), o.name, 1);
        roles.set(role.id, role);
        return role;
      },
    },
    channels: {
      cache: new Collection([["3001", { id: "3001", name: "verify", type: ChannelType.GuildText, parent: null, rawPosition: 0, ...everything }]]),
    },
    members: {
      me: { permissions: new PermissionsBitField(PermissionsBitField.All) },
      fetch: async (who: string) => members.get(who) ?? Promise.reject(new Error("unknown member")),
      cache: members,
    },
  };
  return guild as unknown as Guild;
}

export function fakeMember(held: string[], guild = fakeGuild(), who = { id: "5", top: 30, staff: false }) {
  const calls: string[] = [];
  const member = {
    id: who.id, nickname: null, manageable: true, user: { id: who.id, username: "disc" }, guild,
    permissions: new PermissionsBitField(who.staff ? ["ManageGuild", "ManageRoles"] : []),
    roles: {
      highest: { position: who.top },
      cache: new Map(held.map((name) => [name, {}])),
      add: async (id: string) => calls.push(`+${id}`),
      remove: async (id: string) => calls.push(`-${id}`),
    },
    setNickname: async (n: string) => calls.push(`nick ${n}`),
  } as unknown as GuildMember;
  guild.members.cache.set(member.id, member);
  return { member, calls };
}

export const fakeClient = (...guilds: Guild[]) =>
  ({ guilds: { cache: new Collection(guilds.map((g) => [g.id, g])) }, channels: { cache: new Collection() } }) as unknown as Client;
