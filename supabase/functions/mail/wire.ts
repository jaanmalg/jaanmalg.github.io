// Минимальные клиенты IMAP и SMTP поверх TLS-сокета (без node-библиотек: в Edge Functions они зависают).
export interface Conn { read(p: Uint8Array): Promise<number | null>; write(p: Uint8Array): Promise<number>; close(): void }
const enc = new TextEncoder(), dec = new TextDecoder();
const cat = (a: Uint8Array, b: Uint8Array) => { const r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; };
async function writeAll(c: Conn, data: Uint8Array) { let o = 0; while (o < data.length) o += await c.write(data.subarray(o)); }
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: number | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(what + ": нет ответа от сервера")), ms) as unknown as number; })]).finally(() => clearTimeout(t));
}

class Reader {
  // кольцевой буфер без лишних копирований (иначе большие письма съедают лимит CPU)
  b = new Uint8Array(256 * 1024); st = 0; en = 0; scan = 0; c: Conn; timeout: number; name: string;
  constructor(c: Conn, timeout: number, name: string) { this.c = c; this.timeout = timeout; this.name = name; }
  async more() {
    if (this.en === this.b.length) {
      const live = this.en - this.st;
      const nb = live * 2 > this.b.length ? new Uint8Array(this.b.length * 2) : this.b;
      if (nb !== this.b) nb.set(this.b.subarray(this.st, this.en)); else this.b.copyWithin(0, this.st, this.en);
      this.scan -= this.st; this.b = nb; this.st = 0; this.en = live;
    }
    const n = await withTimeout(this.c.read(this.b.subarray(this.en)), this.timeout, this.name);
    if (n === null) throw new Error(this.name + ": соединение закрыто сервером");
    this.en += n;
  }
  async line(): Promise<string> {
    for (;;) {
      for (let i = Math.max(this.st, this.scan); i + 1 < this.en; i++) {
        if (this.b[i] === 13 && this.b[i + 1] === 10) {
          const s = dec.decode(this.b.subarray(this.st, i)); this.st = i + 2; this.scan = this.st; return s;
        }
      }
      this.scan = Math.max(this.st, this.en - 1);
      await this.more();
    }
  }
  async bytes(n: number) {
    while (this.en - this.st < n) await this.more();
    const out = this.b.slice(this.st, this.st + n); this.st += n; this.scan = this.st; return out;
  }
}

/* ---------------- IMAP ---------------- */
export type Resp = { line: string; lits: Uint8Array[] };
const q = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';

