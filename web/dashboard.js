"use strict";

const app = document.getElementById("app");
const toast = document.getElementById("toast");
const guildId = location.pathname.split("/")[2];
const added = new Map();
let server = null;
let busy = false;
let toastTimer;
let pollTimer;

function pollSoon() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 2000);
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key.startsWith("aria-")) el.setAttribute(key, value);
    else if (value !== undefined) el[key] = value;
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function say(message, bad = false) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.className = bad ? "show bad" : "show";
  toastTimer = setTimeout(() => (toast.className = ""), bad ? 7000 : 2500);
}

async function call(path, body) {
  let res;
  try {
    res = await fetch(`/dashboard/api/${path}`, body ? { method: "POST", body: JSON.stringify(body) } : {});
  } catch {
    throw new Error("Couldn't reach Tether. Check your connection.");
  }
  if (res.status === 401) {
    location.href = guildId ? `/login?guild=${guildId}` : "/login";
    return new Promise(() => {});
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error ?? "Something went wrong. Please try again.");
  return data;
}

async function act(action, body, done = "Saved") {
  if (busy) return false;
  busy = true;
  app.setAttribute("aria-busy", "true");
  let ok = true;
  try {
    const result = await call(`server/${guildId}/${action}`, body);
    if (action === "group") added.set(result.id, result);
    else server = result;
    say(done);
  } catch (error) {
    ok = false;
    say(error.message, true);
  }
  busy = false;
  app.removeAttribute("aria-busy");
  if (ok || action !== "group") draw();
  return ok;
}

const icon = (s) =>
  s.icon ? h("img", { class: "icon", src: s.icon, alt: "" }) : h("span", { class: "icon", "aria-hidden": "true" }, s.name.slice(0, 1));

function rolePicker(label, { empty, value = "", create, onpick }) {
  const known = server.roles.some((r) => r.id === value);
  const select = h(
    "select",
    { "aria-label": label, onchange: () => onpick(select.value) },
    h("option", { value: "" }, empty),
    create && h("option", { value: "create" }, `Create “${create}”`),
    value && !known && h("option", { value }, "Deleted role"),
    server.roles.map((r) =>
      h("option", { value: r.id, disabled: !r.usable && r.id !== value }, r.usable ? r.name : `${r.name} (can't be given)`),
    ),
  );
  select.value = value;
  return select;
}

function chip(bind) {
  const role = server.roles.find((r) => r.id === bind.roleId);
  const name = role?.name ?? "Deleted role";
  const dot = h("span", { class: "dot" });
  dot.style.background = role?.color ?? "var(--muted)";
  return h(
    "span",
    { class: "chip", title: bind.nickname ? `Nickname: ${bind.nickname}` : undefined },
    dot,
    h("span", {}, name),
    h("button", { type: "button", "aria-label": `Remove ${name} from ${bind.label}`, onclick: () => act("unbind", { id: bind.id }, "Removed") }, "×"),
  );
}

function rankRow(group, { label, rank, binds, request, create }) {
  return h(
    "li",
    {},
    h("div", { class: "rank" }, label, rank !== undefined && h("span", { class: "muted small" }, String(rank))),
    h(
      "div",
      { class: "roles" },
      binds.map(chip),
      request &&
        rolePicker(`Add a role for ${label}`, {
          empty: binds.length ? "Add another…" : "Choose a role…",
          create,
          onpick: (id) => id && act("bind", { groupId: group.id, ...request, roleId: id === "create" ? null : id }),
        }),
    ),
  );
}

