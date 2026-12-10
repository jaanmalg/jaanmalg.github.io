// IceCraft CRM — почта jaan@icecraft.ee в CRM.
//   POST {action:"sync"}  — забирает новые письма из «Входящих» и «Отправленных» (IMAP) в коллекцию emails.
//                           Запускается по расписанию (pg_cron) и кнопкой «Проверить почту» в CRM.
//   POST {action:"send", to, cc?, subject, text, quote?, venueId?, inReplyTo?, references?, draftId?, signature?, attachments?:[{name,type,data(base64)}]}
//                         — только для вошедшего пользователя CRM (owner/editor): отправляет письмо (SMTP 465),
//                           кладёт копию в «Отправленные» и сразу пишет его в emails.
// Секреты функции: MAIL_PASSWORD (обязательно), MAIL_USER, MAIL_HOST (по умолчанию jaan@icecraft.ee / mail.adm.tools).
import { createClient } from "npm:@supabase/supabase-js@2";
import PostalMime from "npm:postal-mime@2.4.4";
import { Imap, smtpSend, buildMime, type Att } from "./wire.ts";

const HOST = Deno.env.get("MAIL_HOST") || "mail.adm.tools";
const USER = (Deno.env.get("MAIL_USER") || "jaan@icecraft.ee").toLowerCase();
const PASS = Deno.env.get("MAIL_PASSWORD") || "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SB_URL, SERVICE, { auth: { persistSession: false } });

const BATCH = 8; // писем за один проход на папку (лимит CPU у функций)
const TEXT_MAX = 15000;
const FREE = new Set(["gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com", "yahoo.com", "icloud.com", "me.com", "mail.ru", "inbox.ru", "bk.ru", "list.ru", "yandex.ru", "ya.ru", "mail.ee", "hot.ee", "online.ee", "neti.ee", "inbox.lv", "gmx.com", "gmx.de", "proton.me", "protonmail.com", "icecraft.ee"]);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

/* ---------- база ---------- */
async function getDoc(c: string, id: string) {
  const { data, error } = await admin.from("docs").select("data").eq("collection", c).eq("id", id).maybeSingle();
  if (error) throw error;
  return data?.data ?? null;
}
async function putDocs(c: string, rows: { id: string; data: unknown }[]) {
  if (!rows.length) return;
  const { error } = await admin.from("docs").upsert(rows.map((r) => ({ collection: c, id: r.id, data: r.data })));
  if (error) throw error;
}
async function existing(ids: string[]) {
  if (!ids.length) return new Map<string, any>();
  const { data, error } = await admin.from("docs").select("id,data").eq("collection", "emails").in("id", ids);
  if (error) throw error;
  return new Map((data || []).map((r: any) => [r.id, r.data]));
}

/* ---------- сопоставление с заведениями ---------- */
type Matcher = (addrs: string[]) => string;
async function venueMatcher(): Promise<Matcher> {
  const byEmail = new Map<string, string>(), byDomain = new Map<string, Set<string>>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("docs").select("id,data").eq("collection", "venues").range(from, from + 999);
    if (error) throw error;
    for (const r of data || []) {
      const list = String(r.data?.email || "").toLowerCase().split(/[\s,;]+/).filter((x) => x.includes("@"));
      for (const e of list) {
        byEmail.set(e, r.id);
        const d = e.split("@")[1];
        if (d && !FREE.has(d)) { if (!byDomain.has(d)) byDomain.set(d, new Set()); byDomain.get(d)!.add(r.id); }
      }
    }
    if (!data || data.length < 1000) break;
  }
  return (addrs) => {
    const a = addrs.map((x) => x.toLowerCase()).filter((x) => x && x !== USER);
    for (const e of a) if (byEmail.has(e)) return byEmail.get(e)!;
    for (const e of a) { const s = byDomain.get(e.split("@")[1]); if (s && s.size === 1) return [...s][0]; }
    return "";
  };
}

