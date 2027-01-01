export type GroupRole = { id: string; name: string; rank: number };
export type Group = { id: string; name: string; roles: GroupRole[] };
export type Account = { id: string; username: string; displayName: string };

export type BindKind = "member" | "guest" | "role" | "range";
export type Bind = {
  id: number;
  guildId: string;
  kind: BindKind;
  groupId: string;
  groupName: string;
  groupRoleId: string | null;
  groupRoleName: string | null;
  minRank: number | null;
  maxRank: number | null;
  discordRoleId: string;
  nickname: string | null;
};

export type Settings = {
  verifiedRole: string | null;
  unverifiedRole: string | null;
  nickname: string | null;
  logChannel: string | null;
  keepRoles: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
  verifiedRole: null,
  unverifiedRole: null,
  nickname: "{smart-name}",
  logChannel: null,
  keepRoles: false,
};

export const NICKNAME_MAX = 32;
export const PLACEHOLDERS = [
  "smart-name",
  "display-name",
  "roblox-name",
  "roblox-id",
  "discord-name",
  "group-rank",
] as const;

export function matches(bind: Bind, groups: Map<string, Group>): boolean {
  const group = groups.get(bind.groupId);
  if (bind.kind === "guest") return !group;
  if (!group) return false;
  if (bind.kind === "member") return true;
  if (bind.kind === "role") return group.roles.some((r) => r.id === bind.groupRoleId);
  return group.roles.some((r) => r.rank >= (bind.minRank ?? 1) && r.rank <= (bind.maxRank ?? 255));
}

function clip(text: string): string {
  const chars = Array.from(text);
  while (chars.join("").length > NICKNAME_MAX) chars.pop();
  return chars.join("").trim();
}

export function templateError(template: string): string | null {
  const unknown = [...template.matchAll(/\{([^{}]*)\}/g)]
    .map((m) => m[1]!)
    .filter((name) => !(PLACEHOLDERS as readonly string[]).includes(name));
  if (unknown.length) return `I don't know {${unknown[0]}}. You can use ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}.`;
  if (!template.trim()) return "The nickname can't be empty.";
  return null;
}

export function renderNickname(
  template: string,
  who: { account: Account; discordName: string; groupRank: string },
): string {
  const { account } = who;
  const both = `${account.displayName} (@${account.username})`;
  const smart =
    account.displayName === account.username || both.length > NICKNAME_MAX ? account.username : both;
  const values: Record<string, string> = {
    "smart-name": smart,
    "display-name": account.displayName,
    "roblox-name": account.username,
    "roblox-id": account.id,
    "discord-name": who.discordName,
    "group-rank": who.groupRank,
  };
  return clip(template.replace(/\{([a-z-]+)\}/g, (whole, name: string) => values[name] ?? whole));
}

export type Plan = { add: string[]; remove: string[]; nickname: string | null };

export function plan(input: {
  binds: Bind[];
  settings: Settings;
  account: Account | null;
  groups: Map<string, Group>;
  currentRoles: ReadonlySet<string>;
  discordName: string;
  rolePosition: (roleId: string) => number;
}): Plan {
  const { binds, settings, account, groups, currentRoles } = input;
  const matched = account ? binds.filter((b) => matches(b, groups)) : [];

  const wanted = new Set(matched.map((b) => b.discordRoleId));
  const status = account ? settings.verifiedRole : settings.unverifiedRole;
  if (status) wanted.add(status);

  const removable = new Set(settings.keepRoles ? [] : binds.map((b) => b.discordRoleId));
  if (settings.verifiedRole) removable.add(settings.verifiedRole);
  if (settings.unverifiedRole) removable.add(settings.unverifiedRole);

  let nickname: string | null = null;
  if (account) {
    const ordered = [...matched].sort(
      (a, b) => input.rolePosition(b.discordRoleId) - input.rolePosition(a.discordRoleId),
    );
    const source = ordered.find((b) => b.nickname);
    const template = source?.nickname ?? settings.nickname;
    if (template) {
      const groupId = (source ?? ordered.find((b) => b.kind !== "guest"))?.groupId;
      const held = groupId ? (groups.get(groupId)?.roles ?? []) : [];
      const top = [...held].sort((a, b) => b.rank - a.rank)[0];
      const name = renderNickname(template, {
        account,
        discordName: input.discordName,
        groupRank: top?.name ?? "Guest",
      });
      nickname = name || null;
    }
  }

  return {
    add: [...wanted].filter((id) => !currentRoles.has(id)),
    remove: [...removable].filter((id) => currentRoles.has(id) && !wanted.has(id)),
    nickname,
  };
}