function rangeForm(group) {
  const from = h("input", { type: "number", min: 1, max: 255, inputMode: "numeric" });
  const to = h("input", { type: "number", min: 1, max: 255, inputMode: "numeric" });
  let role = "";
  const picker = rolePicker("Role for this range", { empty: "Choose a role…", onpick: (id) => (role = id) });
  return h(
    "details",
    {},
    h("summary", {}, "Give one role to a range of ranks"),
    h(
      "div",
      { class: "range" },
      h("label", {}, "From", from),
      h("label", {}, "To", to),
      h("label", {}, "Role", picker),
      h("button", {
        type: "button",
        onclick: () => {
          if (!from.value || !to.value || !role) return say("Fill in both ranks and pick a role.", true);
          act("bind", { groupId: group.id, kind: "range", minRank: Number(from.value), maxRank: Number(to.value), roleId: role });
        },
      }, "Add"),
    ),
  );
}

function groupCard(group) {
  const binds = server.binds.filter((b) => b.groupId === group.id);
  const of = (kind) => binds.filter((b) => b.kind === kind);
  const known = new Set(group.ranks.map((r) => r.id));
  const gone = of("role").filter((b) => !known.has(b.rankId));
  const match = (create) => {
    const names = new Set(server.roles.map((r) => r.name.toLowerCase()));
    const missing = create ? group.ranks.filter((r) => !names.has(r.name.toLowerCase())).length : 0;
    if (missing && !confirm(`This creates ${missing} new Discord role${missing === 1 ? "" : "s"} in ${server.name}. Carry on?`)) return;
    act("match", { groupId: group.id, create }, "Done");
  };
  return h(
    "section",
    { class: "card" },
    h(
      "div",
      { class: "head" },
      h("h3", {}, group.name),
      h("button", {
        type: "button",
        class: "quiet",
        "aria-label": `Remove ${group.name}`,
        onclick: () => {
          if (binds.length && !confirm(`Remove ${group.name} and its ${binds.length} role rule${binds.length === 1 ? "" : "s"}? People keep the roles they already have.`)) return;
          added.delete(group.id);
          if (binds.length) act("remove-group", { groupId: group.id }, "Removed");
          else draw();
        },
      }, "Remove"),
    ),
    group.missing
      ? h("p", { class: "muted" }, "Roblox didn't send this group's ranks. Reload the page to try again.")
      : [
          h("p", { class: "muted small" }, "Choose a Discord role for each rank, or fill them all in at once:"),
          h(
            "div",
            { class: "row" },
            h("button", { type: "button", class: binds.length ? "" : "main", onclick: () => match(true) }, "Match by name, create missing"),
            h("button", { type: "button", onclick: () => match(false) }, "Only match existing"),
          ),
        ],
    h(
      "ul",
      { class: "ranks" },
      group.ranks.map((r) =>
        rankRow(group, {
          label: r.name, rank: r.rank, binds: of("role").filter((b) => b.rankId === r.id),
          request: { kind: "role", rankId: r.id }, create: r.name,
        }),
      ),
      gone.map((b) => rankRow(group, { label: group.missing ? b.label : `${b.label} (deleted on Roblox)`, binds: [b] })),
      of("range").map((b) => rankRow(group, { label: b.label, binds: [b] })),
      rankRow(group, { label: "Everyone in the group", binds: of("member"), request: group.missing ? null : { kind: "member" }, create: group.name }),
      rankRow(group, { label: "Not in the group", binds: of("guest"), request: group.missing ? null : { kind: "guest" }, create: `Not in ${group.name}` }),
    ),
    !group.missing && rangeForm(group),
  );
}

function groupsSection() {
  const groups = [...server.groups, ...[...added.values()].filter((g) => !server.groups.some((s) => s.id === g.id))];
  const input = h("input", { type: "text", placeholder: "Group link or ID", "aria-label": "Roblox group link or ID", autocomplete: "off" });
  const form = h(
    "form",
    {
      class: "row",
      onsubmit: (event) => {
        event.preventDefault();
        if (input.value.trim()) act("group", { group: input.value }, "Group added");
      },
    },
    input,
    h("button", { type: "submit", class: groups.length ? "" : "main" }, groups.length ? "Add another group" : "Add group"),
  );
  return [
    h("h2", {}, "Roblox groups"),
    h("p", { class: "muted" }, groups.length ? "People get the roles you pick here when they verify." : "Paste the link to your Roblox group to start."),
    groups.map(groupCard),
    h("div", { class: "card" }, form),
  ];
}

