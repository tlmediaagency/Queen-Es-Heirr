// Wholesale refill portal. Approved vendors sign in with an emailed code, send a refill request and get an instant
// quote. LyKinda is notified, adjusts the order and sets a drop-off date, the vendor approves (and pays by card, or
// pays at drop-off), and she marks it delivered and paid.
// KV: "wsvendors" (approved vendors), "wsorders" (all refill orders).

import { buildOneToOne } from "./marketing.js";
const FOREST = "#1b3b22", GOLD = "#d4af37", CREAM = "#fcfaf7", INK = "#0e2012", LINEN = "#e5dbd1";
const SERIF = "Georgia,'Times New Roman',serif", SANS = "Helvetica,Arial,sans-serif";
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ID_RE = /^[a-f0-9]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OFF_CENTS = 200;               // wholesale = retail less $2.00 per jar (same rule as the wholesale quote form)
const MAX_LINES = 40, MAX_QTY = 500, MAX_ORDERS = 400, SESSION_MS = 12 * 3600 * 1000;
const STATUS_TEXT = { requested: "Request received", confirmed: "Quote ready to approve", approved: "Approved", delivered: "Delivered", cancelled: "Cancelled" };

const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const one = (v, n) => String(v == null ? "" : v).replace(/[\r\n]+/g, " ").trim().slice(0, n);
const money = (c) => "$" + (c / 100).toFixed(2);
const todayCentral = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const dayFmt = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
const adminEmails = (env) => String(env.ADMIN_EMAILS || "").split(",").map((s) => s.trim()).filter((e) => EMAIL_RE.test(e)).slice(0, 5);
const wholesaleCents = (retail) => Math.max(100, retail - OFF_CENTS);
const MAX_INVOICE_CENTS = 5000000, MIN_INVOICE_CENTS = 50, MAX_AFFILS = 40;
const AFFIL_RE = /^[a-f0-9]{12}$/;
const total = (lines) => lines.reduce((t, l) => t + l.qty * l.unitCents, 0);

async function hmac(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg))))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const b64u = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));

