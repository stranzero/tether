export type Config = {
  discordToken: string;
  discordClientId: string;
  discordClientSecret: string;
  robloxClientId: string;
  robloxClientSecret: string;
  baseUrl: string;
  host: string;
  port: number;
  stateDir: string;
  apiKey: string | null;
  contact: string | null;
};

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const missing: string[] = [];
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) missing.push(name);
    return value ?? "";
  };
  const config: Config = {
    discordToken: need("DISCORD_TOKEN"),
    discordClientId: need("DISCORD_CLIENT_ID"),
    discordClientSecret: need("DISCORD_CLIENT_SECRET"),
    robloxClientId: need("ROBLOX_CLIENT_ID"),
    robloxClientSecret: need("ROBLOX_CLIENT_SECRET"),
    baseUrl: need("BASE_URL").replace(/\/+$/, ""),
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT || 8812),
    stateDir: env.STATE || "./state",
    apiKey: env.API_KEY?.trim() || null,
    contact: env.CONTACT?.trim() || null,
  };
  if (missing.length) throw new Error(`Missing settings: ${missing.join(", ")}`);
  const url = new URL(config.baseUrl);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !local) throw new Error("BASE_URL must start with https://");
  if (url.pathname !== "/") throw new Error("BASE_URL must be a bare address with no path");
  if (config.apiKey && config.apiKey.length < 24) throw new Error("API_KEY must be at least 24 characters");
  return config;
}
