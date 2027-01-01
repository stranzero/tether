import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SETTINGS, type Account, type Bind, type BindKind, type Settings } from "./rules.ts";

export type Link = Account & { discordId: string; linkedAt: number };
type Row = Record<string, string | number | null>;

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS links (
    discord_id   TEXT PRIMARY KEY,
    roblox_id    TEXT NOT NULL UNIQUE,
    username     TEXT NOT NULL,
    display_name TEXT NOT NULL,
    linked_at    INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS guilds (
    guild_id        TEXT PRIMARY KEY,
    verified_role   TEXT,
    unverified_role TEXT,
    nickname        TEXT,
    log_channel     TEXT,
    keep_roles      INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS binds (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id        TEXT NOT NULL,
    kind            TEXT NOT NULL,
    group_id        TEXT NOT NULL,
    group_name      TEXT NOT NULL,
    group_role_id   TEXT,
    group_role_name TEXT,
    min_rank        INTEGER,
    max_rank        INTEGER,
    discord_role_id TEXT NOT NULL,
    nickname        TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    discord_id TEXT NOT NULL,
    name       TEXT NOT NULL,
    expires    INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS binds_guild ON binds (guild_id);
`;

const toLink = (r: Row): Link => ({
  discordId: r.discord_id as string,
  id: r.roblox_id as string,
  username: r.username as string,
  displayName: r.display_name as string,
  linkedAt: r.linked_at as number,
});

const toBind = (r: Row): Bind => ({
  id: r.id as number,
  guildId: r.guild_id as string,
  kind: r.kind as BindKind,
  groupId: r.group_id as string,
  groupName: r.group_name as string,
  groupRoleId: r.group_role_id as string | null,
  groupRoleName: r.group_role_name as string | null,
  minRank: r.min_rank as number | null,
  maxRank: r.max_rank as number | null,
  discordRoleId: r.discord_role_id as string,
  nickname: r.nickname as string | null,
});

export type Store = ReturnType<typeof openStore>;

export function openStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const get = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).get(...args) as Row | undefined;
  const all = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as Row[];
  const run = (sql: string, ...args: (string | number | null)[]) => Number(db.prepare(sql).run(...args).changes);

  return {
    close: () => db.close(),

    linkByDiscord(discordId: string): Link | null {
      const row = get("SELECT * FROM links WHERE discord_id = ?", discordId);
      return row ? toLink(row) : null;
    },

    linkByRoblox(robloxId: string): Link | null {
      const row = get("SELECT * FROM links WHERE roblox_id = ?", robloxId);
      return row ? toLink(row) : null;
    },

    saveLink(discordId: string, account: Account): string | null {
      const previous = this.linkByRoblox(account.id);
      const displaced = previous && previous.discordId !== discordId ? previous.discordId : null;
      db.exec("BEGIN IMMEDIATE");
      try {
        run("DELETE FROM links WHERE discord_id = ? OR roblox_id = ?", discordId, account.id);
        run(
          "INSERT INTO links VALUES (?, ?, ?, ?, ?)",
          discordId,
          account.id,
          account.username,
          account.displayName,
          Date.now(),
        );
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return displaced;
    },

    renameLink(account: Account): void {
      run(
        "UPDATE links SET username = ?, display_name = ? WHERE roblox_id = ?",
        account.username,
        account.displayName,
        account.id,
      );
    },

    deleteLink: (discordId: string): boolean => run("DELETE FROM links WHERE discord_id = ?", discordId) > 0,

    settings(guildId: string): Settings {
      const row = get("SELECT * FROM guilds WHERE guild_id = ?", guildId);
      if (!row) return { ...DEFAULT_SETTINGS };
      return {
        verifiedRole: row.verified_role as string | null,
        unverifiedRole: row.unverified_role as string | null,
        nickname: row.nickname as string | null,
        logChannel: row.log_channel as string | null,
        keepRoles: row.keep_roles === 1,
      };
    },

    saveSettings(guildId: string, s: Settings): void {
      run(
        "INSERT OR REPLACE INTO guilds VALUES (?, ?, ?, ?, ?, ?)",
        guildId,
        s.verifiedRole,
        s.unverifiedRole,
        s.nickname,
        s.logChannel,
        s.keepRoles ? 1 : 0,
      );
    },

    binds: (guildId: string): Bind[] =>
      all("SELECT * FROM binds WHERE guild_id = ? ORDER BY group_id, id", guildId).map(toBind),

    saveBind(b: Omit<Bind, "id">): "added" | "updated" {
      const same = get(
        `SELECT id FROM binds WHERE guild_id = ? AND kind = ? AND group_id = ? AND group_role_id IS ?
         AND min_rank IS ? AND max_rank IS ? AND discord_role_id = ?`,
        b.guildId, b.kind, b.groupId, b.groupRoleId, b.minRank, b.maxRank, b.discordRoleId,
      );
      if (same) {
        run(
          "UPDATE binds SET nickname = COALESCE(?, nickname), group_name = ?, group_role_name = ? WHERE id = ?",
          b.nickname, b.groupName, b.groupRoleName, same.id!,
        );
        return "updated";
      }
      run(
        `INSERT INTO binds (guild_id, kind, group_id, group_name, group_role_id, group_role_name,
         min_rank, max_rank, discord_role_id, nickname) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        b.guildId, b.kind, b.groupId, b.groupName, b.groupRoleId, b.groupRoleName,
        b.minRank, b.maxRank, b.discordRoleId, b.nickname,
      );
      return "added";
    },

    deleteBind: (guildId: string, id: number): boolean =>
      run("DELETE FROM binds WHERE guild_id = ? AND id = ?", guildId, id) > 0,

    saveSession(tokenHash: string, user: { id: string; name: string }, expires: number): void {
      run("DELETE FROM sessions WHERE expires < ?", Date.now());
      run("INSERT INTO sessions VALUES (?, ?, ?, ?)", tokenHash, user.id, user.name, expires);
    },
    session(tokenHash: string): { id: string; name: string } | null {
      const row = get("SELECT * FROM sessions WHERE token_hash = ? AND expires > ?", tokenHash, Date.now());
      return row ? { id: row.discord_id as string, name: row.name as string } : null;
    },
    deleteSession: (tokenHash: string): boolean => run("DELETE FROM sessions WHERE token_hash = ?", tokenHash) > 0,

    forgetRole(guildId: string, roleId: string): void {
      run("DELETE FROM binds WHERE guild_id = ? AND discord_role_id = ?", guildId, roleId);
      run("UPDATE guilds SET verified_role = NULL WHERE guild_id = ? AND verified_role = ?", guildId, roleId);
      run("UPDATE guilds SET unverified_role = NULL WHERE guild_id = ? AND unverified_role = ?", guildId, roleId);
    },
  };
}
