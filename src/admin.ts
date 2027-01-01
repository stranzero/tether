import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  escapeMarkdown,
  type Client,
  type Guild,
  type GuildMember,
  type Role,
} from "discord.js";
import type { Store } from "./db.ts";
import { parseGroupId, type GroupInfo, type Roblox } from "./roblox.ts";
import { templateError, type Bind, type Settings } from "./rules.ts";
import type { Sync } from "./sync.ts";

export const STAFF = PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ManageRoles;
export const GREEN = 0x2e9e5b;
const POSTING = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

export class UserError extends Error {}

type NewBind = Omit<Bind, "id">;
export type BindRequest = {
  kind: "member" | "guest" | "role" | "range";
  groupRoleId?: string | null;
  minRank?: number | null;
  maxRank?: number | null;
  nickname?: string | null;
};
export type Refresh = { total: number; done: number; failed: number; running: boolean };
export type Admin = ReturnType<typeof createAdmin>;

export function describeBind(b: Pick<Bind, "kind" | "groupRoleName" | "minRank" | "maxRank">): string {
  if (b.kind === "member") return "Everyone in the group";
  if (b.kind === "guest") return "Not in the group";
  if (b.kind === "role") return b.groupRoleName ?? "Group role";
  return b.minRank === b.maxRank ? `Rank ${b.minRank}` : `Ranks ${b.minRank} to ${b.maxRank}`;
}