/* ---------- письма ---------- */
async function emailId(messageId: string) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(messageId.trim().toLowerCase())));
  return "m-" + Array.from(h.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
const addr = (x: any) => (x && x.address ? { address: String(x.address).toLowerCase(), name: x.name || "" } : null);
const addrs = (l: any) => (Array.isArray(l) ? l.flatMap((x: any) => (x.group ? x.group.map(addr) : [addr(x)])).filter(Boolean) : []);
function htmlToText(h: string) {
  return h.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
// Текст без процитированной переписки — для просмотра и для агентов.
function mainPart(t: string) {
  const lines = t.split("\n");
  const stop = /^(>|On .+wrote:|.+ kirjutas.*:$|.+ написал.*:$|.+ написала.*:$|-{2,} ?(Original|Forwarded|Algne|Исходное)|From: .+|Kellelt: .+|От: .+|Saatja: .+)/i;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (stop.test(l) || (/^(On|Kuupäev|Date)\b/.test(l) && /(wrote|kirjutas|написал)/i.test((lines[i + 1] || "") + l))) break;
    out.push(lines[i]);
  }
  return out.join("\n").trim() || t.trim();
}

function toDoc(p: any, folder: string, uid: number, match: Matcher) {
  const from = addr(p.from) || { address: "", name: "" };
  const to = addrs(p.to), cc = addrs(p.cc);
  const out = folder !== "INBOX" || from.address === USER;
  const text = (p.text || (p.html ? htmlToText(p.html) : "")).replace(/\r/g, "");
  const main = mainPart(text);
  const date = p.date ? new Date(p.date).toISOString() : new Date().toISOString();
  return {
    messageId: p.messageId || "", inReplyTo: p.inReplyTo || "", references: Array.isArray(p.references) ? p.references.join(" ") : (p.references || ""),
    folder, uid, direction: out ? "out" : "in",
    from, to, cc, subject: (p.subject || "").slice(0, 500), date,
    text: text.slice(0, TEXT_MAX), main: main.slice(0, 6000), snippet: main.replace(/\s+/g, " ").slice(0, 220),
    attachments: (p.attachments || []).filter((a: any) => a.disposition !== "inline" || a.filename).map((a: any) => ({ name: a.filename || "файл", type: a.mimeType || "", size: a.content?.byteLength || 0 })).slice(0, 20),
    venueId: match(out ? [...to, ...cc].map((x: any) => x.address) : [from.address]),
    syncedAt: new Date().toISOString(),
  };
}

async function imap() {
  if (!PASS) throw new Error("Нет секрета MAIL_PASSWORD в настройках функции");
  const conn = await Deno.connectTls({ hostname: HOST, port: 993 });
  const c = new Imap(conn);
  await c.greet();
  await c.login(USER, PASS);
  return c;
}
async function sentPath(c: Imap) {
  const list = await c.list();
  const s = list.find((m) => /\\Sent\b/i.test(m.flags)) || list.find((m) => /^(INBOX[./])?(Sent|Sent Messages|Sent Items|Отправленные)$/i.test(m.path));
  return s ? s.path : "";
}

async function syncFolder(c: Imap, path: string, kind: string, st: any, match: Matcher) {
  let added = 0, more = false;
  const mb = await c.examine(path);
  const v = mb.uidValidity;
  if (st.uidValidity !== v) { st.uidValidity = v; st.lastUid = 0; }
  if (!mb.exists) return { added, more };
  const uids = (await c.uidsFrom(st.lastUid + 1)).filter((u) => u > st.lastUid);
  const batch = uids.slice(0, BATCH);
  more = uids.length > batch.length;
  if (!batch.length) return { added, more };
  const docs: { id: string; data: any }[] = [];
  for (const m of await c.fetchRaw(batch)) { // до 200 КБ на письмо: текст и заголовки, без тяжёлых вложений
    try {
      const p: any = await PostalMime.parse(m.raw);
      if (!p.messageId) p.messageId = `<${kind}-${v}-${m.uid}@local>`;
      docs.push({ id: await emailId(p.messageId), data: toDoc(p, kind, m.uid, match) });
    } catch (e) { console.error("parse", path, m.uid, e); }
  }
  const uniq = [...new Map(docs.map((d) => [d.id, d])).values()]; // одно письмо может лежать в ящике дважды
  const old = await existing(uniq.map((d) => d.id));
  for (const d of uniq) {
    const o = old.get(d.id);
    if (o) { // уже есть (например, отправлено из CRM) — не теряем ручную привязку и пометки
      d.data = { ...d.data, ...(o.venueManual ? { venueId: o.venueId, venueManual: true } : {}), ...(o.draftId ? { draftId: o.draftId } : {}), ...(o.sentFromCrm ? { sentFromCrm: true } : {}), ...(o.sentFromCrm && o.attachments?.length ? { attachments: o.attachments } : {}), ...(o.read ? { read: o.read } : {}), ...(o.logged ? { logged: true } : {}) };
    } else added++;
  }
  await putDocs("emails", uniq);
  st.lastUid = Math.max(st.lastUid, ...batch); // сдвигаемся только после успешной записи
  return { added, more };
}

async function sync() {
  const st: any = (await getDoc("mailsync", "state")) || {};
  if (st.runningUntil && Date.parse(st.runningUntil) > Date.now()) return { skipped: "уже идёт" };
  st.runningUntil = new Date(Date.now() + 90_000).toISOString();
  await putDocs("mailsync", [{ id: "state", data: st }]);
  const res: any = { added: 0, more: false };
  let c: Imap | null = null;
  try {
    c = await imap();
    const match = await venueMatcher();
    st.folders = st.folders || {};
    const sp = await sentPath(c);
    for (const [path, kind] of [["INBOX", "INBOX"], [sp, "Sent"]] as const) {
      if (!path) continue;
      const fs = (st.folders[kind] = st.folders[kind] || { uidValidity: "", lastUid: 0 });
      const r = await syncFolder(c, path, kind, fs, match);
      console.log("sync:", kind, JSON.stringify(r));
      res.added += r.added; res.more = res.more || r.more;
    }
    st.lastOkAt = new Date().toISOString(); st.lastError = ""; st.sentPath = sp;
  } catch (e) {
    st.lastError = String((e as Error)?.message || e).slice(0, 300); res.error = st.lastError;
  } finally {
    try { await c?.logout(); } catch (_) { /* */ }
    st.lastRunAt = new Date().toISOString(); st.runningUntil = ""; st.more = res.more;
    await putDocs("mailsync", [{ id: "state", data: st }]);
  }
  return res;
}

/* ---------- отправка ---------- */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const SIG_TXT = "\n\n--\nJaan Malgin\nFounder / Sales · IceCraft\n+372 5837 5766 · jaan@icecraft.ee · icecraft.ee\nPremium cocktail ice";
const SIG_HTML = `<table cellpadding="0" cellspacing="0" style="margin-top:18px;font-family:Georgia,serif;color:#2a2f36"><tr>
<td style="padding-right:18px;border-right:1px solid #8a93a0;vertical-align:top"><div style="font-size:16px">Jaan Malgin</div><div style="font-size:10px;letter-spacing:2px;color:#6b7380">FOUNDER / SALES</div>
<div style="font-size:12px;margin-top:8px">+372 5837 5766<br><a href="mailto:jaan@icecraft.ee" style="color:#2a2f36">jaan@icecraft.ee</a><br><a href="https://icecraft.ee" style="color:#2a2f36">icecraft.ee</a></div></td>
<td style="padding-left:18px;vertical-align:top"><div style="font-size:22px;letter-spacing:6px">ICECRAFT</div><div style="font-size:10px;letter-spacing:3px;color:#6b7380">THE ART OF ICE</div>
<div style="font-size:13px;font-style:italic;margin-top:8px">Premium cocktail ice</div><div style="font-size:11px;color:#6b7380">Cocktail Ice • Custom Ice Blocks • Ice Sculptures</div></td></tr></table>`;
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[a-z]{2,}$/i;
const splitAddr = (s: unknown) => String(s || "").split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

async function member(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const u = createClient(SB_URL, ANON, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: ud } = await u.auth.getUser(auth.slice(7));
  if (!ud?.user) return null;
  const { data } = await u.from("crm_members").select("role").eq("user_id", ud.user.id).maybeSingle();
  return data && ["owner", "editor"].includes(data.role) ? ud.user : null;
}

// фото к письму: до 10 картинок, всего до 15 МБ (CRM заранее сжимает их в браузере)
const ATT_MAX = 10, ATT_BYTES = 15 * 1024 * 1024;
function attachmentsIn(list: unknown): Att[] {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > ATT_MAX) throw new Error(`Слишком много фото (больше ${ATT_MAX})`);
  let total = 0;
  return list.map((a: any, i: number) => {
    const type = String(a?.type || "").toLowerCase();
    if (!/^image\/(jpeg|png|gif|webp|heic|heif)$/.test(type)) throw new Error("Можно прикреплять только фото (JPEG, PNG, GIF, WebP, HEIC)");
    const b64 = String(a?.data || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error("Повреждённый файл фото");
    total += Math.floor(b64.length * 3 / 4);
    if (total > ATT_BYTES) throw new Error("Фото вместе больше 15 МБ — уберите часть");
    const ext = type.split("/")[1].replace("jpeg", "jpg");
    let name = String(a?.name || "").replace(/[\r\n"\\/]+/g, " ").trim().slice(0, 100) || `photo-${i + 1}.${ext}`;
    if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += "." + ext;
    return { name, type, b64 };
  });
}

async function send(b: any, user: any) {
  if (!PASS) throw new Error("Нет секрета MAIL_PASSWORD в настройках функции");
  const to = splitAddr(b.to), cc = splitAddr(b.cc);
  const bad = [...to, ...cc].filter((x) => !EMAIL_RE.test(x));
  if (!to.length) throw new Error("Не указан получатель");
  if (bad.length) throw new Error("Неверный адрес: " + bad.join(", "));
  if (to.length + cc.length > 10) throw new Error("Слишком много получателей (больше 10)");
  const subject = String(b.subject || "").trim().slice(0, 300);
  const body = String(b.text || "").replace(/\r/g, "").trim();
  if (!subject) throw new Error("Пустая тема");
  if (!body) throw new Error("Пустой текст письма");
  if (body.length > 20000) throw new Error("Слишком длинный текст");
  const atts = attachmentsIn(b.attachments);
  const sig = b.signature !== false;
  const quote = String(b.quote || "").replace(/\r/g, "").trim().slice(0, 20000); // цитата идёт после подписи
  const text = body + (sig ? SIG_TXT : "") + (quote ? "\n\n" + quote : "");
  const qHtml = quote ? `<div style="margin-top:18px;padding-left:10px;border-left:2px solid #c5ccd3;color:#5b6570;font-family:Arial,Helvetica,sans-serif;font-size:13px">${esc(quote.replace(/^> ?/gm, "")).replace(/\n/g, "<br>")}</div>` : "";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1d2329">${esc(body).replace(/\n/g, "<br>")}</div>${sig ? SIG_HTML : ""}${qHtml}`;
  const messageId = `<${crypto.randomUUID()}@icecraft.ee>`;
  const opts: any = { from: { name: "Jaan Malgin", address: USER }, to, cc: cc.length ? cc : undefined, subject, text, html, messageId, date: new Date() };
  if (b.inReplyTo) { opts.inReplyTo = String(b.inReplyTo); opts.references = String(b.references || b.inReplyTo); }
  const raw = buildMime({ from: opts.from, to, cc, subject, text, html, messageId, inReplyTo: opts.inReplyTo, references: opts.references, date: opts.date, attachments: atts });
  await smtpSend(await Deno.connectTls({ hostname: HOST, port: 465 }), USER, PASS, USER, [...to, ...cc], raw);

  let appended = false, appendError = "";
  try {
    const c = await imap();
    try { const sp = await sentPath(c); if (sp) { await c.append(sp, raw); appended = true; } else appendError = "папка «Отправленные» не найдена"; }
    finally { try { await c.logout(); } catch (_) { /* */ } }
  } catch (e) { appendError = String((e as Error)?.message || e).slice(0, 200); }

  const id = await emailId(messageId);
  const match = await venueMatcher();
  const venueId = String(b.venueId || "") || match([...to, ...cc]);
  const now = new Date().toISOString();
  await putDocs("emails", [{ id, data: {
    messageId, inReplyTo: opts.inReplyTo || "", references: opts.references || "", folder: "Sent", uid: 0, direction: "out",
    from: { address: USER, name: "Jaan Malgin" }, to: to.map((a) => ({ address: a, name: "" })), cc: cc.map((a) => ({ address: a, name: "" })),
    subject, date: now, text: text.slice(0, TEXT_MAX), main: body.slice(0, 6000), snippet: body.replace(/\s+/g, " ").slice(0, 220), attachments: atts.map((a) => ({ name: a.name, type: a.type, size: Math.floor(a.b64.length * 3 / 4) })),
    venueId, venueManual: !!b.venueId, sentFromCrm: true, sentBy: user.email || "", draftId: b.draftId || "", syncedAt: now, read: true,
    ...(appended ? {} : { appendError }),
  } }]);
  return { ok: true, id, appended, appendError };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let b: any = {};
  try { b = await req.json(); } catch (_) { /* */ }
  try {
    if (b.action === "sync") return json(await sync());
    if (b.action === "send") {
      const user = await member(req);
      if (!user) return json({ error: "Нет доступа: войдите в CRM как владелец или редактор" }, 401);
      return json(await send(b, user));
    }
    return json({ error: "Неизвестное действие" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