async function readList(env, key) { try { const a = JSON.parse((await env.ADMIN_KV.get(key)) || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } }
const writeList = (env, key, list) => env.ADMIN_KV.put(key, JSON.stringify(list));
const newId = () => { const b = new Uint8Array(6); crypto.getRandomValues(b); return Array.from(b).map((x) => x.toString(16).padStart(2, "0")).join(""); };

// ---- email -----------------------------------------------------------------------------------------
function frame(title, inner, site) {
  return `<!doctype html><html><body style="margin:0;background:${CREAM}"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${CREAM}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid ${LINEN};border-radius:18px;overflow:hidden">` +
    `<tr><td align="center" style="background:${FOREST};padding:24px"><a href="${site}" style="font:700 26px ${SERIF};color:#fff;text-decoration:none">Queen E's Heirr</a></td></tr><tr><td style="height:5px;background:${GOLD};line-height:5px;font-size:0">&nbsp;</td></tr>` +
    `<tr><td style="padding:30px 28px 18px"><h1 style="font:700 26px/1.2 ${SERIF};color:${FOREST};margin:0 0 18px">${esc(title)}</h1>${inner}</td></tr>` +
    `<tr><td align="center" style="background:${FOREST};padding:16px 24px;font:12px/1.7 ${SANS};color:#cfd8cd">Queen E's Heirr Wholesale &middot; <a href="${site}" style="color:${GOLD}">queenesheirr.com</a></td></tr></table></td></tr></table></body></html>`;
}
const P = (t) => `<p style="font:16px/1.65 ${SANS};color:${INK};margin:0 0 14px">${t}</p>`;
const btn = (href, label) => `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:6px 0 18px"><tr><td style="background:${FOREST};border:2px solid ${GOLD};border-radius:999px"><a href="${esc(href)}" style="display:inline-block;padding:13px 30px;font:700 14px ${SANS};letter-spacing:.06em;text-transform:uppercase;color:#fff;text-decoration:none">${esc(label)}</a></td></tr></table>`;
function table(lines) {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 14px;font:15px/1.5 ${SANS};color:${INK}">` +
    lines.map((l) => `<tr><td style="padding:7px 0;border-bottom:1px solid ${LINEN}">${l.qty} x ${esc(l.name)}</td><td align="right" style="padding:7px 0;border-bottom:1px solid ${LINEN}">${money(l.qty * l.unitCents)}</td></tr>`).join("") +
    `<tr><td style="padding:9px 0;font-weight:700">Total</td><td align="right" style="padding:9px 0;font-weight:700">${money(total(lines))}</td></tr></table>`;
}
const textLines = (lines) => lines.map((l) => `${l.qty} x ${l.name} - ${money(l.qty * l.unitCents)}`).join("\n") + `\nTotal: ${money(total(lines))}`;

export function buildWsEmail(kind, o, ctx) {
  const site = ctx.site, link = `${site}/wholesale/portal/?order=${o.id}`, first = String(o.contact || o.business || "").split(/\s+/)[0] || "there";
  const when = o.dropoff ? dayFmt(o.dropoff) : "";
  let title, subject, body, text;
  if (kind === "received") {
    title = "We got your refill request";
    subject = "Your wholesale refill request - Queen E's Heirr";
    body = P(`Hi ${esc(first)},`) + P("Thank you! Here is your request with an instant quote. LyKinda will review it, confirm availability, and send you a final quote with a drop-off date to approve.") + table(o.lines) +
      P("Prices shown are your wholesale prices, before any adjustments.") + btn(link, "View my request");
    text = `Hi ${first},\n\nThank you! Your refill request:\n${textLines(o.lines)}\n\nLyKinda will review it and send a final quote with a drop-off date to approve.\n${link}`;
  } else if (kind === "confirmed") {
    title = "Your quote is ready to approve";
    subject = "Your wholesale quote and drop-off date - Queen E's Heirr";
    body = P(`Hi ${esc(first)},`) + P(`Your order is confirmed for drop-off on <strong>${esc(when)}</strong>. Please review it and approve it below. You can pay by card online before the drop-off, or pay by check at drop-off.`) + table(o.lines) +
      (o.ownerNote ? P(`<em>Note from LyKinda:</em> ${esc(o.ownerNote)}`) : "") + btn(link, "Review and approve");
    text = `Hi ${first},\n\nYour order is confirmed for drop-off on ${when}.\n\n${textLines(o.lines)}\n${o.ownerNote ? "\nNote from LyKinda: " + o.ownerNote + "\n" : ""}\nReview and approve (pay by card online, or by check at drop-off):\n${link}`;
  } else if (kind === "delivered") {
    title = "Delivered, thank you!";
    subject = "Your wholesale order was delivered - Queen E's Heirr";
    body = P(`Hi ${esc(first)},`) + P("Your order has been delivered. Thank you for stocking Queen E's Heirr!") + table(o.lines) +
      (o.paid ? P(`Payment received (${esc(o.paid.method)}). Thank you!`) : P("Payment is due. Please pay by check, or approve a card payment in your portal.") + btn(link, "Open my portal"));
    text = `Hi ${first},\n\nYour order was delivered. Thank you!\n\n${textLines(o.lines)}\n${o.paid ? "Payment received." : "Payment is due. " + link}`;
  } else if (kind === "cancelled") {
    title = "Your request was cancelled";
    subject = "Your wholesale request - Queen E's Heirr";
    body = P(`Hi ${esc(first)},`) + P("Your wholesale request was cancelled. If this is a surprise, just reply to this email and we'll sort it out.") + (o.ownerNote ? P(`<em>Note:</em> ${esc(o.ownerNote)}`) : "");
    text = `Hi ${first},\n\nYour wholesale request was cancelled. Reply to this email if that's a surprise.${o.ownerNote ? "\nNote: " + o.ownerNote : ""}`;
  } else if (kind === "invoice") {
    const inv = o.invoice || {};
    title = `Invoice ${inv.number || ""}`.trim();
    subject = `Invoice ${inv.number || ""} from Queen E's Heirr: ${money(total(o.lines))}`.replace("  ", " ");
    body = P(`Hi ${esc(first)},`) + P(`Here is your invoice from Queen E's Heirr${o.dropoff ? ` for delivery on <strong>${esc(dayFmt(o.dropoff))}</strong>` : ""}${inv.due ? `, due <strong>${esc(dayFmt(inv.due))}</strong>` : ""}.`) + table(o.lines) +
      (o.ownerNote ? P(`<em>Note from LyKinda:</em> ${esc(o.ownerNote)}`) : "") + btn(ctx.payLink || link, "Pay by card") +
      P(`Prefer to pay another way, like a check? Just reply to this email and we'll sort it out. You can also see all of your orders and invoices in your <a href="${esc(link)}" style="color:${FOREST}">wholesale portal</a>.`);
    text = `Hi ${first},\n\nHere is your invoice ${inv.number || ""} from Queen E's Heirr${inv.due ? ", due " + dayFmt(inv.due) : ""}.\n\n${textLines(o.lines)}\n${o.ownerNote ? "\nNote from LyKinda: " + o.ownerNote + "\n" : ""}\nPay by card: ${ctx.payLink || link}\n\nPrefer to pay another way? Reply to this email.\nPortal: ${link}`;
  } else if (kind === "invoice_void") {
    const inv = o.invoice || {};
    title = `Invoice ${inv.number || ""} was cancelled`.replace("  ", " ");
    subject = `Invoice ${inv.number || ""} cancelled - Queen E's Heirr`.replace("  ", " ");
    body = P(`Hi ${esc(first)},`) + P(`Invoice ${esc(inv.number || "")} was cancelled, so there is nothing to pay on it. If this is a surprise, just reply to this email and we'll sort it out.`) + (o.ownerNote ? P(`<em>Note:</em> ${esc(o.ownerNote)}`) : "");
    text = `Hi ${first},\n\nInvoice ${inv.number || ""} was cancelled, so there is nothing to pay on it. Reply to this email if that's a surprise.`;
  } else if (kind === "receipt") {
    const inv = o.invoice || {};
    title = "Payment received, thank you!";
    subject = `Payment received${inv.number ? " for invoice " + inv.number : ""} - Queen E's Heirr`;
    body = P(`Hi ${esc(first)},`) + P(`We received your payment of <strong>${money(o.paid ? o.paid.amount : total(o.lines))}</strong>${inv.number ? ` for invoice ${esc(inv.number)}` : ""}. Thank you for stocking Queen E's Heirr!`) + table(o.lines);
    text = `Hi ${first},\n\nWe received your payment of ${money(o.paid ? o.paid.amount : total(o.lines))}${inv.number ? " for invoice " + inv.number : ""}. Thank you!\n\n${textLines(o.lines)}`;
  } else { // owner-facing
    const adminLink = `${site}`;
    const heads = { owner_new: "New wholesale refill request", owner_paid_invoice: "Invoice paid", owner_approved: "Wholesale order approved", owner_paid: "Wholesale order paid", owner_cancelled: "Wholesale request cancelled by vendor" };
    title = heads[kind] || "Wholesale update";
    subject = `${title}: ${o.business}`;
    if (kind === "owner_paid_invoice") { title = `Invoice ${(o.invoice || {}).number || ""} paid`; subject = `${title}: ${o.business}`; }
    const extra = kind === "owner_approved" ? P(`They chose to <strong>${o.pay === "card" ? "pay by card online" : "pay at drop-off"}</strong>. Drop-off: ${esc(when || "not set")}.`) : (kind === "owner_paid" || kind === "owner_paid_invoice") ? P(`Paid ${money(o.paid ? o.paid.amount : total(o.lines))} by card.`) : "";
    body = P(`<strong>${esc(o.business)}</strong> (${esc(o.contact || "")}, ${esc(o.vendor)}${o.phone ? ", " + esc(o.phone) : ""})`) + table(o.lines) + (o.note ? P(`<em>Their note:</em> ${esc(o.note)}`) : "") + (o.affilNames && o.affilNames.length ? P(`<strong>Affiliated with:</strong> ${esc(o.affilNames.join(", "))}`) : "") + extra +
      P(kind === "owner_new" ? "Open the admin app, go to Wholesale > Refill Orders, adjust anything that needs changing, set the drop-off date and send the quote." : "Open Wholesale > Refill Orders in the admin app.");
    text = `${title}: ${o.business}\n${o.contact || ""} ${o.vendor} ${o.phone || ""}\n\n${textLines(o.lines)}\n${o.note ? "\nTheir note: " + o.note : ""}\n${kind === "owner_approved" ? "\nPayment: " + (o.pay === "card" ? "card online" : "at drop-off") + (when ? "\nDrop-off: " + when : "") : ""}\n\nOpen Wholesale > Refill Orders in the admin app.`;
    void adminLink;
  }
  return { subject, html: frame(title, body, site), text };
}

async function sendMail(env, to, mail) {
  if (!env.MAIL_URL || !env.MAIL_SECRET) throw new Error("Email is not set up");
  if (!EMAIL_RE.test(to || "")) throw new Error("No email address");
  const res = await fetch(env.MAIL_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ action: "send_html", secret: env.MAIL_SECRET, to, subject: mail.subject, html: mail.html, text: mail.text }) });
  const out = await res.json().catch(() => null);
  if (!res.ok || !out || out.ok !== true) throw new Error("The email did not send. Make sure the newest Google Apps Script version is deployed.");
}
async function affilNames(env, email) {
  try {
    const v = (await readList(env, "wsvendors")).find((x) => x.email === email);
    if (!v || !Array.isArray(v.affils) || !v.affils.length) return [];
    const all = await readList(env, "wsaffils");
    return v.affils.map((id) => (all.find((a) => a.id === id) || {}).name).filter(Boolean);
  } catch { return []; }
}
async function notifyOwners(env, kind, o) {
  o = { ...o, affilNames: await affilNames(env, o.vendor) };
  const m = buildWsEmail(kind, o, { site: env.SITE_URL || "https://queenesheirr.com" });
  for (const to of adminEmails(env)) { try { await sendMail(env, to, m); } catch (e) { console.log("wholesale owner email failed", String(e)); } }
}

