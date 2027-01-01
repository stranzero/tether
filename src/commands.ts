import {
  ActionRowBuilder,
  ApplicationCommandType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContextMenuCommandBuilder,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  escapeMarkdown,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type SlashCommandStringOption,
  type UserContextMenuCommandInteraction,
} from "discord.js";
import { GREEN, STAFF, UserError, describeBind, type Admin, type BindRequest } from "./admin.ts";
import type { Config } from "./config.ts";
import type { Store } from "./db.ts";
import { RobloxError, parseGroupId, type Roblox } from "./roblox.ts";
import { NICKNAME_MAX, PLACEHOLDERS, type Account, type Settings } from "./rules.ts";
import type { Sync, SyncResult } from "./sync.ts";

const AMBER = 0xd98e04;
const TEMPLATE_HINT = `Like {smart-name} or [{group-rank}] {roblox-name}`;

const groupOption = (o: SlashCommandStringOption) =>
  o.setName("group").setDescription("Group ID, or a link to the group").setRequired(true).setAutocomplete(true);
const nicknameOption = (o: SlashCommandStringOption) =>
  o.setName("nickname").setDescription(TEMPLATE_HINT).setMaxLength(100);

const staffCommand = (name: string, description: string) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(STAFF);
const memberCommand = (name: string, description: string) =>
  new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);

export const COMMANDS = [
  memberCommand("verify", "Link your Roblox account and get your roles"),
  memberCommand("update", "Refresh your roles and nickname from Roblox").addUserOption((o) =>
    o.setName("user").setDescription("Staff only: refresh someone else"),
  ),
  memberCommand("whois", "See which Roblox account someone linked").addUserOption((o) =>
    o.setName("user").setDescription("Leave empty for yourself"),
  ),
  memberCommand("unlink", "Delete the link between your Roblox and Discord accounts"),
  staffCommand("setup", "Show or change this server's verification settings")
    .addRoleOption((o) => o.setName("verified_role").setDescription("Given to everyone who has verified"))
    .addRoleOption((o) => o.setName("unverified_role").setDescription("Given to everyone who hasn't"))
    .addStringOption((o) => nicknameOption(o).setDescription(`${TEMPLATE_HINT}. Type "off" to leave names alone`))
    .addChannelOption((o) =>
      o.setName("log_channel").setDescription("Where to post when people verify").addChannelTypes(ChannelType.GuildText),
    )
    .addBooleanOption((o) =>
      o.setName("keep_roles").setDescription("Leave bound roles on people who no longer qualify (default: off)"),
    )
    .addStringOption((o) =>
      o.setName("clear").setDescription("Turn one of these off").addChoices(
        { name: "Verified role", value: "verifiedRole" },
        { name: "Unverified role", value: "unverifiedRole" },
        { name: "Log channel", value: "logChannel" },
      ),
    ),
  staffCommand("panel", "Post a message with a Verify button in this channel"),
  staffCommand("bind", "Give a Discord role based on a Roblox group")
    .addSubcommand((s) =>
      s.setName("everyone").setDescription("Everyone in the group gets the role")
        .addStringOption(groupOption)
        .addRoleOption((o) => o.setName("role").setDescription("Discord role to give").setRequired(true))
        .addStringOption(nicknameOption),
    )
    .addSubcommand((s) =>
      s.setName("rank").setDescription("People with one particular group role get the role")
        .addStringOption(groupOption)
        .addStringOption((o) => o.setName("rank").setDescription("The group role").setRequired(true).setAutocomplete(true))
        .addRoleOption((o) => o.setName("role").setDescription("Discord role to give").setRequired(true))
        .addStringOption(nicknameOption),
    )
    .addSubcommand((s) =>
      s.setName("range").setDescription("People between two rank numbers get the role")
        .addStringOption(groupOption)
        .addIntegerOption((o) => o.setName("from").setDescription("Lowest rank, 1 to 255").setRequired(true).setMinValue(1).setMaxValue(255))
        .addIntegerOption((o) => o.setName("to").setDescription("Highest rank, 1 to 255").setRequired(true).setMinValue(1).setMaxValue(255))
        .addRoleOption((o) => o.setName("role").setDescription("Discord role to give").setRequired(true))
        .addStringOption(nicknameOption),
    )
    .addSubcommand((s) =>
      s.setName("guests").setDescription("Verified people who aren't in the group get the role")
        .addStringOption(groupOption)
        .addRoleOption((o) => o.setName("role").setDescription("Discord role to give").setRequired(true))
        .addStringOption(nicknameOption),
    )
    .addSubcommand((s) =>
      s.setName("whole-group").setDescription("Match every group role to the Discord role with the same name")
        .addStringOption(groupOption)
        .addBooleanOption((o) => o.setName("create_missing").setDescription("Create Discord roles that don't exist yet"))
        .addStringOption(nicknameOption),
    ),
  staffCommand("binds", "List this server's binds"),
  staffCommand("unbind", "Remove a bind").addIntegerOption((o) =>
    o.setName("bind").setDescription("Which bind to remove").setRequired(true).setAutocomplete(true),
  ),
  new ContextMenuCommandBuilder()
    .setName("Roblox account")
    .setType(ApplicationCommandType.User)
    .setContexts(InteractionContextType.Guild),
].map((c) => c.toJSON());

