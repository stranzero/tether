import { DiscordAPIError, EmbedBuilder, RESTJSONErrorCodes, type Client, type Guild, type GuildMember } from "discord.js";
import type { Store } from "./db.ts";
import type { Roblox } from "./roblox.ts";
import { plan, type Account } from "./rules.ts";

export type SyncResult = {
  account: Account | null;
  added: string[];
  removed: string[];
  nickname: string | null;
  problems: string[];
};

export type Sync = ReturnType<typeof createSync>;

export function createSync(client: Client, store: Store, roblox: Roblox) {
  async function member(target: GuildMember): Promise<SyncResult> {
    const { guild } = target;
    const settings = store.settings(guild.id);
    const binds = store.binds(guild.id);
    const link = store.linkByDiscord(target.id);

    let account: Account | null = null;
    let groups = new Map();
    if (link) {
      [account, groups] = await Promise.all([
        roblox.user(link.id),
        binds.length ? roblox.userGroups(link.id) : new Map(),
      ]);
      if (account.username !== link.username || account.displayName !== link.displayName) store.renameLink(account);
    }

    const todo = plan({
      binds,
      settings,
      account,
      groups,
      currentRoles: new Set(target.roles.cache.keys()),
      discordName: target.user.username,
      rolePosition: (id) => guild.roles.cache.get(id)?.position ?? -1,
    });

    const result: SyncResult = { account, added: [], removed: [], nickname: null, problems: [] };
    const change = async (roleId: string, action: "add" | "remove") => {
      const role = guild.roles.cache.get(roleId);
      if (!role) return;
      // one at a time so we don't overwrite other bots
      try {
        if (!role.editable) throw new Error("role is above the bot");
        await target.roles[action](roleId, "Roblox verification");
        result[action === "add" ? "added" : "removed"].push(roleId);
      } catch (error) {
        if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) throw error;
        result.problems.push(`I can't ${action} <@&${roleId}>. I need Manage Roles, and my role must be above it.`);
      }
    };
    for (const id of todo.add) await change(id, "add");
    for (const id of todo.remove) await change(id, "remove");

    if (todo.nickname && todo.nickname !== target.nickname && target.id !== guild.ownerId) {
      try {
        if (!target.manageable) throw new Error("member is above the bot");
        await target.setNickname(todo.nickname, "Roblox verification");
        result.nickname = todo.nickname;
      } catch {
        result.problems.push("I can't change this nickname. I need Manage Nicknames, and my role must be above theirs.");
      }
    }
    return result;
  }

  async function inGuild(guild: Guild, discordId: string): Promise<SyncResult | null> {
    try {
      return await member(await guild.members.fetch({ user: discordId, force: true }));
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) return null;
      throw error;
    }
  }

  return {
    member,
    inGuild,

    async everywhere(discordId: string, except?: string): Promise<string[]> {
      const failed: string[] = [];
      for (const guild of client.guilds.cache.values()) {
        if (guild.id === except) continue;
        try {
          await inGuild(guild, discordId);
        } catch (error) {
          failed.push(guild.id);
          console.error(`Sync failed in server ${guild.id}:`, error instanceof Error ? error.message : error);
        }
      }
      return failed;
    },

    async log(guildId: string, text: string): Promise<void> {
      const channelId = store.settings(guildId).logChannel;
      const channel = channelId ? client.channels.cache.get(channelId) : null;
      if (!channel?.isSendable()) return;
      await channel
        .send({ embeds: [new EmbedBuilder().setDescription(text).setTimestamp()], allowedMentions: { parse: [] } })
        .catch((error: Error) => console.error(`Could not write to the log channel in ${guildId}: ${error.message}`));
    },
  };
}
