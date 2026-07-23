import express from "express";
import { createServer as createViteServer } from "vite";
import { Client, GatewayIntentBits, REST, Routes } from "discord.js";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const app = express();
app.use(express.json());

// ── Discord REST (no gateway, no intents required) ────────────────────────────
const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN!);

// ── Discord Gateway Client (for online/offline presence) ─────────────────────
let gatewayClient: Client | null = null;
let botOnline = false;

async function startBot() {
  if (gatewayClient) return;
  gatewayClient = new Client({ intents: [GatewayIntentBits.Guilds] });
  gatewayClient.once("ready", () => {
    botOnline = true;
    console.log(`🟢 Bot is now ONLINE as ${gatewayClient?.user?.tag}`);
  });
  await gatewayClient.login(process.env.DISCORD_TOKEN!);
}

async function stopBot() {
  if (!gatewayClient) return;
  await gatewayClient.destroy();
  gatewayClient = null;
  botOnline = false;
  console.log("🔴 Bot is now OFFLINE");
}

let guildId: string | null = process.env.GUILD_ID ?? null;

// Auto-detect guild on startup
async function detectGuild() {
  if (guildId) return;
  try {
    const guilds = (await rest.get(Routes.userGuilds())) as Array<{ id: string; name: string }>;
    if (guilds.length > 0) {
      guildId = guilds[0].id;
      console.log(`🏰 Auto-detected guild: ${guilds[0].name} (${guildId})`);
    } else {
      console.warn("⚠️  Bot is not in any guild");
    }
  } catch (e) {
    console.error("Failed to detect guild:", e);
  }
}

function requireGuild(res: express.Response): guildId is string {
  if (!guildId) {
    res.status(503).json({ error: "No guild found. Add GUILD_ID to .env" });
    return false;
  }
  return true;
}

function hexColor(color: number) {
  if (!color) return "#99AAB5";
  return `#${color.toString(16).padStart(6, "0")}`;
}

// ── Bot status API ────────────────────────────────────────────────────────────
app.get("/api/bot/status", (_req, res) => {
  res.json({ online: botOnline, tag: gatewayClient?.user?.tag ?? null });
});

app.post("/api/bot/start", async (_req, res) => {
  try {
    await startBot();
    res.json({ ok: true, online: botOnline });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? "Failed to start bot" });
  }
});

app.post("/api/bot/stop", async (_req, res) => {
  try {
    await stopBot();
    res.json({ ok: true, online: false });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? "Failed to stop bot" });
  }
});

// ── API routes ────────────────────────────────────────────────────────────────

app.get("/api/guild", async (_req, res) => {
  if (!requireGuild(res)) return;
  try {
    const g = (await rest.get(Routes.guild(guildId!), {
      query: new URLSearchParams({ with_counts: "true" }),
    })) as any;
    res.json({
      id: g.id,
      name: g.name,
      icon: g.icon
        ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=128`
        : null,
      memberCount: g.approximate_member_count ?? g.member_count ?? 0,
      onlineCount: g.approximate_presence_count ?? 0,
      boostTier: g.premium_tier ?? 0,
    });
  } catch {
    res.status(500).json({ error: "Failed to fetch guild" });
  }
});

app.get("/api/members", async (_req, res) => {
  if (!requireGuild(res)) return;
  try {
    // Fetch up to 1000 members via REST (no privileged intent needed)
    const members = (await rest.get(Routes.guildMembers(guildId!), {
      query: new URLSearchParams({ limit: "1000" }),
    })) as any[];

    const roles = (await rest.get(Routes.guildRoles(guildId!))) as any[];
    const roleMap = Object.fromEntries(roles.map((r: any) => [r.id, r]));

    res.json(
      members.map((m) => ({
        id: m.user.id,
        username: m.user.username,
        displayName: m.nick ?? m.user.global_name ?? m.user.username,
        avatar: m.user.avatar
          ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png?size=64`
          : null,
        isBot: m.user.bot ?? false,
        joinedAt: m.joined_at ?? null,
        roles: (m.roles as string[])
          .map((rid) => roleMap[rid])
          .filter(Boolean)
          .sort((a: any, b: any) => b.position - a.position)
          .map((r: any) => ({
            id: r.id,
            name: r.name,
            color: hexColor(r.color),
            position: r.position,
            unicodeEmoji: r.unicode_emoji ?? null,
            icon: r.icon ?? null,
          })),
      }))
    );
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to fetch members" });
  }
});

