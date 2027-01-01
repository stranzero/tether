import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client, Events, GatewayIntentBits, escapeMarkdown, type GuildMember } from "discord.js";
import { createAdmin } from "./admin.ts";
import { COMMANDS, createCommands, describeSync } from "./commands.ts";
import { loadConfig } from "./config.ts";
import { createDashboard } from "./dashboard.ts";
import { openStore } from "./db.ts";
import { createRoblox } from "./roblox.ts";
import { createSync } from "./sync.ts";
import { createWeb } from "./web.ts";

const config = (() => {
  try {
    return loadConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
})();

mkdirSync(config.stateDir, { recursive: true });
const store = openStore(join(config.stateDir, "verify.db"));
const roblox = createRoblox();
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  allowedMentions: { parse: [] },
});
const sync = createSync(client, store, roblox);

const admin = createAdmin(client, store, roblox, sync);
const dashboard = createDashboard(config.discordClientId, store, roblox, admin);

const web = createWeb(config, store, dashboard, {
  ready: () => client.isReady(),
  async linked({ discordId, account, displaced, guildId }) {
    const guild = guildId ? client.guilds.cache.get(guildId) : undefined;
    let note = "You can close this page and go back to Discord.";
    if (guild) {
      try {
        const result = await sync.inGuild(guild, discordId);
        if (result) {
          note = result.problems.length
            ? `You're linked, but ${guild.name} couldn't give you everything. Let its staff know.`
            : `Your roles in ${guild.name} are ready. You can close this page.`;
          const link = `[${escapeMarkdown(account.username)}](https://www.roblox.com/users/${account.id}/profile)`;
          const moved = displaced ? `\nThat account was linked to <@${displaced}> before.` : "";
          await sync.log(guild.id, `<@${discordId}> verified as ${link}${moved}\n${describeSync(result)}`);
        }
      } catch (error) {
        console.error("Sync after linking failed:", error instanceof Error ? error.message : error);
        note = "You're linked, but your roles couldn't be updated just now. Use /update in Discord in a minute.";
      }
    }
    void (async () => {
      await sync.everywhere(discordId, guild?.id);
      if (displaced) await sync.everywhere(displaced);
    })();
    return note;
  },
});

async function greet(member: GuildMember) {
  if (member.user.bot) return;
  try {
    const result = await sync.member(member);
    if (result.problems.length) await sync.log(member.guild.id, `<@${member.id}> joined\n${describeSync(result)}`);
  } catch (error) {
    console.error(`Could not set up a new member in ${member.guild.id}:`, error instanceof Error ? error.message : error);
  }
}

client.on(Events.InteractionCreate, createCommands(config, store, roblox, sync, admin));
// giving a role skips the rules screen, so wait until they've accepted
client.on(Events.GuildMemberAdd, (member) => void (member.pending || greet(member)));
client.on(Events.GuildMemberUpdate, (before, after) => void (before.pending && !after.pending && greet(after)));
client.on(Events.GuildRoleDelete, (role) => store.forgetRole(role.guild.id, role.id));
client.on(Events.Error, (error) => console.error("Discord connection error:", error.message));
client.once(Events.ClientReady, async (ready) => {
  await ready.application.commands.set(COMMANDS);
  console.log(`${ready.user.username} is online in ${ready.guilds.cache.size} servers`);
});

web.listen(config.port, config.host, () => console.log(`Verification site listening on ${config.host}:${config.port}`));

async function stop() {
  web.close();
  await client.destroy();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

await client.login(config.discordToken);