export class Imap {
  r: Reader; tag = 0; c: Conn;
  constructor(c: Conn, timeout = 30000) { this.c = c; this.r = new Reader(c, timeout, "IMAP"); }
  async resp(): Promise<Resp> {
    let line = ""; const lits: Uint8Array[] = [];
    for (;;) {
      const part = await this.r.line();
      const m = part.match(/\{(\d+)\+?\}$/);
      if (m) { lits.push(await this.r.bytes(+m[1])); line += part + "\u0000"; continue; }
      return { line: line + part, lits };
    }
  }
  async cmd(c: string, literal?: Uint8Array): Promise<Resp[]> {
    const t = "A" + (++this.tag), out: Resp[] = [];
    if (literal) {
      await writeAll(this.c, enc.encode(`${t} ${c} {${literal.length}}\r\n`));
      for (;;) { const r = await this.resp(); if (r.line.startsWith("+")) break; if (r.line.startsWith(t + " ")) throw new Error("IMAP: " + r.line.slice(0, 200)); out.push(r); }
      await writeAll(this.c, cat(literal, enc.encode("\r\n")));
    } else await writeAll(this.c, enc.encode(`${t} ${c}\r\n`));
    for (;;) {
      const r = await this.resp();
      if (r.line.startsWith(t + " ")) { if (!/^\S+ OK/i.test(r.line)) throw new Error("IMAP: " + r.line.slice(t.length + 1, 220)); return out; }
      if (!r.line.startsWith("+")) out.push(r);
    }
  }
  async greet() { const g = await this.resp(); if (!/^\* (OK|PREAUTH)/i.test(g.line)) throw new Error("IMAP: " + g.line.slice(0, 200)); }
  async login(u: string, p: string) {
    try { await this.cmd(`LOGIN ${q(u)} ${q(p)}`); }
    catch (e) { throw new Error("Почта не приняла логин/пароль: " + String((e as Error).message).replace(/^IMAP: /, "")); }
  }
  async list(): Promise<{ path: string; flags: string }[]> {
    const rs = await this.cmd('LIST "" "*"');
    return rs.filter((r) => /^\* LIST /i.test(r.line)).map((r) => {
      const m = r.line.match(/^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) (.*)$/i);
      if (!m) return { path: "", flags: "" };
      let p = m[2].trim();
      if (p.startsWith('"')) p = p.slice(1, -1).replace(/\\(.)/g, "$1");
      else if (p.includes("\u0000") && r.lits[0]) p = dec.decode(r.lits[0]);
      return { path: p, flags: m[1] };
    }).filter((x) => x.path);
  }
  async examine(path: string) {
    const rs = await this.cmd(`EXAMINE ${q(path)}`);
    let uidValidity = "", exists = 0;
    for (const r of rs) {
      const v = r.line.match(/\[UIDVALIDITY (\d+)\]/i); if (v) uidValidity = v[1];
      const e = r.line.match(/^\* (\d+) EXISTS/i); if (e) exists = +e[1];
    }
    return { uidValidity, exists };
  }
  async uidsFrom(from: number): Promise<number[]> {
    const rs = await this.cmd(`UID SEARCH UID ${from}:*`);
    const out: number[] = [];
    for (const r of rs) if (/^\* SEARCH/i.test(r.line)) r.line.replace(/^\* SEARCH/i, "").trim().split(/\s+/).filter(Boolean).forEach((x) => out.push(+x));
    return out.filter((u) => u >= from).sort((a, b) => a - b);
  }
  async fetchRaw(uids: number[], maxBytes = 200000): Promise<{ uid: number; raw: Uint8Array }[]> {
    if (!uids.length) return [];
    const rs = await this.cmd(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[]<0.${maxBytes}>)`);
    const out: { uid: number; raw: Uint8Array }[] = [];
    for (const r of rs) {
      if (!/^\* \d+ FETCH/i.test(r.line)) continue;
      const u = r.line.match(/UID (\d+)/i);
      if (u && r.lits[0]) out.push({ uid: +u[1], raw: r.lits[0] });
    }
    return out;
  }
  async append(path: string, raw: Uint8Array) { await this.cmd(`APPEND ${q(path)} (\\Seen)`, raw); }
  async logout() { try { await this.cmd("LOGOUT"); } catch (_) { /* */ } try { this.c.close(); } catch (_) { /* */ } }
}

/* ---------------- SMTP ---------------- */
export async function smtpSend(c: Conn, user: string, pass: string, from: string, rcpt: string[], raw: Uint8Array) {
  const r = new Reader(c, 30000, "SMTP");
  const reply = async () => { let l = await r.line(), all = l; while (/^\d{3}-/.test(l)) { l = await r.line(); all += "\n" + l; } return { code: +l.slice(0, 3), text: all }; };
  const expect = async (ok: number[], what: string) => { const x = await reply(); if (!ok.includes(x.code)) throw new Error(`SMTP ${what}: ${x.text.slice(0, 200)}`); return x; };
  const send = (s: string) => writeAll(c, enc.encode(s + "\r\n"));
  try {
    await expect([220], "приветствие");
    await send("EHLO icecraft.ee"); await expect([250], "EHLO");
    const b64 = btoa(String.fromCharCode(...enc.encode(`\u0000${user}\u0000${pass}`)));
    await send("AUTH PLAIN " + b64);
    const a = await reply(); if (a.code !== 235) throw new Error("Почта не приняла логин/пароль для отправки: " + a.text.slice(0, 160));
    await send(`MAIL FROM:<${from}>`); await expect([250], "MAIL FROM");
    for (const t of rcpt) { await send(`RCPT TO:<${t}>`); await expect([250, 251], "получатель " + t); }
    await send("DATA"); await expect([354], "DATA");
    // точка в начале строки удваивается (RFC 5321)
    const body = dec.decode(raw).replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    await writeAll(c, enc.encode(body + (body.endsWith("\r\n") ? "" : "\r\n") + ".\r\n"));
    await expect([250], "отправка");
    await send("QUIT");
  } finally { try { c.close(); } catch (_) { /* */ } }
}

/* ---------------- письмо (MIME) ---------------- */
const b64u = (s: string) => { const b = enc.encode(s); let bin = ""; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(bin); };
const wrap76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n").trimEnd();
const hdr = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64u(s)}?=`);
const addrH = (a: { name?: string; address: string }) => (a.name ? `${hdr(a.name).includes("=?") ? hdr(a.name) : q(a.name)} <${a.address}>` : a.address);
export type Att = { name: string; type: string; b64: string };
export function buildMime(o: { from: { name: string; address: string }; to: string[]; cc: string[]; subject: string; text: string; html: string; messageId: string; inReplyTo?: string; references?: string; date: Date; attachments?: Att[] }) {
  const bnd = "=_icecraft_" + crypto.randomUUID().replace(/-/g, "");
  const atts = o.attachments || [];
  const mix = "=_icecraft_mix_" + crypto.randomUUID().replace(/-/g, "");
  const h = [
    `From: ${addrH(o.from)}`, `To: ${o.to.join(", ")}`, ...(o.cc.length ? [`Cc: ${o.cc.join(", ")}`] : []),
    `Subject: ${hdr(o.subject)}`, `Date: ${o.date.toUTCString().replace("GMT", "+0000")}`, `Message-ID: ${o.messageId}`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.references || o.inReplyTo}`] : []),
    "MIME-Version: 1.0", atts.length ? `Content-Type: multipart/mixed; boundary="${mix}"` : `Content-Type: multipart/alternative; boundary="${bnd}"`,
  ];
  const part = (type: string, body: string) => [`--${bnd}`, `Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", wrap76(b64u(body))].join("\r\n");
  const alt = part("text/plain", o.text) + "\r\n" + part("text/html", o.html) + `\r\n--${bnd}--\r\n`;
  if (!atts.length) return enc.encode(h.join("\r\n") + "\r\n\r\n" + alt);
  const fn = (n: string) => q(hdr(n));
  const files = atts.map((a) => [`--${mix}`, `Content-Type: ${a.type}; name=${fn(a.name)}`, `Content-Disposition: attachment; filename=${fn(a.name)}`, "Content-Transfer-Encoding: base64", "", wrap76(a.b64)].join("\r\n")).join("\r\n");
  return enc.encode(h.join("\r\n") + "\r\n\r\n" + `--${mix}\r\nContent-Type: multipart/alternative; boundary="${bnd}"\r\n\r\n` + alt + files + `\r\n--${mix}--\r\n`);
}