const STYLES = [
  ["{smart-name}", "Display name (@username)"],
  ["{roblox-name}", "Roblox username"],
  ["{display-name}", "Roblox display name"],
  ["[{group-rank}] {roblox-name}", "[Group rank] username"],
  ["", "Leave names alone"],
];

function settingsSection() {
  const s = server.settings;
  const preset = STYLES.some(([value]) => value === (s.nickname ?? ""));
  const custom = h("input", { type: "text", value: s.nickname ?? "", maxLength: 100, "aria-label": "Custom nickname style" });
  const customBox = h(
    "div",
    { hidden: preset },
    h("p", { class: "muted small" }, `You can use ${server.placeholders.map((p) => `{${p}}`).join(" ")}`),
    h("div", { class: "row" }, custom, h("button", { type: "button", onclick: () => act("settings", { nickname: custom.value }) }, "Save")),
  );
  const style = h(
    "select",
    {
      onchange: () => {
        customBox.hidden = style.value !== "custom";
        if (style.value === "custom") custom.focus();
        else act("settings", { nickname: style.value });
      },
    },
    STYLES.map(([value, label]) => h("option", { value }, label)),
    h("option", { value: "custom" }, "Custom…"),
  );
  style.value = preset ? (s.nickname ?? "") : "custom";

  const logs = h(
    "select",
    { onchange: () => act("settings", { logChannel: logs.value || null }) },
    h("option", { value: "" }, "Don't log"),
    s.logChannel && !server.channels.some((c) => c.id === s.logChannel) && h("option", { value: s.logChannel }, "A channel you can't see"),
    server.channels.map((c) => h("option", { value: c.id }, `#${c.name}`)),
  );
  logs.value = s.logChannel ?? "";

  const keep = h("input", { type: "checkbox", checked: s.keepRoles, onchange: () => act("settings", { keepRoles: keep.checked }) });
  const pick = (key, label) =>
    rolePicker(label, { empty: "None", value: s[key] ?? "", onpick: (id) => act("settings", { [key]: id || null }) });

  return [
    h("h2", {}, "Server settings"),
    h(
      "div",
      { class: "card fields" },
      h("label", {}, "Verified role", h("small", {}, "Everyone who has linked Roblox"), pick("verifiedRole", "Verified role")),
      h("label", {}, "Unverified role", h("small", {}, "Everyone who joins and hasn't linked yet"), pick("unverifiedRole", "Unverified role")),
      h("div", {}, h("label", {}, "Nicknames", h("small", {}, "What people are called after they verify"), style), customBox),
      h("label", {}, "Log channel", h("small", {}, "Posts a message when someone verifies or unlinks"), logs),
      h("label", { class: "check" }, keep, h("span", {}, "Never take group roles away", h("small", {}, "Otherwise people lose a role when they no longer have the rank for it"))),
    ),
  ];
}

