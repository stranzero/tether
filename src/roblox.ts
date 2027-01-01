import type { Account, Group, GroupRole } from "./rules.ts";

export class RobloxError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

export type GroupInfo = { id: string; name: string; roles: (GroupRole & { isBase: boolean })[] };
export type Roblox = ReturnType<typeof createRoblox>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createRoblox(hosts = { users: "https://users.roblox.com", groups: "https://groups.roblox.com" }) {
  async function getJson<T>(url: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      let status: number | null = null;
      let retryAfter = 1;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (res.ok) return (await res.json()) as T;
        status = res.status;
        retryAfter = Number(res.headers.get("retry-after")) || 1;
        await res.body?.cancel();
      } catch {
      }
      const worthRetrying = status === null || status === 429 || status >= 500;
      if (!worthRetrying || attempt === 3) throw new RobloxError(`Roblox request failed (${status ?? "no reply"})`, status);
      await sleep(Math.min(retryAfter, 4) * 1000 * attempt);
    }
  }

  const groupCache = new Map<string, { at: number; info: GroupInfo }>();

  return {
    async user(id: string): Promise<Account> {
      const u = await getJson<{ id: number; name: string; displayName: string }>(`${hosts.users}/v1/users/${id}`);
      return { id: String(u.id), username: u.name, displayName: u.displayName };
    },

    async userGroups(id: string): Promise<Map<string, Group>> {
      type Entry = { group: { id: number; name: string }; role: { id: number; name: string; rank: number } };
      const { data } = await getJson<{ data: Entry[] }>(`${hosts.groups}/v2/users/${id}/groups/roles`);
      if (!Array.isArray(data)) throw new RobloxError("Roblox sent an unexpected group list");
      const groups = new Map<string, Group>();
      for (const { group, role } of data) {
        const key = String(group.id);
        const entry = groups.get(key) ?? { id: key, name: group.name, roles: [] };
        entry.roles.push({ id: String(role.id), name: role.name, rank: role.rank });
        groups.set(key, entry);
      }
      return groups;
    },

    async group(id: string): Promise<GroupInfo | null> {
      const cached = groupCache.get(id);
      if (cached && Date.now() - cached.at < 60_000) return cached.info;
      try {
        type Role = { id: number; name: string; rank: number; isBase?: boolean };
        const [group, { roles }] = await Promise.all([
          getJson<{ id: number; name: string }>(`${hosts.groups}/v1/groups/${id}`),
          getJson<{ roles: Role[] }>(`${hosts.groups}/v1/groups/${id}/roles`),
        ]);
        const info: GroupInfo = {
          id: String(group.id),
          name: group.name,
          roles: roles
            .filter((r) => r.rank > 0)
            .sort((a, b) => a.rank - b.rank)
            .map((r) => ({ id: String(r.id), name: r.name, rank: r.rank, isBase: r.isBase === true })),
        };
        if (groupCache.size > 500) groupCache.clear();
        groupCache.set(id, { at: Date.now(), info });
        return info;
      } catch (error) {
        if (error instanceof RobloxError && (error.status === 400 || error.status === 404)) return null;
        throw error;
      }
    },
  };
}

export function parseGroupId(input: string): string | null {
  const match = /^\s*(\d{1,15})\s*$/.exec(input) ?? /roblox\.com\/(?:[a-z-]+\/)?(?:groups|communities)\/(\d{1,15})/i.exec(input);
  return match?.[1] ?? null;
}