// ---- pricing / catalog ----------------------------------------------------------------------------
function portalCatalog(catalog) {
  return catalog.filter((p) => !p.digital && !p.buyUrl).map((p) => ({ id: p.id, name: p.name, category: p.category, image: p.image,
    sizes: p.sizes.map((s) => ({ label: s.label, cents: wholesaleCents(s.cents), retail: s.cents, soldOut: !!s.soldOut })) }));
}
function priceLines(catalog, items, stdSize, existing) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_LINES) throw new Error("Add at least one item.");
  const out = [], seen = new Set();
  for (const it of items) {
    const qty = parseInt(it && it.qty, 10);
    const p = catalog.find((x) => x.id === (it && it.id) && !x.digital && !x.buyUrl);
    const s = p && p.sizes.find((z) => z.label === stdSize(p.category, it.size));
    if (!p || !s || !(qty >= 1 && qty <= MAX_QTY)) throw new Error("One of the items is no longer available.");
    const key = p.id + "|" + s.label;
    if (seen.has(key)) throw new Error("An item appears twice. Combine the quantities.");
    seen.add(key);
    const prev = existing && existing.find((l) => l.id === p.id && l.size === s.label);
    if (!prev && s.soldOut) throw new Error(`${p.name} (${s.label}) is sold out right now.`);
    let unit = prev ? prev.unitCents : wholesaleCents(s.cents);
    if (existing && it.unitCents != null && Number.isInteger(Number(it.unitCents)) && Number(it.unitCents) >= 0 && Number(it.unitCents) <= 100000) unit = Number(it.unitCents);
    out.push({ id: p.id, size: s.label, name: `${p.name} (${s.label})`, qty, unitCents: unit });
  }
  return out;
}