export function createAdmin(client: Client, store: Store, roblox: Roblox, sync: Sync) {
  const bold = (text: string) => `**${escapeMarkdown(text)}**`;
  const refreshes = new Map<string, Refresh>();

  const outranks = (actor: GuildMember, role: Role) =>
    actor.guild.ownerId === actor.id || role.comparePositionTo(actor.roles.highest) < 0;

  function roleProblem(actor: GuildMember, role: Role): string | null {
    if (role.id === actor.guild.id) return "I can't give out @everyone.";
    if (role.managed) return `${bold(role.name)} belongs to a bot or integration, so I can't give it out.`;
    if (!outranks(actor, role)) return `${bold(role.name)} isn't below your own highest role, so you can't use it.`;
    if (!role.editable) return `I can't give out ${bold(role.name)}. I need Manage Roles, and my role must be above it.`;
    return null;
  }

  function requireRole(actor: GuildMember, roleId: string): Role {
    const role = actor.guild.roles.cache.get(roleId);
    if (!role) throw new UserError("That Discord role doesn't exist any more.");
    const problem = roleProblem(actor, role);
    if (problem) throw new UserError(problem);
    return role;
  }

  async function createRole(actor: GuildMember, name: string): Promise<Role> {
    try {
      return await actor.guild.roles.create({ name, permissions: [], reason: `Tether setup by ${actor.user.username}` });
    } catch {
      throw new UserError(`I couldn't create ${bold(name)}. I need Manage Roles, and the server can't be at Discord's role limit.`);
    }
  }

  const sameName = (guild: Guild, name: string) =>
    guild.roles.cache.find((r) => r.name.toLowerCase() === name.toLowerCase() && !r.managed && r.id !== guild.id);

  function checkTemplate(nickname: string | null | undefined): string | null {
    if (nickname === null || nickname === undefined) return null;
    const problem = nickname.length > 100 ? "That nickname style is too long." : templateError(nickname);
    if (problem) throw new UserError(problem);
    return nickname;
  }

  async function findGroup(input: string): Promise<GroupInfo> {
    const id = parseGroupId(input);
    if (!id) throw new UserError("That doesn't look like a group ID or a group link.");
    const group = await roblox.group(id);
    if (!group) throw new UserError(`I can't find a Roblox group with the ID ${id}.`);
    return group;
  }

  function toBind(guildId: string, group: GroupInfo, want: BindRequest, discordRoleId: string): NewBind {
    const base: NewBind = {
      guildId, kind: want.kind, groupId: group.id, groupName: group.name, groupRoleId: null, groupRoleName: null,
      minRank: null, maxRank: null, discordRoleId, nickname: checkTemplate(want.nickname),
    };
    if (want.kind === "range") {
      const ends = [want.minRank, want.maxRank];
      if (!ends.every((n): n is number => Number.isInteger(n) && n! >= 1 && n! <= 255)) {
        throw new UserError("Ranks go from 1 to 255.");
      }
      return { ...base, minRank: Math.min(...ends), maxRank: Math.max(...ends) };
    }
    if (want.kind !== "role") return base;
    const role = group.roles.find((r) => r.id === want.groupRoleId);
    if (!role) throw new UserError(`${bold(group.name)} doesn't have that rank any more.`);
    // hidden role every member has
    if (role.isBase) return { ...base, kind: "member" };
    return { ...base, groupRoleId: role.id, groupRoleName: role.name };
  }

  function saveSettings(actor: GuildMember, patch: Partial<Settings>): Settings {
    const { guild } = actor;
    const now = store.settings(guild.id);
    const next = { ...now, ...patch };
    for (const key of ["verifiedRole", "unverifiedRole"] as const) {
      if (next[key] && next[key] !== now[key]) requireRole(actor, next[key]);
    }
    if (next.verifiedRole && next.verifiedRole === next.unverifiedRole) {
      throw new UserError("The verified and unverified roles have to be different.");
    }
    if (next.nickname !== now.nickname) checkTemplate(next.nickname);
    if (next.logChannel && next.logChannel !== now.logChannel) requireChannel(actor, next.logChannel);
    store.saveSettings(guild.id, next);
    return next;
  }

  function requireChannel(actor: GuildMember, channelId: string) {
    const channel = actor.guild.channels.cache.get(channelId);
    if (channel?.type !== ChannelType.GuildText) throw new UserError("Pick a text channel.");
    const me = actor.guild.members.me;
    if (!me || !channel.permissionsFor(me).has(POSTING)) {
      throw new UserError(`I need View Channel, Send Messages and Embed Links in <#${channel.id}>.`);
    }
    if (!channel.permissionsFor(actor).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      throw new UserError("You can't post in that channel yourself.");
    }
    return channel;
  }

  async function staffIn(guild: Guild, userId: string): Promise<GuildMember | null> {
    const member = await guild.members.fetch(userId).catch(() => null);
    return member?.permissions.has(STAFF) ? member : null;
  }

  return {
    roleProblem,
    findGroup,
    saveSettings,
    checkTemplate,

    async staff(userId: string, guildId: string): Promise<GuildMember | null> {
      const guild = client.guilds.cache.get(guildId);
      return guild ? staffIn(guild, userId) : null;
    },

    async serversFor(userId: string): Promise<Guild[]> {
      const members = await Promise.all([...client.guilds.cache.values()].map((g) => staffIn(g, userId)));
      return members.flatMap((m) => (m ? [m.guild] : []));
    },

    async addBind(actor: GuildMember, group: GroupInfo, want: BindRequest, roleId: string | null) {
      const draft = toBind(actor.guild.id, group, want, "");
      if (!roleId && want.kind === "range") throw new UserError("Pick a Discord role for that range.");
      const name = draft.groupRoleName ?? (draft.kind === "guest" ? `Not in ${group.name}` : group.name);
      const existing = roleId ?? sameName(actor.guild, name.slice(0, 100))?.id;
      const role = existing ? requireRole(actor, existing) : await createRole(actor, name.slice(0, 100));
      const bind = { ...draft, discordRoleId: role.id };
      return { bind, outcome: store.saveBind(bind) };
    },

    async matchGroup(actor: GuildMember, group: GroupInfo, create: boolean, nickname: string | null = null) {
      const bound: { rank: string; roleId: string }[] = [];
      const skipped: string[] = [];
      const ranks = group.roles.filter((r) => !r.isBase).reverse();
      for (const rank of ranks) {
        let role = sameName(actor.guild, rank.name);
        if (!role && !create) {
          skipped.push(`${bold(rank.name)}: no Discord role with that name`);
          continue;
        }
        try {
          role = role ? requireRole(actor, role.id) : await createRole(actor, rank.name);
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          skipped.push(error.message);
          continue;
        }
        store.saveBind(toBind(actor.guild.id, group, { kind: "role", groupRoleId: rank.id, nickname }, role.id));
        bound.push({ rank: rank.name, roleId: role.id });
      }
      return { bound, skipped, total: ranks.length };
    },

    removeBind(actor: GuildMember, id: number): Bind {
      const bind = store.binds(actor.guild.id).find((b) => b.id === id);
      if (!bind) throw new UserError("That bind has already been removed.");
      const role = actor.guild.roles.cache.get(bind.discordRoleId);
      if (role && !outranks(actor, role)) throw new UserError(`${bold(role.name)} isn't below your own highest role.`);
      store.deleteBind(actor.guild.id, id);
      return bind;
    },

    removeGroup(actor: GuildMember, groupId: string): void {
      const binds = store.binds(actor.guild.id).filter((b) => b.groupId === groupId);
      for (const b of binds) {
        const role = actor.guild.roles.cache.get(b.discordRoleId);
        if (role && !outranks(actor, role)) throw new UserError(`${bold(role.name)} isn't below your own highest role.`);
      }
      for (const b of binds) store.deleteBind(actor.guild.id, b.id);
    },

    async postPanel(actor: GuildMember, channelId: string): Promise<void> {
      await requireChannel(actor, channelId).send({
        embeds: [
          new EmbedBuilder()
            .setColor(GREEN)
            .setTitle("Verify your Roblox account")
            .setDescription("Link your Roblox account to get your roles in this server. Already linked? Press it to refresh them."),
        ],
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId("verify").setStyle(ButtonStyle.Success).setLabel("Verify"),
          ),
        ],
      });
    },

    async copyFrom(actor: GuildMember, source: Guild) {
      const skipped = new Set<string>();
      let copied = 0;
      const paired = new Map<string, string | null>();
      const pair = async (roleId: string): Promise<string | null> => {
        const known = paired.get(roleId);
        if (known !== undefined) return known;
        const original = source.roles.cache.get(roleId);
        let result: string | null = null;
        if (original) {
          try {
            const match = sameName(actor.guild, original.name);
            result = (match ? requireRole(actor, match.id) : await createRole(actor, original.name)).id;
          } catch (error) {
            if (!(error instanceof UserError)) throw error;
            skipped.add(error.message);
          }
        }
        paired.set(roleId, result);
        return result;
      };

      const binds = store.binds(source.id);
      const from = store.settings(source.id);
      const height = (id: string) => source.roles.cache.get(id)?.position ?? 0;
      const needed = [...binds.map((b) => b.discordRoleId), from.verifiedRole, from.unverifiedRole].filter((id) => id !== null);
      for (const id of needed.sort((a, b) => height(b) - height(a))) await pair(id);

      for (const { id: _, ...bind } of binds) {
        const roleId = await pair(bind.discordRoleId);
        if (!roleId) continue;
        store.saveBind({ ...bind, guildId: actor.guild.id, discordRoleId: roleId });
        copied++;
      }
      const now = store.settings(actor.guild.id);
      saveSettings(actor, {
        nickname: from.nickname,
        keepRoles: from.keepRoles,
        verifiedRole: (from.verifiedRole && (await pair(from.verifiedRole))) || now.verifiedRole,
        unverifiedRole: (from.unverifiedRole && (await pair(from.unverifiedRole))) || now.unverifiedRole,
      });
      return { copied, skipped: [...skipped] };
    },

    refreshStatus: (guildId: string): Refresh | null => refreshes.get(guildId) ?? null,

    async refreshAll(actor: GuildMember): Promise<void> {
      const { guild } = actor;
      if (refreshes.get(guild.id)?.running) throw new UserError("Already updating everyone.");
      const status: Refresh = { total: 0, done: 0, failed: 0, running: true };
      refreshes.set(guild.id, status);
      try {
        const members = [...(await guild.members.fetch()).values()].filter((m) => store.linkByDiscord(m.id));
        status.total = members.length;
        void (async () => {
          for (const member of members) {
            await sync.member(member).catch(() => status.failed++);
            status.done++;
          }
          status.running = false;
        })();
      } catch {
        status.running = false;
        throw new UserError("Discord wouldn't give me the member list. Try again in a minute.");
      }
    },
  };
}