const mention = (roleId: string) => `<@&${roleId}>`;
const profile = (a: Account) =>
  `[${escapeMarkdown(a.username)}](https://www.roblox.com/users/${a.id}/profile)`;

export function describeSync(r: SyncResult): string {
  const lines: string[] = [];
  if (r.added.length) lines.push(`Added ${r.added.map(mention).join(", ")}`);
  if (r.removed.length) lines.push(`Removed ${r.removed.map(mention).join(", ")}`);
  if (r.nickname) lines.push(`Nickname set to **${escapeMarkdown(r.nickname)}**`);
  if (!lines.length && !r.problems.length) lines.push("Everything was already up to date.");
  return [...lines, ...r.problems.map((p) => `⚠️ ${p}`)].join("\n");
}

const embed = (text: string, color = GREEN) => new EmbedBuilder().setColor(color).setDescription(text.slice(0, 4096));

export function createCommands(config: Config, store: Store, roblox: Roblox, sync: Sync, admin: Admin) {
  type Command = ChatInputCommandInteraction<"cached">;

  const verifyButton = (guildId: string, label: string) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(`${config.baseUrl}/start?guild=${guildId}`),
    );

  function requireStaff(i: Command) {
    if (!i.memberPermissions.has(STAFF)) throw new UserError("You need Manage Server and Manage Roles to do that.");
  }

  const setupButton = (guildId: string) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Set up on the website").setURL(`${config.baseUrl}/dashboard/${guildId}`),
    );

  async function verify(i: Command | ButtonInteraction<"cached">) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const link = store.linkByDiscord(i.user.id);
    if (!link) {
      await i.editReply({
        embeds: [embed("Press the button, log in with Discord, then with Roblox. Your roles arrive as soon as you finish.")],
        components: [verifyButton(i.guildId, "Verify with Roblox")],
      });
      return;
    }
    const result = await sync.member(await i.guild.members.fetch({ user: i.user.id, force: true }));
    await i.editReply({
      embeds: [embed(`You're verified as ${profile(result.account ?? link)}.\n${describeSync(result)}`)],
      components: [verifyButton(i.guildId, "Use a different account")],
    });
  }

  async function update(i: Command) {
    const user = i.options.getUser("user") ?? i.user;
    if (user.id !== i.user.id && !i.memberPermissions.has(PermissionFlagsBits.ManageRoles)) {
      throw new UserError("You need Manage Roles to update someone else.");
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await sync.inGuild(i.guild, user.id);
    if (!result) throw new UserError("They aren't in this server.");
    const intro = result.account ? `<@${user.id}> is ${profile(result.account)}.` : `<@${user.id}> hasn't verified yet.`;
    await i.editReply({ embeds: [embed(`${intro}\n${describeSync(result)}`, result.account ? GREEN : AMBER)] });
  }

  async function whois(i: Command | UserContextMenuCommandInteraction<"cached">) {
    const user = i.isUserContextMenuCommand() ? i.targetUser : (i.options.getUser("user") ?? i.user);
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const link = store.linkByDiscord(user.id);
    if (!link) throw new UserError(`<@${user.id}> hasn't linked a Roblox account.`);
    const [account, groups] = await Promise.all([roblox.user(link.id), roblox.userGroups(link.id)]);
    const card = embed(`<@${user.id}> is ${profile(account)}`).addFields(
      { name: "Display name", value: escapeMarkdown(account.displayName), inline: true },
      { name: "Roblox ID", value: account.id, inline: true },
      { name: "Linked", value: `<t:${Math.floor(link.linkedAt / 1000)}:D>`, inline: true },
    );
    const bound = [...new Set(store.binds(i.guildId).map((b) => b.groupId))].flatMap((id) => groups.get(id) ?? []);
    if (bound.length) {
      const text = bound
        .map((g) => `${escapeMarkdown(g.name)}: ${g.roles.map((r) => escapeMarkdown(r.name)).join(", ")}`)
        .join("\n");
      card.addFields({ name: "Groups", value: text.slice(0, 1024) });
    }
    await i.editReply({ embeds: [card] });
  }

  async function unlink(i: Command) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const link = store.linkByDiscord(i.user.id);
    if (!link || !store.deleteLink(i.user.id)) throw new UserError("You haven't linked a Roblox account.");
    const failed = await sync.everywhere(i.user.id);
    await sync.log(i.guildId, `<@${i.user.id}> unlinked ${profile(link)}`);
    const note = failed.length ? "\n⚠️ I couldn't update your roles in every server." : "";
    await i.editReply({ embeds: [embed(`Your link to ${profile(link)} has been deleted.${note}`)] });
  }

  async function setup(i: Command) {
    requireStaff(i);
    const patch: Partial<Settings> = {};
    const clear = i.options.getString("clear") as "verifiedRole" | "unverifiedRole" | "logChannel" | null;
    const verified = i.options.getRole("verified_role");
    const unverified = i.options.getRole("unverified_role");
    const logChannel = i.options.getChannel("log_channel", false, [ChannelType.GuildText]);
    const nickname = i.options.getString("nickname");
    const keepRoles = i.options.getBoolean("keep_roles");
    if (clear) patch[clear] = null;
    if (verified) patch.verifiedRole = verified.id;
    if (unverified) patch.unverifiedRole = unverified.id;
    if (logChannel) patch.logChannel = logChannel.id;
    if (nickname !== null) patch.nickname = nickname.trim().toLowerCase() === "off" ? null : nickname;
    if (keepRoles !== null) patch.keepRoles = keepRoles;

    const changed = Object.keys(patch).length > 0;
    const s = changed ? admin.saveSettings(i.member, patch) : store.settings(i.guildId);
    const card = embed(
      changed ? "Saved. People pick up the changes when they next join, verify or use /update." : "Current settings.",
    ).addFields(
      { name: "Verified role", value: s.verifiedRole ? mention(s.verifiedRole) : "Off", inline: true },
      { name: "Unverified role", value: s.unverifiedRole ? mention(s.unverifiedRole) : "Off", inline: true },
      { name: "Log channel", value: s.logChannel ? `<#${s.logChannel}>` : "Off", inline: true },
      { name: "Nickname", value: s.nickname ? `\`${s.nickname.replaceAll("`", "'")}\`` : "Off", inline: true },
      { name: "Keep old bound roles", value: s.keepRoles ? "Yes" : "No", inline: true },
      { name: "Binds", value: `${store.binds(i.guildId).length} (see /binds)`, inline: true },
      { name: "Nickname placeholders", value: PLACEHOLDERS.map((p) => `\`{${p}}\``).join(" ") + `\nCut to ${NICKNAME_MAX} characters.` },
    );
    await i.reply({ embeds: [card], components: [setupButton(i.guildId)], flags: MessageFlags.Ephemeral });
  }

  async function panel(i: Command) {
    requireStaff(i);
    await admin.postPanel(i.member, i.channelId);
    await i.reply({ embeds: [embed("Posted.")], flags: MessageFlags.Ephemeral });
  }

  async function bind(i: Command) {
    requireStaff(i);
    const nickname = admin.checkTemplate(i.options.getString("nickname"));
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const group = await admin.findGroup(i.options.getString("group", true));
    const sub = i.options.getSubcommand();
    if (sub === "whole-group") {
      const create = i.options.getBoolean("create_missing") ?? false;
      const r = await admin.matchGroup(i.member, group, create, nickname);
      const parts = [
        `**${escapeMarkdown(group.name)}**: bound ${r.bound.length} of ${r.total} roles`,
        ...r.bound.map((b) => `**${escapeMarkdown(b.rank)}** → ${mention(b.roleId)}`),
      ];
      if (r.skipped.length) parts.push("", "Skipped:", ...r.skipped);
      if (r.skipped.length && !create) parts.push("", "Set create_missing to True to make the missing ones.");
      await i.editReply({ embeds: [embed(parts.join("\n"), r.bound.length ? GREEN : AMBER)] });
      return;
    }

    let want: BindRequest = { kind: sub === "guests" ? "guest" : "member", nickname };
    if (sub === "rank") {
      const wanted = i.options.getString("rank", true).trim();
      const named = group.roles.filter((r) => r.name.toLowerCase() === wanted.toLowerCase());
      const found =
        group.roles.find((r) => `id:${r.id}` === wanted) ??
        named.find((r) => !r.isBase) ??
        named[0] ??
        group.roles.find((r) => String(r.rank) === wanted && !r.isBase);
      if (!found) throw new UserError(`**${escapeMarkdown(group.name)}** has no role called "${escapeMarkdown(wanted)}". Pick one from the list.`);
      want = { kind: "role", groupRoleId: found.id, nickname };
    } else if (sub === "range") {
      want = { kind: "range", minRank: i.options.getInteger("from", true), maxRank: i.options.getInteger("to", true), nickname };
    }
    const { bind: saved, outcome } = await admin.addBind(i.member, group, want, i.options.getRole("role", true).id);
    await i.editReply({
      embeds: [
        embed(
          `${outcome === "added" ? "Bound" : "Updated"} ${mention(saved.discordRoleId)}\n**${escapeMarkdown(group.name)}**: ${escapeMarkdown(describeBind(saved))}\n\nPeople pick it up when they next join, verify or use /update.`,
        ),
      ],
    });
  }

  async function listBinds(i: Command) {
    requireStaff(i);
    const binds = store.binds(i.guildId);
    if (!binds.length) throw new UserError("No binds yet. Add one with /bind.");
    const lines: string[] = [];
    let lastGroup = "";
    for (const b of binds) {
      if (b.groupId !== lastGroup) lines.push(`${lastGroup ? "\n" : ""}**${escapeMarkdown(b.groupName)}** (${b.groupId})`);
      lastGroup = b.groupId;
      const nick = b.nickname ? ` · \`${b.nickname.replaceAll("`", "'")}\`` : "";
      lines.push(`#${b.id} ${escapeMarkdown(describeBind(b))} → ${mention(b.discordRoleId)}${nick}`);
    }
    const pages: string[] = [""];
    for (const line of lines) {
      if (pages.at(-1)!.length + line.length > 3900) pages.push("");
      pages[pages.length - 1] += `${line}\n`;
    }
    await i.reply({ embeds: [embed(pages[0]!)], flags: MessageFlags.Ephemeral });
    for (const text of pages.slice(1)) await i.followUp({ embeds: [embed(text)], flags: MessageFlags.Ephemeral });
  }

  async function unbind(i: Command) {
    requireStaff(i);
    const id = i.options.getInteger("bind", true);
    const found = admin.removeBind(i.member, id);
    await i.reply({
      embeds: [embed(`Removed: ${escapeMarkdown(describeBind(found))} → ${mention(found.discordRoleId)}\nAnyone who already has the role keeps it.`)],
      flags: MessageFlags.Ephemeral,
    });
  }

  async function autocomplete(i: AutocompleteInteraction<"cached">) {
    const focused = i.options.getFocused(true);
    const typed = String(focused.value).toLowerCase();
    const binds = store.binds(i.guildId);
    let choices: { name: string; value: string | number }[] = [];
    if (focused.name === "group") {
      const known = new Map(binds.map((b) => [b.groupId, b.groupName]));
      choices = [...known].map(([id, name]) => ({ name: `${name} (${id})`, value: id }));
    } else if (focused.name === "rank") {
      const id = parseGroupId(i.options.getString("group") ?? "");
      const group = id ? await roblox.group(id).catch(() => null) : null;
      choices = (group?.roles ?? [])
        .filter((r) => !r.isBase)
        .map((r) => ({ name: `${r.name} (${r.rank})`, value: `id:${r.id}` }));
    } else if (focused.name === "bind") {
      choices = binds.map((b) => ({
        name: `#${b.id} ${b.groupName}: ${describeBind(b)} → ${i.guild.roles.cache.get(b.discordRoleId)?.name ?? "deleted role"}`,
        value: b.id,
      }));
    }
    await i.respond(
      choices
        .filter((c) => c.name.toLowerCase().includes(typed) || String(c.value) === typed)
        .slice(0, 25)
        .map((c) => ({ ...c, name: c.name.slice(0, 100) })),
    );
  }

  const handlers: Record<string, (i: Command) => Promise<void>> = {
    verify, update, whois, unlink, setup, panel, bind, binds: listBinds, unbind,
  };

  return async function handle(i: Interaction): Promise<void> {
    if (!i.inCachedGuild()) return;
    if (i.isAutocomplete()) {
      await autocomplete(i).catch((error: Error) => console.error("Autocomplete failed:", error.message));
      return;
    }
    try {
      if (i.isChatInputCommand()) await handlers[i.commandName]?.(i);
      else if (i.isUserContextMenuCommand()) await whois(i);
      else if (i.isButton() && i.customId === "verify") await verify(i);
    } catch (error) {
      if (!i.isRepliable()) return;
      let text = "Something went wrong on my side. Please try again.";
      if (error instanceof UserError) text = error.message;
      else if (error instanceof RobloxError) text = "Roblox isn't answering right now, so I haven't changed any roles. Try again in a minute.";
      else console.error(`Command failed:`, error);
      const body = { embeds: [embed(text, AMBER)] };
      const sent = i.deferred || i.replied ? i.editReply(body) : i.reply({ ...body, flags: MessageFlags.Ephemeral });
      await sent.catch((e: Error) => console.error("Could not reply:", e.message));
    }
  };
}