app.get("/api/roles", async (_req, res) => {
  if (!requireGuild(res)) return;
  try {
    const roles = (await rest.get(Routes.guildRoles(guildId!))) as any[];
    res.json(
      roles
        .sort((a, b) => b.position - a.position)
        .map((r) => ({
          id: r.id,
          name: r.name,
          color: hexColor(r.color),
          position: r.position,
          isEveryone: r.name === "@everyone",
          isManaged: r.managed,
          unicodeEmoji: r.unicode_emoji ?? null,
          icon: r.icon ?? null,
        }))
    );
  } catch {
    res.status(500).json({ error: "Failed to fetch roles" });
  }
});

app.get("/api/channels", async (_req, res) => {
  if (!requireGuild(res)) return;
  try {
    const channels = (await rest.get(Routes.guildChannels(guildId!))) as any[];
    res.json(
      channels
        .filter((c) => c.type === 0) // text channels only
        .sort((a, b) => a.position - b.position)
        .map((c) => ({ id: c.id, name: c.name, type: c.type }))
    );
  } catch {
    res.status(500).json({ error: "Failed to fetch channels" });
  }
});

app.post("/api/members/:id/roles/:roleId", async (req, res) => {
  if (!requireGuild(res)) return;
  try {
    await rest.put(Routes.guildMemberRole(guildId!, req.params.id, req.params.roleId));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to add role" });
  }
});

app.delete("/api/members/:id/roles/:roleId", async (req, res) => {
  if (!requireGuild(res)) return;
  try {
    await rest.delete(Routes.guildMemberRole(guildId!, req.params.id, req.params.roleId));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to remove role" });
  }
});

app.post("/api/members/:id/kick", async (req, res) => {
  if (!requireGuild(res)) return;
  try {
    await rest.delete(Routes.guildMember(guildId!, req.params.id));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to kick member" });
  }
});

app.post("/api/members/:id/ban", async (req, res) => {
  if (!requireGuild(res)) return;
  try {
    await rest.put(Routes.guildBan(guildId!, req.params.id));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to ban member" });
  }
});

app.get("/api/members/:id/inspect", async (req, res) => {
  if (!requireGuild(res)) return;
  try {
    const m = (await rest.get(Routes.guildMember(guildId!, req.params.id))) as any;
    const user = m.user;
    const accountAgeDays = Math.floor(
      (Date.now() - Number(BigInt(user.id) >> 22n) - 1420070400000) / 86_400_000
    );
    const hasAvatar = !!user.avatar;
    const flags: string[] = [];
    let score = 0;

    if (accountAgeDays > 365) score += 40;
    else if (accountAgeDays > 30) score += 20;
    else if (accountAgeDays < 7) flags.push("New account (less than 7 days old)");

    if (hasAvatar) score += 20;
    else flags.push("No profile picture");

    if (m.joined_at) {
      const joinedDays = Math.floor((Date.now() - new Date(m.joined_at).getTime()) / 86_400_000);
      if (joinedDays > 30) score += 20;
      else if (joinedDays < 1) flags.push("Joined the server today");
    }

    if ((m.roles as string[]).length > 0) score += 20;

    score = Math.min(100, score);
    const safetyLevel = score >= 70 ? "safe" : score >= 40 ? "suspicious" : "danger";

    res.json({
      safetyScore: score,
      safetyLevel,
      accountAgeDays,
      hasAvatar,
      createdAt: new Date(Number(BigInt(user.id) >> 22n) + 1420070400000).toISOString(),
      joinedAt: m.joined_at ?? null,
      flags,
    });
  } catch {
    res.status(500).json({ error: "Failed to inspect member" });
  }
});

app.post("/api/members/:id/dm", async (req, res) => {
  try {
    const dm = (await rest.post(Routes.userChannels(), {
      body: { recipient_id: req.params.id },
    })) as any;
    await rest.post(Routes.channelMessages(dm.id), {
      body: { content: req.body.message },
    });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to send DM" });
  }
});

app.post("/api/channels/:id/messages", async (req, res) => {
  try {
    await rest.post(Routes.channelMessages(req.params.id), {
      body: { content: req.body.content },
    });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to send message" });
  }
});