const payToken = async (env, id) => hmac(env.SESSION_SECRET + ":invpay", id);
const payUrl = async (env, origin, id) => `${origin}/ws/invoice-pay?id=${id}&t=${await payToken(env, id)}`;
// Stripe Checkout for exactly the lines on an order (no tax, no shipping: wholesale)
async function cardSession(env, stripePost, o, site) {
  const q = new URLSearchParams({ mode: "payment", customer_email: o.vendor, success_url: `${site}/wholesale/portal/?paid=${o.id}`, cancel_url: `${site}/wholesale/portal/?order=${o.id}`,
    "metadata[kind]": "ws_order", "metadata[ws_order]": o.id, "payment_intent_data[description]": `${o.invoice ? "Invoice " + o.invoice.number : "Wholesale order"} - ${o.business}`.slice(0, 200) });
  o.lines.forEach((l, i) => {
    q.set(`line_items[${i}][price_data][currency]`, "usd"); q.set(`line_items[${i}][price_data][unit_amount]`, String(l.unitCents));
    q.set(`line_items[${i}][price_data][product_data][name]`, l.name.slice(0, 120)); q.set(`line_items[${i}][quantity]`, String(l.qty));
  });
  const s = await stripePost(env, "/checkout/sessions", q);
  if (!s.url) throw new Error("Could not start the card payment.");
  return s.url;
}

// ---- vendor session ---------------------------------------------------------------------------------
async function vendorSession(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Bearer ") || !env.SESSION_SECRET) return null;
  const [p, sig] = h.slice(7).split(".");
  if (!p || !sig || !same(sig, await hmac(env.SESSION_SECRET + ":ws", p))) return null;
  try {
    const o = JSON.parse(unb64u(p));
    if (!o.v || o.exp < Date.now()) return null;
    const vendor = (await readList(env, "wsvendors")).find((v) => v.email === o.v && v.active !== false);
    return vendor || null;
  } catch { return null; }
}

