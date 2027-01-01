# Tether

Discord bot that links Discord accounts to Roblox accounts and gives roles and nicknames from Roblox groups. Works in any number of servers.

## Setup

1. **Discord** ([developer portal](https://discord.com/developers/applications)): create or reuse an application. Under Bot, turn on **Server Members Intent**. Under OAuth2, add the redirect `<BASE_URL>/discord/callback`.
2. **Roblox** ([credentials](https://create.roblox.com/dashboard/credentials), needs an ID-verified account): create an OAuth 2.0 app with the scopes `openid` and `profile`, the redirect `<BASE_URL>/roblox/callback`, and the policy links `<BASE_URL>/privacy` and `<BASE_URL>/terms`.
3. Copy `.env.example` to `.env` and fill it in. `BASE_URL` needs HTTPS, so put a reverse proxy such as nginx or Caddy in front of port 8812.
4. `docker compose up -d --build`
5. Invite the bot: `https://discord.com/oauth2/authorize?client_id=<ID>&scope=bot+applications.commands&permissions=402672640` (Manage Roles, Manage Nicknames, View Channel, Send Messages, Embed Links). Drag its role above every role it should give.

Roblox keeps a new app private, limited to 10 users, until it passes review.

## Setting up a server

Go to `<BASE_URL>/dashboard` and log in with Discord. Anyone with Manage Server and Manage Roles can pick their server, add one or more Roblox groups, choose a role for each rank, change the settings, post the Verify button, update everyone at once, and copy the setup to another server. People link their account once and it counts in every server with the bot.

The slash commands below do the same jobs. Only `/bind` can set a nickname for a single role.

## Commands

| Command | Who | What it does |
| --- | --- | --- |
| `/verify` | everyone | Link an account, or refresh roles if already linked |
| `/update [user]` | everyone, staff for others | Refresh roles and nickname |
| `/whois [user]` | everyone | Show a linked account. Also on the right-click menu |
| `/unlink` | everyone | Delete your link |
| `/setup` | staff | Verified and unverified roles, nickname, log channel |
| `/bind everyone, rank, range, guests, whole-group` | staff | Give a role based on a group |
| `/binds`, `/unbind` | staff | List and remove binds |
| `/panel` | staff | Post a message with a Verify button |

Staff means Manage Server and Manage Roles. Nobody can bind a role at or above their own highest role.

## Development

Node 24 runs the TypeScript directly. `npm test` runs the tests and `npm run check` the type checker. `src/admin.ts` holds the rules shared by the commands and the website, and `web/` is the setup page. Data lives in `state/verify.db`.

## License

[MIT](LICENSE)
