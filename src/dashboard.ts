import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import { UserError, describeBind, type Admin, type BindRequest } from "./admin.ts";
import type { Store } from "./db.ts";
import type { GroupInfo, Roblox } from "./roblox.ts";
import { PLACEHOLDERS, type Settings } from "./rules.ts";

export type DashboardReply = { status: number; body: unknown };
export type Dashboard = ReturnType<typeof createDashboard>;
type Input = Record<string, unknown>;

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const idOrNull = (v: unknown): string | null => (typeof v === "string" && /^\d{1,22}$/.test(v) ? v : null);

function plain(message: string, guild?: Guild): string {
  return message
    .replace(/<@&(\d+)>/g, (_, id: string) => guild?.roles.cache.get(id)?.name ?? "a deleted role")
    .replace(/<#(\d+)>/g, (_, id: string) => `#${guild?.channels.cache.get(id)?.name ?? "deleted-channel"}`)
    .replaceAll("**", "")
    .replace(/\\([^\w\s])/g, "$1");
}

export function createDashboard(clientId: string, store: Store, roblox: Roblox, admin: Admin) {
  const groupView = (g: GroupInfo) => ({
    id: g.id,
    name: g.name,
    ranks: g.roles.filter((r) => !r.isBase).reverse().map(({ id, name, rank }) => ({ id, name, rank })),
  });

  async function view(actor: GuildMember, notes: string[] = []) {
    const { guild } = actor;
    const settings = store.settings(guild.id);
    const binds = store.binds(guild.id);
    const names = new Map(binds.map((b) => [b.groupId, b.groupName]));
    const groups = await Promise.all(
      [...names].map(async ([id, name]) => {
        const info = await roblox.group(id).catch(() => null);
        return info ? groupView(info) : { id, name, ranks: [], missing: true };
      }),
    );
    const me = guild.members.me;
    const warnings: string[] = [];
    if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) warnings.push("The bot needs the Manage Roles permission to give out roles.");
    if (settings.nickname && !me?.permissions.has(PermissionFlagsBits.ManageNicknames)) {
      warnings.push("The bot needs the Manage Nicknames permission to change names.");
    }
    const used = new Set([...binds.map((b) => b.discordRoleId), settings.verifiedRole, settings.unverifiedRole]);
    const tooHigh = guild.roles.cache.filter((r) => used.has(r.id) && !r.editable).map((r) => r.name);
    if (tooHigh.length) {
      warnings.push(`The bot can't give out ${tooHigh.join(", ")}. In Discord, open Server Settings, Roles and drag the bot's role above ${tooHigh.length > 1 ? "them" : "it"}.`);
    }
    return {
      id: guild.id,
      name: guild.name,
      icon: guild.iconURL({ size: 96 }),
      notes: notes.map((n) => plain(n, guild)),
      warnings,
      settings,
      placeholders: PLACEHOLDERS,
      refresh: admin.refreshStatus(guild.id),
      groups,
      binds: binds.map((b) => ({
        id: b.id, kind: b.kind, groupId: b.groupId, rankId: b.groupRoleId, label: describeBind(b),
        roleId: b.discordRoleId, nickname: b.nickname,
      })),
      roles: [...guild.roles.cache.values()]
        .filter((r) => r.id !== guild.id && !r.managed)
        .sort((a, b) => b.comparePositionTo(a))
        .map((r) => ({ id: r.id, name: r.name, color: r.color ? r.hexColor : null, usable: !admin.roleProblem(actor, r) })),
      channels: [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildText)
        .filter((c) => c.permissionsFor(actor).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]))
        .sort((a, b) => (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) || a.rawPosition - b.rawPosition)
        .map((c) => ({ id: c.id, name: c.name })),
      others: (await admin.serversFor(actor.id))
        .filter((g) => g.id !== guild.id && store.binds(g.id).length > 0)
        .map((g) => ({ id: g.id, name: g.name })),
    };
  }

  const actions: Record<string, (actor: GuildMember, input: Input) => Promise<string[] | void>> = {
    async settings(actor, input) {
      const patch: Partial<Settings> = {};
      for (const key of ["verifiedRole", "unverifiedRole", "logChannel"] as const) {
        if (key in input) patch[key] = idOrNull(input[key]);
      }
      if ("nickname" in input) patch.nickname = text(input.nickname).trim() || null;
      if (typeof input.keepRoles === "boolean") patch.keepRoles = input.keepRoles;
      admin.saveSettings(actor, patch);
    },
    async bind(actor, input) {
      const kind = text(input.kind);
      if (kind !== "member" && kind !== "guest" && kind !== "role" && kind !== "range") throw new UserError("Unknown kind of bind.");
      const want: BindRequest = {
        kind,
        groupRoleId: idOrNull(input.rankId),
        minRank: typeof input.minRank === "number" ? input.minRank : null,
        maxRank: typeof input.maxRank === "number" ? input.maxRank : null,
      };
      await admin.addBind(actor, await admin.findGroup(text(input.groupId)), want, idOrNull(input.roleId));
    },
    async unbind(actor, input) {
      admin.removeBind(actor, Number(input.id));
    },
    async match(actor, input) {
      const r = await admin.matchGroup(actor, await admin.findGroup(text(input.groupId)), input.create === true);
      return [`Set up ${r.bound.length} of ${r.total} ranks.`, ...r.skipped];
    },
    async "remove-group"(actor, input) {
      admin.removeGroup(actor, text(input.groupId));
    },
    async panel(actor, input) {
      await admin.postPanel(actor, text(input.channelId));
      return [`Posted in <#${text(input.channelId)}>.`];
    },
    async copy(actor, input) {
      const source = await admin.staff(actor.id, text(input.from));
      if (!source) throw new UserError("You need to be staff in the server you're copying from.");
      const r = await admin.copyFrom(actor, source.guild);
      return [`Copied ${r.copied} role ${r.copied === 1 ? "rule" : "rules"} from ${source.guild.name}.`, ...r.skipped];
    },
    async refresh(actor) {
      await admin.refreshAll(actor);
    },
  };

  const fail = (status: number, error: string): DashboardReply => ({ status, body: { error } });

  return {
    async servers(user: { id: string; name: string }): Promise<DashboardReply> {
      const servers = await admin.serversFor(user.id);
      const permissions = INVITE_PERMISSIONS.toString();
      return {
        status: 200,
        body: {
          user: user.name,
          invite: `https://discord.com/oauth2/authorize?client_id=${clientId}&scope=bot+applications.commands&permissions=${permissions}`,
          servers: servers.map((g) => ({
            id: g.id, name: g.name, icon: g.iconURL({ size: 96 }), members: g.memberCount,
            groups: [...new Set(store.binds(g.id).map((b) => b.groupName))],
          })),
        },
      };
    },

    async server(userId: string, guildId: string): Promise<DashboardReply> {
      const actor = await admin.staff(userId, guildId);
      if (!actor) return fail(404, "That server isn't here, or you don't have Manage Server and Manage Roles in it.");
      return { status: 200, body: await view(actor) };
    },

    async act(userId: string, guildId: string, action: string, input: Input): Promise<DashboardReply> {
      const actor = await admin.staff(userId, guildId);
      if (!actor) return fail(404, "That server isn't here, or you don't have Manage Server and Manage Roles in it.");
      try {
        if (action === "group") return { status: 200, body: groupView(await admin.findGroup(text(input.group))) };
        const run = Object.hasOwn(actions, action) ? actions[action] : undefined;
        if (!run) return fail(404, "Unknown action.");
        const notes = await run(actor, input);
        return { status: 200, body: await view(actor, notes ?? []) };
      } catch (error) {
        if (error instanceof UserError) return fail(400, plain(error.message, actor.guild));
        throw error;
      }
    },
  };
}

const INVITE_PERMISSIONS =
  PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ManageNicknames | PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks;