// ── Hire endpoint ─────────────────────────────────────────────────────────────
const LEADER_ROLE_ID           = "1513100252356280441";
const DEPUTY_ROLE_ID           = "1513100282295222434";
const BASIC_ROLE_ID            = "1266445963271344148";
const SUPERVISION_ROLE_ID      = "1513275629108334854";

function generateRefId() {
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const l1 = L[Math.floor(Math.random() * L.length)];
  const n1 = String(Math.floor(Math.random() * 90 + 10));
  const l2 = L[Math.floor(Math.random() * L.length)];
  const n2 = String(Math.floor(Math.random() * 90 + 10));
  return `${l1}${n1}-${l2}${n2}`;
}

// ── Archive store ─────────────────────────────────────────────────────────────
interface ArchiveEntry {
  id: string;
  type: "hire" | "oversight" | "code-update" | "promotion";
  timestamp: string;
  refId: string;
  ok: boolean;
  errors: string[];
  details: Record<string, any>;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ARCHIVE_FILE = path.join(__dirname, "archive.json");

let archive: ArchiveEntry[] = [];

try {
  if (fs.existsSync(ARCHIVE_FILE)) {
    archive = JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf8"));
  }
} catch { archive = []; }

function appendArchive(entry: Omit<ArchiveEntry, "id" | "timestamp">) {
  const full: ArchiveEntry = {
    id: Math.random().toString(36).slice(2, 10),
    timestamp: new Date().toISOString(),
    ...entry,
  };
  archive.unshift(full);
  if (archive.length > 500) archive = archive.slice(0, 500);
  try { fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(archive, null, 2)); } catch {}
}

app.get("/api/archive", (_req, res) => {
  res.json(archive);
});

app.post("/api/hire", async (req, res) => {
  if (!requireGuild(res)) return;
  const { userId, name, code, roleId, approver, channelId } =
    req.body as {
      userId: string; name: string; code: string;
      roleId: string; approver: "leader" | "deputy"; channelId: string;
    };

  const approverRoleId = approver === "leader" ? LEADER_ROLE_ID : DEPUTY_ROLE_ID;
  const refId = generateRefId();
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Set nickname (non-fatal — requires bot role above member in hierarchy)
  try {
    await rest.patch(Routes.guildMember(guildId!, userId), {
      body: { nick: `${name} [${code}]` },
    });
  } catch (e: any) {
    const code = e?.rawError?.code ?? e?.code ?? "unknown";
    if (code === 50013) {
      warnings.push("لم يتم تغيير الاسم: البوت لا يملك صلاحية MANAGE_NICKNAMES أو رتبته أقل من رتبة العضو — ارفع رتبة البوت في إعدادات الديسكورد");
    } else if (code === 50035 || code === 50028) {
      warnings.push("لم يتم تغيير الاسم: الاسم يحتوي على رموز غير مسموح بها");
    } else {
      warnings.push(`لم يتم تغيير الاسم (كود الخطأ: ${code})`);
    }
  }

  // 2. Basic role
  try {
    await rest.put(Routes.guildMemberRole(guildId!, userId, BASIC_ROLE_ID));
  } catch { errors.push("فشل إضافة الرتبة الأساسية"); }

  // 3. New rank role
  try {
    await rest.put(Routes.guildMemberRole(guildId!, userId, roleId));
  } catch { errors.push("فشل إضافة رتبة التعيين"); }

  // 4. Send decision message
  const message = [
    `تم توظيف دفعة في <@&${BASIC_ROLE_ID}> بعد الاعتماد من قبل <@&${approverRoleId}>`,
    ``,
    `**تعيين جديد برتبة <@&${roleId}>**`,
    ``,
    `<@${userId}>`,
    ``,
    `\`\`\`${refId}\`\`\``,
  ].join("\n");

  try {
    await rest.post(Routes.channelMessages(channelId), { body: { content: message } });
  } catch { errors.push("فشل إرسال الرسالة للقناة"); }

  const hireOk = errors.length === 0;
  appendArchive({ type: "hire", refId, ok: hireOk, errors, details: { userId, name, code, roleId, approver, channelId } });
  res.json({ ok: hireOk, refId, errors, warnings });
});