// ---- public routes (/ws/...) ------------------------------------------------------------------------
export async function wholesalePublic(request, env, url, c, deps) {
  const { json, loadCatalog, stdSize, stripePost } = deps;
  const path = url.pathname;
  if (!/^\/ws\//.test(path)) return null;
  if (path === "/ws/invoice-pay" && request.method === "GET") {
    const site0 = env.SITE_URL || "https://queenesheirr.com";
    const page = (msg, code) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice</title><body style="font:17px/1.6 Helvetica,Arial,sans-serif;max-width:30rem;margin:12vh auto;padding:0 20px;color:#0e2012"><h1 style="font-family:Georgia,serif;color:#1b3b22">Queen E's Heirr</h1><p>${esc(msg)}</p><p><a href="${site0}/wholesale/portal/" style="color:#1b3b22">Open the wholesale portal</a></p>`, { status: code, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    if (!env.ADMIN_KV || !env.SESSION_SECRET) return page("This link isn't available right now.", 503);
    const id = url.searchParams.get("id") || "", t = url.searchParams.get("t") || "";
    if (!ID_RE.test(id) || !same(t, await payToken(env, id))) return page("This payment link isn't valid. Please use the newest invoice email or sign in to your portal.", 400);
    const o = (await readList(env, "wsorders")).find((x) => x.id === id && x.invoice);
    if (!o) return page("We couldn't find that invoice.", 404);
    if (o.paid) return page("This invoice is already paid. Thank you!", 200);
    if (o.status === "cancelled") return page("This invoice was cancelled, so there is nothing to pay.", 410);
    try { return Response.redirect(await cardSession(env, deps.stripePost, o, site0), 302); } catch { return page("We couldn't start the card payment. Please try again in a moment, or reply to your invoice email.", 502); }
  }
  if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
  if (!env.ADMIN_KV || !env.SESSION_SECRET) return json({ error: "Not set up" }, 503, c.headers);
  const site = env.SITE_URL || "https://queenesheirr.com";
  let body = {};
  if (request.method === "POST") body = await request.json().catch(() => ({}));
  try {
    if (path === "/ws/login" && request.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
      const ip = request.headers.get("CF-Connecting-IP") || "x";
      const hr = Math.floor(Date.now() / 3600000);
      const ipk = `rl:wsip:${ip}:${hr}`, ipn = parseInt((await env.ADMIN_KV.get(ipk)) || "0", 10);
      if (ipn >= 20) return json({ error: "Too many tries. Please wait a while." }, 429, c.headers);
      await env.ADMIN_KV.put(ipk, String(ipn + 1), { expirationTtl: 3700 });
      const vendor = EMAIL_RE.test(email) && (await readList(env, "wsvendors")).find((v) => v.email === email && v.active !== false);
      if (vendor) {
        const rl = parseInt((await env.ADMIN_KV.get("rl:ws:" + email)) || "0", 10);
        if (rl < 5) {
          await env.ADMIN_KV.put("rl:ws:" + email, String(rl + 1), { expirationTtl: 3600 });
          const n = new Uint32Array(1); crypto.getRandomValues(n);
          const code = String(n[0] % 1000000).padStart(6, "0");
          await env.ADMIN_KV.put("wsotp:" + email, JSON.stringify({ h: await hmac(env.SESSION_SECRET + ":wsotp", code + email), tries: 0 }), { expirationTtl: 600 });
          const inner = P("Your sign-in code for the wholesale portal is:") + `<p style="font:700 34px ${SERIF};letter-spacing:.2em;color:${FOREST};margin:6px 0 18px">${code}</p>` + P("It works for 10 minutes. If you didn't ask for it, you can ignore this email.");
          try { await sendMail(env, email, { subject: `Your wholesale portal code: ${code}`, html: frame("Your sign-in code", inner, site), text: `Your Queen E's Heirr wholesale portal code is ${code}. It works for 10 minutes. If you didn't ask for it, ignore this email.` }); } catch (e) { console.log("ws code email failed", String(e)); }
        }
      }
      if (!vendor && EMAIL_RE.test(email)) {
        // Not an approved vendor: tell the team about a possible new vendor (once a day per address, capped per day).
        const day = new Date().toISOString().slice(0, 10);
        const seen = await env.ADMIN_KV.get("wslead:" + email), cap = parseInt((await env.ADMIN_KV.get("rl:wslead:" + day)) || "0", 10);
        if (!seen && cap < 25) {
          await env.ADMIN_KV.put("wslead:" + email, "1", { expirationTtl: 86400 });
          await env.ADMIN_KV.put("rl:wslead:" + day, String(cap + 1), { expirationTtl: 90000 });
          const inner = P(`Someone tried to sign in to the Wholesale Portal but is not an approved vendor:`) + P(`<strong>${esc(email)}</strong>`) +
            P("They were told to request wholesale access on the Wholesale page. If they are a real prospect, reach out to them. To let them in, add them under Wholesale > Vendors in the admin app.");
          try { await sendMail(env, env.WS_LEADS_EMAIL || "info@queenesheirr.com", { subject: `Possible wholesale vendor: ${email}`, html: frame("Possible new wholesale vendor", inner, site), text: `Someone tried to sign in to the Wholesale Portal but is not an approved vendor: ${email}\nReach out if they look like a real prospect. To let them in, add them under Wholesale > Vendors in the admin app.` }); } catch (e) { console.log("ws lead email failed", String(e)); }
        }
      }
      return json({ ok: true, vendor: !!vendor }, 200, c.headers);
    }
    if (path === "/ws/verify" && request.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase(), code = String(body.code || "").replace(/\D/g, "").slice(0, 6);
      const bad = () => json({ error: "That code did not work. Request a new one." }, 401, c.headers);
      const raw = await env.ADMIN_KV.get("wsotp:" + email);
      const vendor = (await readList(env, "wsvendors")).find((v) => v.email === email && v.active !== false);
      if (!raw || !vendor || code.length !== 6) return bad();
      const o = JSON.parse(raw);
      if (o.tries >= 5) { await env.ADMIN_KV.delete("wsotp:" + email); return bad(); }
      if (!same(o.h, await hmac(env.SESSION_SECRET + ":wsotp", code + email))) { o.tries++; await env.ADMIN_KV.put("wsotp:" + email, JSON.stringify(o), { expirationTtl: 600 }); return bad(); }
      await env.ADMIN_KV.delete("wsotp:" + email);
      const p = b64u(JSON.stringify({ v: email, exp: Date.now() + SESSION_MS }));
      return json({ token: `${p}.${await hmac(env.SESSION_SECRET + ":ws", p)}`, business: vendor.business }, 200, c.headers);
    }
    const vendor = await vendorSession(request, env);
    if (!vendor) return json({ error: "Please sign in again." }, 401, c.headers);
    const orders = await readList(env, "wsorders");
    const mine = (id) => orders.find((o) => o.id === id && o.vendor === vendor.email);
    const view = (o) => ({ id: o.id, status: o.status, statusText: o.invoice ? (o.status === "cancelled" ? "Cancelled" : o.status === "delivered" ? "Delivered" : "Invoice sent") + (o.paid ? " · Paid" : "") : STATUS_TEXT[o.status], invoice: o.invoice ? { number: o.invoice.number, due: o.invoice.due || "" } : null, lines: o.lines, total: total(o.lines), note: o.note, ownerNote: o.status === "requested" ? "" : o.ownerNote, dropoff: o.status === "requested" ? "" : o.dropoff, pay: o.pay, paid: !!o.paid, created: o.created });
    if (path === "/ws/me" && request.method === "GET") {
      const catalog = portalCatalog(await loadCatalog(env));
      return json({ vendor: { business: vendor.business, contact: vendor.contact, email: vendor.email }, catalog, orders: orders.filter((o) => o.vendor === vendor.email).sort((a, b) => b.created - a.created).slice(0, 30).map(view) }, 200, { ...c.headers, "Cache-Control": "no-store" });
    }
    if (path === "/ws/order" && request.method === "POST") {
      if (orders.filter((o) => o.vendor === vendor.email && o.status === "requested").length >= 5) return json({ error: "You already have several open requests. We'll be in touch on those first." }, 400, c.headers);
      const catalog = await loadCatalog(env);
      const lines = priceLines(catalog, body.items, stdSize, null);
      const o = { id: newId(), vendor: vendor.email, business: vendor.business, contact: vendor.contact, phone: vendor.phone || "", lines, note: one(body.note, 500), ownerNote: "", dropoff: "", status: "requested", pay: "", paid: null, created: Date.now(), updated: Date.now() };
      orders.push(o);
      await writeList(env, "wsorders", orders.slice(-MAX_ORDERS));
      try { await sendMail(env, vendor.email, buildWsEmail("received", o, { site })); } catch (e) { console.log("ws received email failed", String(e)); }
      await notifyOwners(env, "owner_new", o);
      return json({ ok: true, order: view(o) }, 200, c.headers);
    }
    if ((path === "/ws/approve" || path === "/ws/pay") && request.method === "POST") {
      const o = mine(body.id);
      if (!o) return json({ error: "Order not found." }, 404, c.headers);
      if (path === "/ws/approve") {
        if (o.status !== "confirmed") return json({ error: "This quote isn't ready to approve (or was already approved)." }, 400, c.headers);
        o.pay = body.pay === "card" ? "card" : "dropoff"; o.status = "approved"; o.approvedAt = Date.now(); o.updated = Date.now();
        await writeList(env, "wsorders", orders);
        await notifyOwners(env, "owner_approved", o);
      } else if (!(o.status === "approved" || o.status === "delivered" ) || o.paid) return json({ error: "Nothing to pay on this order." }, 400, c.headers);
      if (o.pay !== "card" && path === "/ws/approve") return json({ ok: true, order: view(o) }, 200, c.headers);
      const sUrl = await cardSession(env, stripePost, o, site);
      return json({ ok: true, url: sUrl, order: view(o) }, 200, c.headers);
    }
    if (path === "/ws/cancel" && request.method === "POST") {
      const o = mine(body.id);
      if (!o || !(o.status === "requested" || o.status === "confirmed")) return json({ error: "That order can't be cancelled here. Please contact us." }, 400, c.headers);
      o.status = "cancelled"; o.updated = Date.now();
      await writeList(env, "wsorders", orders);
      await notifyOwners(env, "owner_cancelled", o);
      return json({ ok: true, order: view(o) }, 200, c.headers);
    }
    return json({ error: "Not found" }, 404, c.headers);
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, 400, c.headers);
  }
}