function finishSection() {
  const channel = h(
    "select",
    { "aria-label": "Channel for the Verify button" },
    h("option", { value: "" }, "Choose a channel…"),
    server.channels.map((c) => h("option", { value: c.id }, `#${c.name}`)),
  );
  const r = server.refresh;
  const progress = !r ? "" : r.running ? `Updating… ${r.done} of ${r.total}` : `Last run: ${r.done - r.failed} updated${r.failed ? `, ${r.failed} failed` : ""}.`;
  const from = h("select", { "aria-label": "Server to copy from" }, server.others.map((o) => h("option", { value: o.id }, o.name)));
  return [
    h("h2", {}, "Verify button"),
    h(
      "div",
      { class: "card" },
      h("p", { class: "muted" }, "Posts a message with a Verify button in your server."),
      h("div", { class: "row" }, channel, h("button", {
        type: "button",
        class: server.binds.length ? "main" : "",
        onclick: () => (channel.value ? act("panel", { channelId: channel.value }, "Posted") : say("Choose a channel first.", true)),
      }, "Post it")),
    ),
    h("h2", {}, "Update everyone"),
    h(
      "div",
      { class: "card" },
      h("p", { class: "muted" }, "Changes reach people when they join, verify or use /update. This applies them now to everyone who has already verified."),
      h("div", { class: "row" },
        h("button", {
          type: "button",
          disabled: r?.running === true,
          onclick: () => confirm("Update roles and names for every verified member now?") && act("refresh", {}, "Started"),
        }, "Update everyone now"),
        h("span", { class: "muted", id: "progress" }, progress)),
    ),
    server.others.length > 0 && [
      h("h2", {}, "Copy from another server"),
      h(
        "div",
        { class: "card" },
        h("p", { class: "muted" }, "Brings over its groups, roles and nickname style. Roles are paired by name and created if they're missing. Nothing already here is removed."),
        h("div", { class: "row" }, from, h("button", {
          type: "button",
          onclick: () => confirm(`Copy the setup from ${from.selectedOptions[0].textContent} into ${server.name}?`) && act("copy", { from: from.value }, "Copied"),
        }, "Copy setup")),
      ),
    ],
  ];
}

function draw() {
  const scroll = window.scrollY;
  const openRanges = [...app.querySelectorAll("details")].map((d) => d.open);
  document.title = `${server.name} · Tether`;
  app.replaceChildren(
    ...[
      h("div", { class: "title" }, icon(server), h("div", {}, h("h1", {}, server.name), h("a", { class: "small", href: "/dashboard" }, "All servers"))),
      server.warnings.map((w) => h("p", { class: "warn" }, w)),
      server.notes.length > 0 && h("div", { class: "card" }, h("ul", { class: "notes" }, server.notes.map((n) => h("li", {}, n)))),
      groupsSection(),
      settingsSection(),
      finishSection(),
    ].flat(3).filter(Boolean),
  );
  app.querySelectorAll("details").forEach((d, i) => (d.open = openRanges[i] ?? false));
  window.scrollTo(0, server.notes.length ? 0 : scroll);
  server.notes = [];
  if (server.refresh?.running) pollSoon();
}

async function poll() {
  if (busy) return pollSoon();
  const latest = await call(`server/${guildId}`).catch(() => null);
  const label = document.getElementById("progress");
  if (!latest?.refresh || !label) return;
  const r = latest.refresh;
  server.refresh = r;
  if (!r.running) return draw();
  label.textContent = `Updating… ${r.done} of ${r.total}`;
  pollSoon();
}

function drawServers({ user, servers, invite }) {
  app.replaceChildren(
    h("div", { class: "title" }, h("div", {}, h("h1", {}, "Your servers"), h("span", { class: "muted small" }, `Logged in as ${user}`))),
    ...servers.map((s) =>
      h("a", { class: "card server", href: `/dashboard/${s.id}` }, icon(s),
        h("span", {}, h("strong", {}, s.name), h("span", { class: "muted small" }, s.groups.length ? s.groups.join(", ") : "Not set up yet"))),
    ),
    ...(servers.length ? [] : [h("p", {}, "The bot isn't in any server where you have Manage Server and Manage Roles.")]),
    h("p", {}, h("a", { class: servers.length ? "button" : "button main", href: invite }, servers.length ? "Add to another server" : "Add the bot to a server")),
  );
}

document.getElementById("logout").addEventListener("click", async () => {
  await call("logout", {}).catch(() => {});
  location.href = "/";
});

(async () => {
  try {
    if (!guildId) return drawServers(await call("servers"));
    server = await call(`server/${guildId}`);
    draw();
  } catch (error) {
    app.replaceChildren(h("h1", {}, "That didn't work"), h("p", {}, error.message), h("p", {}, h("a", { href: "/dashboard" }, "All servers")));
  }
})();