// ── Oversight endpoint ────────────────────────────────────────────────────────
app.post("/api/oversight", async (req, res) => {
  if (!requireGuild(res)) return;
  const { userId, currentRoleId, newRoleId, channelId } =
    req.body as { userId: string; currentRoleId: string; newRoleId: string; channelId: string };

  const refId = generateRefId();
  const errors: string[] = [];
  const warnings: string[] = [];

  // Send message first
  const message = [
    `**بعد مراجعة الجهود المبذولة للمذكور <@${userId}> من قبل <@&${SUPERVISION_ROLE_ID}> قررنا بما هو اتي :**`,
    ``,
    `**قبول ترشيحه من رتبة <@&${currentRoleId}> الى رتبة <@&${newRoleId}>**`,
    ``,
    `**اعانك الله على مهامك والامانة المترتبة على رتبتك الحالية**`,
    ``,
    `**خالص التقدير**`,
    `**<@&${SUPERVISION_ROLE_ID}>**`,
    ``,
    `\`\`\`${refId}\`\`\``,
  ].join("\n");

  try {
    await rest.post(Routes.channelMessages(channelId), { body: { content: message } });
  } catch { errors.push("فشل إرسال الرسالة للقناة"); }

  // Remove current role
  try {
    await rest.delete(Routes.guildMemberRole(guildId!, userId, currentRoleId));
  } catch { errors.push("فشل إزالة الرتبة الحالية"); }

  // Add new role
  try {
    await rest.put(Routes.guildMemberRole(guildId!, userId, newRoleId));
  } catch { errors.push("فشل إضافة الرتبة الجديدة"); }

  const oversightOk = errors.length === 0;
  appendArchive({ type: "oversight", refId, ok: oversightOk, errors, details: { userId, currentRoleId, newRoleId, channelId } });
  res.json({ ok: oversightOk, refId, errors, warnings });
});

// ── Code update endpoint ──────────────────────────────────────────────────────
app.post("/api/code-update", async (req, res) => {
  if (!requireGuild(res)) return;
  const { members, approver, channelId } =
    req.body as {
      members: Array<{ userId: string; currentCode: string; newCode: string }>;
      approver: "leader" | "deputy";
      channelId: string;
    };

  const approverRoleId = approver === "leader" ? LEADER_ROLE_ID : DEPUTY_ROLE_ID;
  const refId = generateRefId();
  const errors: string[] = [];
  const warnings: string[] = [];

  // Update each member's nickname
  for (const m of members) {
    try {
      const memberData = (await rest.get(Routes.guildMember(guildId!, m.userId))) as any;
      const currentNick = memberData.nick ?? memberData.user?.global_name ?? memberData.user?.username ?? "";
      // Replace old code bracket or append new one
      const baseName = currentNick.replace(/\s*\[.*?\]$/, "").trim();
      await rest.patch(Routes.guildMember(guildId!, m.userId), {
        body: { nick: `${baseName} [${m.newCode}]` },
      });
    } catch (e: any) {
      const code = e?.rawError?.code ?? e?.code ?? "unknown";
      if (code === 50013) {
        warnings.push(`لم يتم تحديث كنية <@${m.userId}>: البوت يحتاج صلاحية MANAGE_NICKNAMES أو رتبته أقل`);
      } else {
        warnings.push(`لم يتم تحديث كنية <@${m.userId}> (كود: ${code})`);
      }
    }
  }

  // Build and send message
  const memberLines = members
    .map(m => `<@${m.userId}> من \`[${m.currentCode}]\` الى \`[${m.newCode}]\``)
    .join("\n");

  const message = [
    `تم تحديث اكواد <@&${BASIC_ROLE_ID}> بعد الاعتماد من قبل <@&${approverRoleId}>`,
    ``,
    memberLines,
    ``,
    `\`\`\`${refId}\`\`\``,
  ].join("\n");

  try {
    await rest.post(Routes.channelMessages(channelId), { body: { content: message } });
  } catch { errors.push("فشل إرسال الرسالة للقناة"); }

  const codeOk = errors.length === 0;
  appendArchive({ type: "code-update", refId, ok: codeOk, errors, details: { members, approver, channelId } });
  res.json({ ok: codeOk, refId, errors, warnings });
});