// Stripe webhook: a vendor paid by card.
export async function wsPaid(env, session) {
  const id = session.metadata && session.metadata.ws_order;
  if (!ID_RE.test(id || "")) return;
  const orders = await readList(env, "wsorders");
  const o = orders.find((x) => x.id === id);
  if (!o || o.paid) return;
  o.paid = { method: "card", at: Date.now(), amount: session.amount_total || total(o.lines) }; o.updated = Date.now();
  await writeList(env, "wsorders", orders);
  await notifyOwners(env, o.invoice ? "owner_paid_invoice" : "owner_paid", o);
  if (o.invoice) { try { await sendMail(env, o.vendor, buildWsEmail("receipt", o, { site: env.SITE_URL || "https://queenesheirr.com" })); } catch (e) { console.log("ws receipt email failed", String(e)); } }
}

// ---- admin routes ------------------------------------------------------------------------------------
export async function wholesaleAdminRoute(route, method, body, env, me, deps, j) {
  if (!/^ws-[a-z-]+$/.test(route)) return null;
  const { loadCatalog, stdSize, origin } = deps;
  const site = env.SITE_URL || "https://queenesheirr.com";
  try {
    if (route === "ws-vendors" && method === "GET") return j({ vendors: await readList(env, "wsvendors"), affils: await readList(env, "wsaffils") });
    if (route === "ws-affils" && method === "GET") return j({ affils: await readList(env, "wsaffils") });
    if (route === "ws-affil" && method === "POST") {
      let affils = await readList(env, "wsaffils"), vendors = await readList(env, "wsvendors");
      if (body.op === "delete") {
        if (!AFFIL_RE.test(body.id || "")) return j({ error: "Pick a tag to delete." }, 400);
        affils = affils.filter((a) => a.id !== body.id);
        vendors.forEach((v) => { if (Array.isArray(v.affils)) v.affils = v.affils.filter((x) => x !== body.id); });
        await writeList(env, "wsaffils", affils); await writeList(env, "wsvendors", vendors);
        return j({ ok: true, affils, vendors });
      }
      const name = one(body.name, 40);
      if (!name) return j({ error: "Give the tag a name, like PWST." }, 400);
      const clash = affils.find((a) => a.name.toLowerCase() === name.toLowerCase() && a.id !== body.id);
      if (clash) return j({ error: "You already have a tag called " + clash.name + "." }, 400);
      if (body.id) {
        const a = affils.find((x) => x.id === body.id);
        if (!a) return j({ error: "That tag no longer exists." }, 404);
        a.name = name; a.note = one(body.note, 200);
      } else {
        if (affils.length >= MAX_AFFILS) return j({ error: "That is the maximum number of tags." }, 400);
        affils.push({ id: newId(), name, note: one(body.note, 200), created: Date.now() });
      }
      affils.sort((a, b) => a.name.localeCompare(b.name));
      await writeList(env, "wsaffils", affils);
      return j({ ok: true, affils });
    }
    if (route === "ws-invoice" && method === "POST") {
      const vendors = await readList(env, "wsvendors");
      const email = String(body.email || "").trim().toLowerCase();
      const v = vendors.find((x) => x.email === email);
      if (!v) return j({ error: "Pick a vendor from your list first." }, 400);
      if (!Array.isArray(body.lines) || !body.lines.length) return j({ error: "Add at least one line to the invoice." }, 400);
      if (body.lines.length > MAX_LINES) return j({ error: "That is too many lines for one invoice." }, 400);
      const lines = body.lines.map((l) => {
        const name = one(l && l.name, 120), qty = Math.round(Number(l && l.qty)), unitCents = Math.round(Number(l && l.unitCents));
        if (!name) throw new Error("Every line needs a description.");
        if (!(qty >= 1 && qty <= MAX_QTY)) throw new Error("Quantity must be between 1 and " + MAX_QTY + ".");
        if (!(unitCents >= 1 && unitCents <= 1000000)) throw new Error("Each price must be more than $0 and no more than $10,000.");
        const rec = { name, qty, unitCents }; if (l.id && /^[\w-]{1,80}$/.test(String(l.id))) { rec.id = String(l.id); rec.size = one(l.size, 40); } return rec;
      });
      const sum = total(lines);
      if (sum < MIN_INVOICE_CENTS) throw new Error("Card payments need a total of at least $0.50.");
      if (sum > MAX_INVOICE_CENTS) throw new Error("That total is over the $50,000 limit.");
      let due = ""; if (body.due) { if (!DATE_RE.test(body.due)) throw new Error("Pick a valid due date."); due = body.due; }
      let dropoff = ""; if (body.dropoff) { if (!DATE_RE.test(body.dropoff)) throw new Error("Pick a valid delivery date."); dropoff = body.dropoff; }
      const orders = await readList(env, "wsorders");
      if (orders.length >= MAX_ORDERS * 2) throw new Error("Too many saved orders. Archive some first.");
      const seq = (parseInt((await env.ADMIN_KV.get("wsinvseq")) || "0", 10) || 0) + 1;
      await env.ADMIN_KV.put("wsinvseq", String(seq));
      const o = { id: newId(), vendor: v.email, business: v.business, contact: v.contact || "", phone: v.phone || "", lines, note: "", ownerNote: one(body.ownerNote, 500), dropoff: dropoff, status: "approved", approvedAt: Date.now(), pay: "card", paid: null,
        invoice: { number: "QE-" + String(seq).padStart(4, "0"), due, createdBy: me && me.email ? String(me.email).slice(0, 100) : "" }, created: Date.now(), updated: Date.now() };
      let emailed = false, emailError = "";
      if (body.send !== false) {
        try { await sendMail(env, o.vendor, buildWsEmail("invoice", o, { site, payLink: await payUrl(env, origin, o.id) })); emailed = true; o.invoice.sentAt = Date.now(); } catch (e) { emailError = e.message; }
      }
      orders.push(o);
      await writeList(env, "wsorders", orders);
      return j({ ok: true, order: { ...o, total: sum }, emailed, emailError });
    }
    if (route === "ws-vendor" && method === "POST") {
      let vendors = await readList(env, "wsvendors");
      const email = String(body.email || "").trim().toLowerCase().slice(0, 200);
      if (!EMAIL_RE.test(email)) return j({ error: "That email address does not look right." }, 400);
      if (body.op === "delete") { vendors = vendors.filter((v) => v.email !== email); await writeList(env, "wsvendors", vendors); return j({ ok: true, vendors }); }
      const business = one(body.business, 100);
      if (!business) return j({ error: "Add the business name." }, 400);
      const rec = { email, business, contact: one(body.contact, 100), phone: one(body.phone, 40), active: body.active !== false, kind: body.kind === "use" ? "use" : "resale", cert: body.cert === true, added: Date.now() };
      if (Array.isArray(body.affils)) { const known = (await readList(env, "wsaffils")).map((a) => a.id); rec.affils = [...new Set(body.affils.filter((x) => known.includes(x)))].slice(0, 20); }
      const i = vendors.findIndex((v) => v.email === email);
      if (i >= 0) vendors[i] = { ...vendors[i], ...rec, added: vendors[i].added }; else { if (vendors.length >= 200) return j({ error: "That is the maximum number of vendors." }, 400); vendors.push(rec); }
      await writeList(env, "wsvendors", vendors);
      return j({ ok: true, vendors });
    }
    if (route === "ws-vendor-email" && method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      const vendors = await readList(env, "wsvendors");
      const v = vendors.find((x) => x.email === email);
      if (!v) return j({ error: "Save the vendor first, then send the email." }, 400);
      const mail = await buildOneToOne(env, body.fields, v.contact || v.business);
      await sendMail(env, email, mail);
      v.introSent = Date.now(); v.introSubject = String(mail.subject).slice(0, 150);
      await writeList(env, "wsvendors", vendors);
      return j({ ok: true, vendors });
    }
    if (route === "ws-orders" && method === "GET") {
      const vs = await readList(env, "wsvendors");
      const orders = (await readList(env, "wsorders")).sort((a, b) => b.created - a.created).map((o) => { const v = vs.find((x) => x.email === o.vendor) || {}; return { ...o, total: total(o.lines), kind: v.kind === "use" ? "use" : "resale", cert: v.cert === true, affils: Array.isArray(v.affils) ? v.affils : [] }; });
      const catalog = (await loadCatalog(env)).filter((p) => !p.digital && !p.buyUrl).map((p) => ({ id: p.id, name: p.name, category: p.category, sizes: p.sizes.map((s) => ({ label: s.label, cents: wholesaleCents(s.cents) })) }));
      return j({ orders, catalog, today: todayCentral(), affils: await readList(env, "wsaffils"), vendors: vs.map((v) => ({ email: v.email, business: v.business, contact: v.contact || "", active: v.active !== false, affils: Array.isArray(v.affils) ? v.affils : [] })) });
    }
    if (route === "ws-order" && method === "POST") {
      const orders = await readList(env, "wsorders");
      const o = orders.find((x) => x.id === body.id && ID_RE.test(body.id || ""));
      if (!o) return j({ error: "That order no longer exists." }, 404);
      const action = ["save", "confirm", "delivered", "paid", "cancel", "reopen", "resend"].includes(body.action) ? body.action : "save";
      if (o.invoice && action === "confirm") return j({ error: "Invoices don't need a quote. Mark them delivered or paid." }, 400);
      if (!o.invoice && action === "resend") return j({ error: "Only invoices can be resent." }, 400);
      const open = o.status === "requested" || o.status === "confirmed" || o.status === "approved";
      if (Array.isArray(body.lines) && o.invoice) return j({ error: "An invoice's lines can't be edited. Cancel it and make a new one." }, 400);
      if (Array.isArray(body.lines)) {
        if (!open) return j({ error: "This order is closed, so it can't be edited." }, 400);
        const next = priceLines(await loadCatalog(env), body.lines, stdSize, o.lines);
        const changed = JSON.stringify(next.map((l) => [l.id, l.size, l.qty, l.unitCents])) !== JSON.stringify(o.lines.map((l) => [l.id, l.size, l.qty, l.unitCents]));
        if (changed && o.paid) return j({ error: "This order was already paid by card, so the items can't change. Make a note or refund in Stripe." }, 400);
        if (changed && o.status !== "requested") { o.status = "requested"; o.pay = ""; }
        o.lines = next;
      }
      if (typeof body.dropoff === "string") {
        if (body.dropoff && !DATE_RE.test(body.dropoff)) return j({ error: "Pick a valid drop-off date." }, 400);
        o.dropoff = body.dropoff;
      }
      if (typeof body.ownerNote === "string") o.ownerNote = one(body.ownerNote, 500);
      const ctx = { site };
      let emailed = false, emailError = "";
      const mailVendor = async (kind) => { try { await sendMail(env, o.vendor, buildWsEmail(kind, o, ctx)); emailed = true; } catch (e) { emailError = e.message; } };
      if (action === "resend") {
        if (o.status === "cancelled" || o.paid) return j({ error: "This invoice is paid or cancelled, so there is nothing to resend." }, 400);
        try { await sendMail(env, o.vendor, buildWsEmail("invoice", o, { site, payLink: await payUrl(env, origin, o.id) })); emailed = true; o.invoice.sentAt = Date.now(); } catch (e) { emailError = e.message; }
      } else if (action === "confirm") {
        if (!(o.status === "requested" || o.status === "confirmed")) return j({ error: "This order is already approved or closed." }, 400);
        if (!DATE_RE.test(o.dropoff || "") || o.dropoff < todayCentral()) return j({ error: "Set a drop-off date (today or later) before sending the quote." }, 400);
        if (!o.lines.length) return j({ error: "Add at least one item." }, 400);
        o.status = "confirmed"; o.confirmedAt = Date.now();
        await mailVendor("confirmed");
      } else if (action === "delivered") {
        if (!(o.status === "approved" || o.status === "confirmed")) return j({ error: "Only an approved order can be marked delivered." }, 400);
        o.status = "delivered"; o.deliveredAt = Date.now();
        if (body.email !== false) await mailVendor("delivered");
      } else if (action === "paid") {
        if (o.status === "cancelled") return j({ error: "This order was cancelled." }, 400);
        const m = ["check", "cash", "card", "other"].includes(body.paidMethod) ? body.paidMethod : "check";
        o.paid = { method: m, at: Date.now(), amount: total(o.lines) };
        if (o.invoice && body.email === true) await mailVendor("receipt");
      } else if (action === "cancel") {
        if (o.paid) return j({ error: "This was already paid. Refund it in Stripe (or return the check) instead of cancelling." }, 400);
        if (o.status === "delivered") return j({ error: "A delivered order can't be cancelled." }, 400);
        o.status = "cancelled"; if (body.email === true) await mailVendor(o.invoice ? "invoice_void" : "cancelled");
      } else if (action === "reopen") {
        if (o.status !== "cancelled") return j({ error: "Only a cancelled order can be reopened." }, 400);
        o.status = o.invoice ? "approved" : "requested";
      }
      o.updated = Date.now();
      await writeList(env, "wsorders", orders);
      return j({ ok: true, order: { ...o, total: total(o.lines) }, emailed, emailError });
    }
    return j({ error: "Not found" }, 404);
  } catch (e) { return j({ error: e.message || "Something went wrong" }, 400); }
}