// ── Promotion endpoint ────────────────────────────────────────────────────────
app.post("/api/promotion", async (req, res) => {
  if (!requireGuild(res)) return;
  const { members, approver, channelId } =
    req.body as {
      members: Array<{ userId: string; currentRoleId: string | null; newRoleId: string }>;
      approver: "leader" | "deputy";
      channelId: string;
    };

  const approverRoleId = approver === "leader" ? LEADER_ROLE_ID : DEPUTY_ROLE_ID;
  const refId = generateRefId();
  const errors: string[] = [];

  // For each member: remove old role (if set), add new role
  for (const m of members) {
    if (m.currentRoleId) {
      try {
        await rest.delete(Routes.guildMemberRole(guildId!, m.userId, m.currentRoleId));
      } catch { errors.push(`فشل إزالة الرتبة القديمة لـ <@${m.userId}>`); }
    }
    try {
      await rest.put(Routes.guildMemberRole(guildId!, m.userId, m.newRoleId));
    } catch { errors.push(`فشل إضافة الرتبة الجديدة لـ <@${m.userId}>`); }
  }

  // Build message — group each role with its members, sorted by Discord role position desc
  const roleGroups = new Map<string, string[]>();
  for (const m of members) {
    if (!roleGroups.has(m.newRoleId)) roleGroups.set(m.newRoleId, []);
    roleGroups.get(m.newRoleId)!.push(m.userId);
  }

  // Fetch guild roles to get position data for sorting
  let rolePositions = new Map<string, number>();
  try {
    const guildRoles = (await rest.get(Routes.guildRoles(guildId!))) as Array<{ id: string; position: number }>;
    for (const r of guildRoles) rolePositions.set(r.id, r.position);
  } catch { /* fall back to insertion order if fetch fails */ }

  const sortedGroups = [...roleGroups.entries()].sort((a, b) => {
    return (rolePositions.get(b[0]) ?? 0) - (rolePositions.get(a[0]) ?? 0);
  });

  const sections: string[] = [];
  for (const [roleId, userIds] of sortedGroups) {
    sections.push(`<@&${roleId}>\n\n${userIds.map(id => `<@${id}>`).join("\n")}`);
  }

  const message = [
    `قررنا إصدار لائحة بأسماء الأشخاص المستحقين للترقية <@&${BASIC_ROLE_ID}> بعد الاعتماد من قبل <@&${approverRoleId}>`,
    ``,
    sections.join("\n\n"),
    ``,
    `\`\`\`${refId}\`\`\``,
  ].join("\n");

  try {
    await rest.post(Routes.channelMessages(channelId), { body: { content: message } });
  } catch { errors.push("فشل إرسال الرسالة للقناة"); }

  const promoOk = errors.length === 0;
  appendArchive({ type: "promotion", refId, ok: promoOk, errors, details: { members, approver, channelId } });
  res.json({ ok: promoOk, refId, errors });
});

app.post("/api/roles/bulk-add", async (req, res) => {
  if (!requireGuild(res)) return;
  const { memberIds, roleIds } = req.body as { memberIds: string[]; roleIds: string[] };
  let success = 0, failed = 0;
  for (const mid of memberIds) {
    for (const rid of roleIds) {
      try {
        await rest.put(Routes.guildMemberRole(guildId!, mid, rid));
        success++;
      } catch { failed++; }
    }
  }
  res.json({ success, failed, message: `${success} operations succeeded` });
});

app.post("/api/roles/bulk-remove", async (req, res) => {
  if (!requireGuild(res)) return;
  const { memberIds, roleIds } = req.body as { memberIds: string[]; roleIds: string[] };
  let success = 0, failed = 0;
  for (const mid of memberIds) {
    for (const rid of roleIds) {
      try {
        await rest.delete(Routes.guildMemberRole(guildId!, mid, rid));
        success++;
      } catch { failed++; }
    }
  }
  res.json({ success, failed, message: `${success} operations succeeded` });
});

// ── Vite dev middleware ───────────────────────────────────────────────────────
async function startServer() {
  await detectGuild();

  const vite = await createViteServer({
    root: "./client",
    server: {
      middlewareMode: true,
      allowedHosts: true as any,
    },
    appType: "spa",
  });

  app.use(vite.middlewares);

  const PORT = parseInt(process.env.PORT ?? "5000");
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`✅ Dashboard running on port ${PORT}`);
  });
}

startServer().catch(console.error);
