/*! Copyright (c) 2026 Queen E's Heirr. All rights reserved. Built by TL Media, https://www.tlmediallc.net */
// Queen E's checkout Worker.
// Stripe is the source of truth for products, prices and availability.
//   GET  /products  -> catalog read from Stripe (cached ~60s)
//   POST /checkout  -> { items:[{id,size,qty}] } -> Stripe Checkout Session URL
//   POST /class-request -> { name,email,class,date,attendees,notes } -> DRAFT Stripe quote for review/sending
// Stripe setup per product: product id = site slug (e.g. "peach"), metadata.category ("Jams"|"Pickled goods"),
// one active price per size with the size as the price "nickname" (e.g. "8 oz").
// Sold out: set metadata sold_out=true on the product (all sizes) or on one price (that size).

import { guard, safeEqual, secLog } from "./guard.js";
import { CATALOG } from "./catalog.js";
import { stdSize, CATEGORIES } from "./sizes.js";
import { SEED } from "./seed-data.js";
import { handleAdmin, readEvents, upcoming, serveImage, monthlyReport, eventReports } from "./admin.js";
import { shippoWebhook, quoteOptions, verifyQuote } from "./shipping.js";
import { addOptIn } from "./marketing.js";
import { blogPublic } from "./blog.js";
import { servicesPublic } from "./services.js";
import { readDiscounts, bestDiscount, capDiscount, publicDiscounts, readUse, reserveUse, recordUse, emailKey } from "./discounts.js";
import { wholesalePublic, wsPaid } from "./wholesale.js";
import { onEventOrderPaid, eventReminders } from "./eventorders.js";
import { deliveryFor, checkDelivery, onDeliveryOrderPaid } from "./delivery.js";
import { publicClasses, classCheckout, recordBooking } from "./classes.js";
import { publicBooking, onBookingPaid, bookingReminders } from "./bookings.js";

const API = "https://api.stripe.com/v1";
const MAX_LINES = 40;
const MAX_QTY = 20;

function cors(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin);
  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  };
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function stripeGet(env, path) {
  const res = await fetch(API + path, { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
  if (!res.ok) throw new Error(`Stripe ${res.status}`);
  return res.json();
}

// Optional stock count kept in price metadata "stock" (a whole number). Missing = unlimited.
function stockOf(pr) {
  const v = pr && pr.metadata && pr.metadata.stock;
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = parseInt(v, 10);
  return Number.isInteger(n) ? Math.max(0, n) : null;
}

async function loadCatalog(env) {
  const [prods, prices] = await Promise.all([
    stripeGet(env, "/products?active=true&limit=100"),
    stripeGet(env, "/prices?active=true&limit=100&type=one_time"),
  ]);
  const byProduct = new Map();
  for (const pr of prices.data) {
    if (pr.currency !== "usd" || typeof pr.unit_amount !== "number") continue;
    const pid = typeof pr.product === "string" ? pr.product : pr.product && pr.product.id;
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push(pr);
  }
  const out = [];
  for (const p of prods.data) {
    const list = byProduct.get(p.id);
    if (!list || !list.length) continue;
    const productSold = (p.metadata && p.metadata.sold_out) === "true";
    const category = CATEGORIES.includes(p.metadata && p.metadata.category) ? p.metadata.category : "Jams";
    const sizes = list
      .map((pr) => ({
        label: stdSize(category, pr.nickname),
        priceId: pr.id,
        cents: pr.unit_amount,
        stock: stockOf(pr),
        soldOut: productSold || (pr.metadata && pr.metadata.sold_out) === "true" || (stockOf(pr) !== null && stockOf(pr) <= 0),
      }))
      .sort((a, b) => a.cents - b.cents || a.label.localeCompare(b.label));
    out.push({
      id: p.id,
      name: p.name,
      category,
      description: p.description || "",
      image: (p.images && p.images[0]) || "",
      featured: (p.metadata && p.metadata.featured) === "true",
      digital: (p.metadata && p.metadata.digital) === "true",
      weightOz: (p.metadata && p.metadata.weight_oz) || "",
      buyUrl: /^https:\/\/[^\s]+$/.test((p.metadata && p.metadata.buy_url) || "") ? p.metadata.buy_url : "",
      restocked: Number((p.metadata && p.metadata.restocked) || 0),
      sort: Number((p.metadata && p.metadata.sort) || 1000),
      sizes,
    });
  }
  out.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  return out;
}

async function handleProducts(request, env, c, ctx) {
  const cache = caches.default;
  const key = new Request(new URL("/products", request.url).toString());
  const hit = await cache.match(key);
  let body;
  if (hit) {
    body = await hit.text();
  } else {
    try {
      body = JSON.stringify(await loadCatalog(env));
    } catch (e) {
      console.log("catalog error", String(e));
      return json({ error: "Catalog unavailable" }, 502, c.headers);
    }
    const toCache = new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } });
    ctx.waitUntil(cache.put(key, toCache));
  }
  return new Response(body, { status: 200, headers: { "Content-Type": "application/json", ...c.headers } });
}

// Live USPS prices for the bag (public). Rate-limited per visitor; falls back to the flat rate if Shippo is unavailable.
async function handleShipQuote(request, env, c) {
  let payload;
  try { payload = await request.json(); } catch { return json({ error: "Invalid request" }, 400, c.headers); }
  const items = payload && payload.items;
  if (!Array.isArray(items) || !items.length || items.length > MAX_LINES) return json({ error: "Your bag is empty" }, 400, c.headers);
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "x", k = `rl:shipq:${ip}:${Math.floor(Date.now() / 3600000)}`;
    const n = parseInt((await env.ADMIN_KV.get(k)) || "0", 10);
    if (n >= 40) return json({ error: "Too many price checks. Please try again in a little while." }, 429, c.headers);
    await env.ADMIN_KV.put(k, String(n + 1), { expirationTtl: 3700 });
  } catch { /* storage hiccup: do not block shoppers */ }
  const catalog = await loadCatalog(env);
  const clean = items.map((it) => ({ id: it && it.id, qty: Number.isInteger(it && it.qty) && it.qty > 0 && it.qty <= MAX_QTY ? it.qty : 1 })).filter((it) => catalog.some((p) => p.id === it.id));
  if (!clean.length) return json({ error: "An item in your bag is no longer available" }, 400, c.headers);
  const r = await quoteOptions(env, catalog, clean, String(payload.zip || "").trim(), parseInt(env.SHIPPING_CENTS || "1000", 10));
  const delivery = await deliveryFor(env, payload.zip).catch(() => ({ available: false }));
  if (r.error && delivery.available) return json({ options: [], delivery }, 200, c.headers);
  return json(r.error ? r : { ...r, delivery }, r.error ? 400 : 200, c.headers);
}

// Catalog from Stripe, or the built-in price list until products exist there.
function builtinCatalog() {
  return Object.keys(CATALOG).map((id) => ({
    id, name: CATALOG[id].name,
    sizes: Object.keys(CATALOG[id].sizes).map((label) => ({ label, cents: CATALOG[id].sizes[label], soldOut: CATALOG[id].soldOut.includes(label) })),
  }));
}

// Price the bag and find the best discount (no stock checks; the cart shows the result, checkout re-checks everything).
async function handleDiscountPreview(request, env, c) {
  let payload;
  try { payload = await request.json(); } catch { return json({ error: "Invalid request" }, 400, c.headers); }
  const items = payload && payload.items;
  if (!Array.isArray(items) || !items.length || items.length > MAX_LINES) return json({ cents: 0 }, 200, c.headers);
  try {   // per-visitor limit: keeps people from guessing promo codes and from hammering Stripe
    const ip = request.headers.get("CF-Connecting-IP") || "x", hr = Math.floor(Date.now() / 3600000);
    const k = `rl:disc:${ip}:${hr}${payload.code ? ":code" : ""}`;
    const n = parseInt((await env.ADMIN_KV.get(k)) || "0", 10);
    if (n >= (payload.code ? 20 : 200)) return json({ error: "Too many tries. Please wait a little while and try again." }, 200, c.headers);
    await env.ADMIN_KV.put(k, String(n + 1), { expirationTtl: 3700 });
  } catch { /* storage hiccup: do not block shoppers */ }
  let catalog = await loadCatalog(env).catch(() => []);
  if (!catalog.length) catalog = builtinCatalog();
  const lines = [];
  for (const it of items) {
    const product = catalog.find((p) => p.id === (it && it.id));
    const size = product && product.sizes.find((s) => s.label === stdSize(product.category, it.size));
    if (size && Number.isInteger(it.qty) && it.qty > 0 && it.qty <= MAX_QTY) lines.push({ id: product.id, cents: size.cents, qty: it.qty });
  }
  const all = await readDiscounts(env);
  const flat = parseInt(env.SHIPPING_CENTS || "1000", 10);
  const noShip = payload.fulfillment === "pickup" || payload.fulfillment === "event" || payload.fulfillment === "delivery" || items.every((it) => { const pr = catalog.find((p) => p.id === (it && it.id)); return pr && pr.digital; });
  const shipC = Number.isInteger(payload.shipCents) && payload.shipCents >= 0 && payload.shipCents <= 100000 ? payload.shipCents : flat;   // display only: checkout uses the signed quote
  const r = bestDiscount(all, lines, payload.code, undefined, { use: await readUse(env), ek: emailKey(payload.email), shipCents: shipC, noShip });
  if (r.error) return json({ error: r.error }, 200, c.headers);
  const sub = lines.reduce((t, l) => t + l.cents * l.qty, 0);
  return json({ cents: r.freeShip ? (r.cents || 0) : capDiscount(r.cents || 0, sub), freeShip: !!r.freeShip, name: r.name || "", code: r.code || "", note: r.note || "", needEmail: !!r.needEmail, limited: !!r.limited }, 200, c.headers);
}

async function handleCheckout(request, env, c) {
  let payload;
  try { payload = await request.json(); } catch { return json({ error: "Invalid request" }, 400, c.headers); }
  const items = payload && payload.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LINES) {
    return json({ error: "Your bag is empty or too large" }, 400, c.headers);
  }
  let catalog;
  try { catalog = await loadCatalog(env); } catch (e) {
    console.log("catalog error", String(e));
    return json({ error: "Could not start checkout" }, 502, c.headers);
  }
  // Until products exist in Stripe, fall back to the built-in price list (catalog.js).
  if (!catalog.length) catalog = builtinCatalog();
  // Prices come ONLY from Stripe (or the built-in list); client-sent prices are ignored.
  const params = new URLSearchParams();
  const wanted = new Map();
  let subtotalCents = 0;
  const priced = [];
  let i = 0;
  for (const it of items) {
    const product = catalog.find((p) => p.id === (it && it.id));
    const size = product && product.sizes.find((s) => s.label === stdSize(product.category, it.size));
    const qty = it && it.qty;
    if (!size || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
      return json({ error: "An item in your bag is no longer available" }, 400, c.headers);
    }
    if (product.buyUrl) return json({ error: `${product.name} is sold on Amazon. Please use the Buy on Amazon button.` }, 400, c.headers);
    if (size.soldOut) return json({ error: `${product.name} (${size.label}) is sold out` }, 400, c.headers);
    const key = `${product.id}|${size.label}`;
    const total = (wanted.get(key) || 0) + qty;
    wanted.set(key, total);
    if (typeof size.stock === "number" && total > size.stock) {
      return json({ error: `Only ${size.stock} left of ${product.name} (${size.label})` }, 400, c.headers);
    }
    if (size.priceId) {
      params.set(`line_items[${i}][price]`, size.priceId);
    } else {
      params.set(`line_items[${i}][price_data][currency]`, "usd");
      params.set(`line_items[${i}][price_data][unit_amount]`, String(size.cents));
      if (env.TAX_ENABLED === "true") params.set(`line_items[${i}][price_data][tax_behavior]`, "exclusive");
      params.set(`line_items[${i}][price_data][product_data][name]`, `${product.name} (${size.label})`);
    }
    params.set(`line_items[${i}][quantity]`, String(qty));
    subtotalCents += size.cents * qty;
    priced.push({ id: product.id, cents: size.cents, qty });
    i++;
  }
  // An order made only of digital items needs no shipping address or fee.
  const allDigital = items.length > 0 && items.every((it) => { const pr = catalog.find((p) => p.id === (it && it.id)); return pr && pr.digital; });
  const pickup = !allDigital && (payload.fulfillment === "pickup" || payload.fulfillment === "event");
  let delivery = null;
  if (!allDigital && payload.fulfillment === "delivery") {
    const chk = await checkDelivery(env, payload.delivery, subtotalCents);
    if (chk.error) return json({ error: chk.error }, 400, c.headers);
    delivery = chk.address;
  }
  let chosen = null;   // the verified USPS quote, when shipping
  let ev = null;
  if (!allDigital && payload.fulfillment === "event") {
    ev = upcoming(await readEvents(env)).find((e) => e.id === payload.eventId);
    if (!ev) return json({ error: "That event is no longer taking orders" }, 400, c.headers);
  }
  const site = env.SITE_URL || "https://queenesheirr.com";
  params.set("mode", "payment");
  params.set("success_url", `${site}/order-confirmed/?session_id={CHECKOUT_SESSION_ID}`);
  params.set("cancel_url", `${site}/shop/`);
  params.set("phone_number_collection[enabled]", "true");
  params.set("metadata[fulfillment]", allDigital ? "digital" : delivery ? "delivery" : ev ? "event" : pickup ? "pickup" : "ship");
  if (ev) { params.set("metadata[event]", `${ev.name} (${ev.date})`.slice(0, 200)); params.set("metadata[event_id]", String(ev.id).slice(0, 60)); }
  if (payload.optin === true) params.set("metadata[optin]", "1");
  if (allDigital) {
    params.set("billing_address_collection", "required");
    params.set("custom_text[submit][message]", "Digital item: nothing ships. We will email your download or access details to the address you enter here.");
  } else if (delivery) {
    // Free local delivery: no shipping address or fee. The address was checked above and is kept on the order.
    params.set("billing_address_collection", "required");
    params.set("metadata[delivery_addr]", [delivery.street, delivery.unit].filter(Boolean).join(" ").slice(0, 200));
    params.set("metadata[delivery_city]", delivery.town); params.set("metadata[delivery_zip]", delivery.zip);
    if (delivery.note) params.set("metadata[delivery_note]", delivery.note);
    params.set("custom_text[submit][message]", "Free local delivery to " + [delivery.street, delivery.unit].filter(Boolean).join(" ") + ", " + delivery.town + ". We will contact you to arrange a delivery time.");
  } else if (pickup) {
    // No shipping address or fee. Customers are contacted by email to arrange pickup.
    params.set("billing_address_collection", "required");
    params.set("custom_text[submit][message]", ev ? `Pickup at ${ev.name} on ${ev.date}${ev.location ? " (" + ev.location + ")" : ""}. We will email you the details.` : "Local pickup: we will email you to arrange a pickup time and place.");
  } else {
    if (payload.ship && typeof payload.ship === "object") {
      chosen = await verifyQuote(env, catalog, items, payload.ship, String(payload.shipZip || ""));
      if (chosen && chosen.stale) return json({ error: "Your bag or shipping prices changed. Please choose your shipping option again." }, 400, c.headers);
    }
    params.set("shipping_address_collection[allowed_countries][0]", "US");
    params.set("custom_text[shipping_address][message]", "Orders are made in small batches and take about 5 business days to prepare before they ship. USPS delivery time is in addition.");
    params.set("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
    params.set("shipping_options[0][shipping_rate_data][display_name]", chosen ? chosen.service : "Flat-rate shipping");
    params.set("shipping_options[0][shipping_rate_data][fixed_amount][amount]", String(chosen ? chosen.cents : parseInt(env.SHIPPING_CENTS || "1000", 10)));
    if (chosen && chosen.token !== "flat") { params.set("metadata[ship_service]", chosen.service); params.set("metadata[ship_zip]", String(payload.shipZip).slice(0, 5)); }
    params.set("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "usd");
    if (env.TAX_ENABLED === "true") params.set("shipping_options[0][shipping_rate_data][tax_behavior]", "exclusive");
  }
  // Discounts: recomputed here from catalog prices (never trusted from the page), then given to Stripe as a one-time coupon.
  const ek = emailKey(payload.email);
  const shipsOut = !allDigital && !pickup && !delivery;
  const shipCents = chosen ? chosen.cents : parseInt(env.SHIPPING_CENTS || "1000", 10);
  const disc = bestDiscount(await readDiscounts(env), priced, payload.code, undefined, { use: await readUse(env), ek, shipCents, noShip: !shipsOut });
  if (disc.error) return json({ error: disc.error }, 400, c.headers);
  const discCents = disc.freeShip ? (disc.cents || 0) : capDiscount(disc.cents || 0, subtotalCents);
  if (discCents > 0 && disc.needEmail) return json({ error: "Please enter your email in the bag to use this offer (one use per customer)." }, 400, c.headers);
  if (discCents > 0 && disc.freeShip) {
    // Free shipping: no coupon. The shipping charge on the Stripe page becomes $0.00.
    params.set("shipping_options[0][shipping_rate_data][fixed_amount][amount]", "0");
    params.set("shipping_options[0][shipping_rate_data][display_name]", (chosen ? chosen.service : "Shipping") + " (free shipping)");
    params.set("metadata[free_shipping]", "1");
  }
  if (discCents > 0 && !disc.freeShip) {
    const cp = new URLSearchParams({ amount_off: String(discCents), currency: "usd", duration: "once", max_redemptions: "1", name: String(disc.name).slice(0, 40) });
    const cr = await fetch(`${API}/coupons`, { method: "POST", headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" }, body: cp });
    const coupon = await cr.json();
    if (!cr.ok || !coupon.id) { console.log("coupon error", cr.status, JSON.stringify(coupon.error || {})); return json({ error: "Could not apply your discount. Please try again." }, 502, c.headers); }
    params.set("discounts[0][coupon]", coupon.id);
  }
  if (discCents > 0) {
    params.set("metadata[discount]", String(disc.name).slice(0, 80));
    params.set("metadata[discount_cents]", String(discCents));
    if (disc.code) params.set("metadata[promo_code]", disc.code);
    params.set("metadata[discount_id]", String(disc.id));
    if (disc.limited) {
      // Limited offers: lock the customer's email on the Stripe page (it is how "one per customer" is checked) and let the page expire
      // after the 35 minute hold so unfinished checkouts hand the use back.
      if (ek) { params.set("customer_email", String(payload.email).trim().slice(0, 254)); params.set("metadata[discount_ek]", ek); }
      params.set("expires_at", String(Math.floor(Date.now() / 1000) + 31 * 60));
    }
  }
  // Sales tax: set the Worker variable TAX_ENABLED=true once Stripe Tax is configured in the dashboard.
  if (env.TAX_ENABLED === "true") params.set("automatic_tax[enabled]", "true");

  const res = await fetch(`${API}/checkout/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const data = await res.json();
  if (!res.ok || !data.url) {
    console.log("Stripe error", res.status, JSON.stringify(data.error || {}));
    return json({ error: "Could not start checkout" }, 502, c.headers);
  }
  if (discCents > 0 && disc.limited) { try { await reserveUse(env, disc.id, data.id, ek); } catch (e) { console.log("reserve use failed", String(e)); } }
  return json({ url: data.url }, 200, c.headers);
}

// Short link for the QR code on the event sale screen: /pay/<session id> sends the customer's phone to that Stripe payment page.
async function payRedirect(env, id) {
  const page = (msg) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Queen E's Heirr</title><body style="font:18px Georgia,serif;text-align:center;padding:48px 24px;background:#fcfaf7;color:#1b3b22"><h1>Queen E's Heirr</h1><p>${msg}</p>`, { status: 410, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  try {
    const s = await stripeGet(env, `/checkout/sessions/${id}`);
    if (!s.metadata || s.metadata.fulfillment !== "inperson") return page("This payment link is not valid.");
    if (s.status !== "open" || !s.url) return page(s.payment_status === "paid" ? "This order is already paid. Thank you!" : "This payment link has expired. Please ask for a new one.");
    return new Response(null, { status: 302, headers: { Location: s.url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch { return page("This payment link is not valid."); }
}

// Cash sale at an event: same stock/price rules as card sales, recorded in KV, optional emailed receipt.
const PAY_METHODS = ["cash", "cashapp", "venmo", "tap"];
async function posCash(env, items, email, taxPct, key, name, location, method, paymentId) {
  method = PAY_METHODS.includes(method) ? method : "cash";
  paymentId = /^(ch|py)_[A-Za-z0-9]+$/.test(paymentId || "") ? paymentId : "";
  if (!env.ADMIN_KV) throw new Error("Storage is not set up");
  if (!Array.isArray(items) || items.length === 0 || items.length > 20) throw new Error("The bag is empty");
  email = String(email || "").trim().slice(0, 200);
  name = String(name || "").trim().slice(0, 100);
  location = String(location || "").trim().slice(0, 120);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("That email address does not look right");
  const rate = Math.min(Math.max(parseFloat(taxPct) || 0, 0), 15);
  key = /^[A-Za-z0-9_-]{8,64}$/.test(key || "") ? key : "";
  let sales = [];
  try { sales = JSON.parse((await env.ADMIN_KV.get("cashsales")) || "[]"); } catch { sales = []; }
  if (key) { const dup = sales.find((s) => s.key === key); if (dup) return { ok: true, id: dup.id, total: dup.total, emailed: !!dup.email, duplicate: true }; }
  const catalog = await loadCatalog(env);
  const wanted = new Map();
  const lines = [];
  let subtotal = 0;
  for (const it of items) {
    const product = catalog.find((p) => p.id === (it && it.id));
    const size = product && product.sizes.find((s) => s.label === stdSize(product.category, it.size));
    const qty = it && it.qty;
    if (!size || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw new Error("An item in the bag is no longer available");
    if (size.soldOut) throw new Error(`${product.name} (${size.label}) is sold out`);
    const k = `${product.id}|${size.label}`;
    const total = (wanted.get(k) || 0) + qty;
    wanted.set(k, total);
    if (typeof size.stock === "number" && total > size.stock) throw new Error(`Only ${size.stock} left of ${product.name} (${size.label})`);
    lines.push({ name: product.name, size: size.label, qty, cents: size.cents, priceId: size.priceId, id: product.id });
    subtotal += size.cents * qty;
  }
  const tax = Math.round((subtotal * rate) / 100);
  const total = subtotal + tax;
  // Lower stock (fresh read, like the webhook does).
  for (const l of lines) {
    if (!l.priceId) continue;
    const pr = await stripeGet(env, `/prices/${l.priceId}`);
    const stock = stockOf(pr);
    if (stock === null) continue;
    await stripePost(env, `/prices/${l.priceId}`, new URLSearchParams({ "metadata[stock]": String(Math.max(0, stock - l.qty)) }));
  }
  const idb = new Uint8Array(6); crypto.getRandomValues(idb);
  const id = "cash_" + Array.from(idb).map((x) => x.toString(16).padStart(2, "0")).join("");
  const rec = { id, key, method, paymentId, ts: Date.now(), name, location, email, subtotal, tax, total, rate, items: lines.map((l) => ({ name: l.name, size: l.size, qty: l.qty, cents: l.cents, priceId: l.priceId })) };
  sales.push(rec);
  await env.ADMIN_KV.put("cashsales", JSON.stringify(sales.slice(-1000)));
  const emailed = email ? await sendCashReceipt(env, rec) : false;
  return { ok: true, id, total, emailed };
}

// Asks the Apps Script to email the cash receipt. True only when the script reports it actually sent.
async function sendCashReceipt(env, rec) {
  if (!rec.email || !env.MAIL_URL || !env.MAIL_SECRET) return false;
  try {
    const r = await fetch(env.MAIL_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ action: "cash_receipt", secret: env.MAIL_SECRET, sale: rec }) });
    if (!r.ok) return false;
    const out = await r.json().catch(() => null);
    return !!(out && out.ok === true);
  } catch (e) { console.log("cash receipt failed", String(e)); return false; }
}

// In-person event sale: same Stripe-only pricing and stock rules as the website, no shipping, returns to /admin/thanks.
async function posCheckout(env, origin, items, location) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LINES) throw new Error("The bag is empty");
  const catalog = await loadCatalog(env);
  const params = new URLSearchParams();
  const wanted = new Map();
  let n = 0;
  for (const it of items) {
    const product = catalog.find((p) => p.id === (it && it.id));
    const size = product && product.sizes.find((s) => s.label === stdSize(product.category, it.size));
    const qty = it && it.qty;
    if (!size || !size.priceId || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw new Error("An item in the bag is no longer available");
    if (size.soldOut) throw new Error(`${product.name} (${size.label}) is sold out`);
    const key = `${product.id}|${size.label}`;
    const total = (wanted.get(key) || 0) + qty;
    wanted.set(key, total);
    if (typeof size.stock === "number" && total > size.stock) throw new Error(`Only ${size.stock} left of ${product.name} (${size.label})`);
    params.set(`line_items[${n}][price]`, size.priceId);
    params.set(`line_items[${n}][quantity]`, String(qty));
    n++;
  }
  params.set("mode", "payment");
  params.set("success_url", `${origin}/admin/thanks`);
  params.set("cancel_url", `${origin}/admin/thanks?cancelled=1`);
  params.set("expires_at", String(Math.floor(Date.now() / 1000) + 31 * 60));
  // Payment methods (card, Apple Pay, Google Pay, Link) are chosen in the Stripe Dashboard under Settings > Payment methods.
  // Stripe no longer accepts payment_method_types on Checkout Sessions, so it is not sent.
  params.set("metadata[fulfillment]", "inperson");
  params.set("metadata[event]", String(location || "").trim().slice(0, 120) || "In-person sale");
  if (env.TAX_ENABLED === "true") {
    params.set("automatic_tax[enabled]", "true");
    params.set("billing_address_collection", "required");
  }
  const s = await stripePost(env, "/checkout/sessions", params);
  return { url: s.url, id: s.id, pay: `${origin}/pay/${s.id}` };
}

const CLASSES = {
  "Standalone Jam Making & STEM Lab": { id: "class-jam-stem-lab", cents: 5500 },
  "Jam Making & Etiquette Combined Class": { id: "class-jam-etiquette", cents: 8500 },
  // Starting estimate only: the owner edits the draft quote in Stripe before approving it.
  "Private group or event (custom quote)": { id: "class-private-event", cents: 8500 },
};

async function stripePost(env, path, params) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Stripe ${res.status} ${data.error && data.error.message}`);
  return data;
}

async function ensureClassProduct(env, cls, name) {
  try { return await stripeGet(env, `/products/${cls.id}`); } catch { /* not created yet */ }
  const p = new URLSearchParams({ id: cls.id, name, "metadata[kind]": "class" });
  return stripePost(env, "/products", p);
}

async function handleClassRequest(request, env, c) {
  let b;
  try { b = await request.json(); } catch { return json({ error: "Invalid request" }, 400, c.headers); }
  const name = String((b && b.name) || "").trim().slice(0, 100);
  const email = String((b && b.email) || "").trim().slice(0, 200);
  const cls = CLASSES[b && b.class];
  const attendees = parseInt(b && b.attendees, 10);
  const date = String((b && b.date) || "").slice(0, 10);
  const notes = String((b && b.notes) || "").slice(0, 1000);
  if ((b && b.website) || !name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !cls || !(attendees >= 1 && attendees <= 30) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return json({ error: "Invalid request" }, 400, c.headers);
  }
  try {
    await ensureClassProduct(env, cls, b.class);
    const found = await stripeGet(env, `/customers?email=${encodeURIComponent(email)}&limit=1`);
    const customer = found.data[0] || (await stripePost(env, "/customers", new URLSearchParams({ name, email })));
    const q = new URLSearchParams({
      customer: customer.id,
      description: `${b.class} - requested date ${date}, ${attendees} attendee(s).`,
      "metadata[requested_date]": date,
      "metadata[attendees]": String(attendees),
      "metadata[notes]": notes.slice(0, 480),
      "metadata[source]": "queenesheirr.com class request",
      "metadata[class]": String(b.class).slice(0, 100),
      "metadata[phone]": String((b && b.phone) || "").slice(0, 40),
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][product]": cls.id,
      "line_items[0][price_data][unit_amount]": String(cls.cents),
      "line_items[0][quantity]": String(attendees),
    });
    const quote = await stripePost(env, "/quotes", q);
    return json({ ok: true, quote: quote.id }, 200, c.headers);
  } catch (e) {
    console.log("quote error", String(e));
    return json({ error: "Could not create quote" }, 502, c.headers);
  }
}

// POST /wholesale-request  { business, contact, email, phone, tax_id, notes, items:[{id,size,qty}] }
// Creates a DRAFT Stripe quote at wholesale pricing (retail minus $2.00 per jar) for the owner to review in the admin app.
const WHOLESALE_OFF_CENTS = 200;
async function handleWholesaleRequest(request, env, c) {
  let b;
  try { b = await request.json(); } catch { return json({ error: "Invalid request" }, 400, c.headers); }
  const business = String((b && b.business) || "").trim().slice(0, 100);
  const contact = String((b && b.contact) || "").trim().slice(0, 100);
  const email = String((b && b.email) || "").trim().slice(0, 200);
  if ((b && b.website) || !business || !contact || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !Array.isArray(b.items) || !b.items.length || b.items.length > 40) {
    return json({ error: "Invalid request" }, 400, c.headers);
  }
  try {
    const catalog = await loadCatalog(env);
    const lines = [];
    for (const it of b.items) {
      const qty = parseInt(it && it.qty, 10);
      const product = catalog.find((p) => p.id === (it && it.id));
      const size = product && product.sizes.find((s) => s.label === stdSize(product.category, it.size));
      if (!size || !(qty >= 1 && qty <= 500)) return json({ error: "Invalid request" }, 400, c.headers);
      lines.push({ product, size, qty, cents: Math.max(100, size.cents - WHOLESALE_OFF_CENTS) });
    }
    const customers = await stripeGet(env, `/customers?email=${encodeURIComponent(email)}&limit=1`);
    const customer = customers.data[0] || (await stripePost(env, "/customers", new URLSearchParams({ name: business, email })));
    const summary = lines.map((l) => `${l.qty} x ${l.product.name} (${l.size.label})`).join("; ");
    const jars = lines.reduce((t, l) => t + l.qty, 0);
    const q = new URLSearchParams({
      customer: customer.id,
      description: `Wholesale order - ${business}, ${jars} jar(s) at retail less $2.00 each.`.slice(0, 500),
      "metadata[source]": "queenesheirr.com wholesale request",
      "metadata[class]": "Wholesale order",
      "metadata[business]": business,
      "metadata[contact]": contact,
      "metadata[tax_id]": String((b && b.tax_id) || "").slice(0, 60),
      "metadata[phone]": String((b && b.phone) || "").slice(0, 40),
      "metadata[attendees]": String(jars),
      "metadata[notes]": (String((b && b.notes) || "").slice(0, 200) + " | " + summary).slice(0, 490),
    });
    lines.forEach((l, i) => {
      q.set(`line_items[${i}][price_data][currency]`, "usd");
      q.set(`line_items[${i}][price_data][product]`, l.product.id);
      q.set(`line_items[${i}][price_data][unit_amount]`, String(l.cents));
      q.set(`line_items[${i}][quantity]`, String(l.qty));
    });
    const quote = await stripePost(env, "/quotes", q);
    return json({ ok: true, quote: quote.id }, 200, c.headers);
  } catch (e) {
    console.log("wholesale quote error", String(e));
    return json({ error: "Could not create quote" }, 502, c.headers);
  }
}

// One-time catalog seed. Disabled unless the ADMIN_TOKEN secret is set. Idempotent: skips what exists.
async function handleSeed(request, env, c) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || !safeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) { secLog("legacy_admin_denied", request); return json({ error: "Not found" }, 404, c.headers); }
  const out = { created: [], skipped: [], errors: [] };
  for (const p of SEED) {
    try {
      let exists = true;
      try { await stripeGet(env, `/products/${p.id}`); } catch { exists = false; }
      if (!exists) {
        await stripePost(env, "/products", new URLSearchParams({
          id: p.id, name: p.name, description: p.description || "",
          "metadata[category]": p.category, "metadata[sort]": String(p.sort),
        }));
      }
      const have = await stripeGet(env, `/prices?product=${encodeURIComponent(p.id)}&active=true&limit=20`);
      const labels = new Set(have.data.map((x) => x.nickname));
      for (const s of p.sizes) {
        if (labels.has(s.label)) { out.skipped.push(`${p.id} ${s.label}`); continue; }
        const q = new URLSearchParams({ product: p.id, currency: "usd", unit_amount: String(s.cents), nickname: s.label });
        if (s.soldOut) q.set("metadata[sold_out]", "true");
        await stripePost(env, "/prices", q);
        out.created.push(`${p.id} ${s.label}`);
      }
    } catch (e) { out.errors.push(`${p.id}: ${String(e)}`); }
  }
  return json(out, out.errors.length ? 502 : 200, c.headers);
}

// Stripe webhook: subtract purchased quantities from price metadata "stock".
async function verifyStripeSignature(secret, header, body) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=").map((x) => x.trim())).filter((a) => a.length === 2));
  const t = parts.t;
  const sigs = header.split(",").map((kv) => kv.trim()).filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
  const hex = Array.from(mac).map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => s.length === hex.length && s.split("").reduce((d, ch, k) => d | (ch.charCodeAt(0) ^ hex.charCodeAt(k)), 0) === 0);
}

async function handleStripeWebhook(request, env) {
  const body = await request.text();
  if (!(await verifyStripeSignature(env.STRIPE_WEBHOOK_SECRET, request.headers.get("Stripe-Signature"), body))) {
    secLog("stripe_webhook_bad_signature", request);
    return new Response("bad signature", { status: 400 });
  }
  let evt;
  try { evt = JSON.parse(body); } catch { return new Response("bad json", { status: 400 }); }
  if (evt.type !== "checkout.session.completed" && evt.type !== "checkout.session.async_payment_succeeded") {
    return new Response("ignored", { status: 200 });
  }
  const session = evt.data && evt.data.object;
  if (!session || session.payment_status !== "paid") return new Response("not paid", { status: 200 });
  if (session.metadata && session.metadata.kind === "ws_order") {
    try { await wsPaid(env, session); } catch (e) { console.log("ws paid error", String(e)); }
    return new Response("ok", { status: 200 });
  }
  if (session.metadata && session.metadata.kind === "booking") {
    try { await onBookingPaid(env, session, "", { stripeGet, stripePost, stockOf }); } catch (e) { console.log("booking paid error", String(e)); return new Response("error", { status: 500 }); }
    return new Response("ok", { status: 200 });
  }
  if (session.metadata && session.metadata.kind === "class") {
    try { await recordBooking(env, session); } catch (e) { console.log("booking error", String(e)); return new Response("error", { status: 500 }); }
    return new Response("ok", { status: 200 });
  }
  if (session.metadata && session.metadata.discount_id) {
    try { await recordUse(env, session); } catch (e) { console.log("discount use record failed", String(e)); }
  }
  try {
    const li = await stripeGet(env, `/checkout/sessions/${session.id}/line_items?limit=100`);
    for (const line of li.data) {
      const priceId = line.price && line.price.id;
      if (!priceId) continue;
      const pr = await stripeGet(env, `/prices/${priceId}`);
      const stock = stockOf(pr);
      if (stock === null) continue;
      const done = String((pr.metadata && pr.metadata.applied) || "").split(",").filter(Boolean);
      if (done.includes(session.id)) continue; // retry of an event already counted
      done.push(session.id);
      const q = new URLSearchParams({
        "metadata[stock]": String(Math.max(0, stock - (line.quantity || 0))),
        "metadata[applied]": done.slice(-5).join(","),
      });
      await stripePost(env, `/prices/${priceId}`, q);
    }
  } catch (e) {
    console.log("webhook error", String(e));
    return new Response("error", { status: 500 }); // Stripe will retry
  }
  if (session.metadata && session.metadata.fulfillment === "delivery") {
    try { await onDeliveryOrderPaid(env, stripeGet, session.id); } catch (e) { console.log("delivery order email failed", String(e)); }
  }
  if (session.metadata && session.metadata.fulfillment === "event") {
    try { await onEventOrderPaid(env, stripeGet, session.id); } catch (e) { console.log("event order email failed", String(e)); }
  }
  if (session.metadata && session.metadata.optin === "1") {
    try {
      const full = await stripeGet(env, `/checkout/sessions/${session.id}?expand[]=line_items.data.price.product`);
      await addOptIn(env, full, true);
    } catch (e) { console.log("opt-in failed", String(e)); }   // never make Stripe retry (and recount) over a mailing-list problem
  }
  return new Response("ok", { status: 200 });
}

// One-time bulk stock: sets metadata stock=N on every active price that has no stock yet. ADMIN_TOKEN required.
async function handleSetStock(request, env, c, url) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || !safeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) { secLog("legacy_admin_denied", request); return json({ error: "Not found" }, 404, c.headers); }
  const n = parseInt(url.searchParams.get("n"), 10);
  if (!Number.isInteger(n) || n < 0 || n > 100000) return json({ error: "Bad n" }, 400, c.headers);
  const out = { set: [], kept: [], soldOutLeftAlone: [], errors: [] };
  const prices = await stripeGet(env, "/prices?active=true&limit=100&type=one_time");
  for (const pr of prices.data) {
    const label = `${typeof pr.product === "string" ? pr.product : pr.product.id} ${pr.nickname || "Regular"}`;
    if (pr.metadata && pr.metadata.sold_out === "true") { out.soldOutLeftAlone.push(label); continue; }
    if (stockOf(pr) !== null) { out.kept.push(`${label} (${stockOf(pr)})`); continue; }
    try { await stripePost(env, `/prices/${pr.id}`, new URLSearchParams({ "metadata[stock]": String(n) })); out.set.push(label); }
    catch (e) { out.errors.push(`${label}: ${String(e)}`); }
  }
  return json(out, out.errors.length ? 502 : 200, c.headers);
}

const worker = {
  async scheduled(event, env, ctx) {
    // Two daily triggers (12:00 and 13:00 UTC) cover daylight saving; eventReports only acts at 7 AM Central.
    const chiDay = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", day: "numeric" }).format(new Date()));
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }).format(new Date())) % 24;
    ctx.waitUntil((async () => {
      try { console.log("event reminders", await eventReminders(env, stripeGet)); } catch (e) { console.log("event reminders failed", String(e)); }
      try { console.log("booking reminders", await bookingReminders(env)); } catch (e) { console.log("booking reminders failed", String(e)); }
      try { console.log("event reports", await eventReports(env, stripeGet)); } catch (e) { console.log("event reports failed", String(e)); }
      if (chiDay === 1 && hour === 7) { try { console.log("monthly report", await monthlyReport(env, stripeGet)); } catch (e) { console.log("monthly report failed", String(e)); } }
    })());
  },
  async handle(request, env0, ctx) {
    const env = { ALLOWED_ORIGINS: "https://queenesheirr.com,https://www.queenesheirr.com", SITE_URL: "https://queenesheirr.com", SHIPPING_CENTS: "1000", ...env0 };
    const url = new URL(request.url);
    const c = cors(env, request.headers.get("Origin") || "");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: c.headers });
    const blocked = await guard(request, env, url, c.headers);
    if (blocked) return blocked;
    if (url.pathname === "/robots.txt" && request.method === "GET") return new Response("User-agent: *\nDisallow: /admin\nDisallow: /ws/\nDisallow: /booking/\nAllow: /blog\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
    if (env.ADMIN_HOST && url.hostname === env.ADMIN_HOST && url.pathname === "/") return Response.redirect(`https://${env.ADMIN_HOST}/admin`, 302);
    if (!env.STRIPE_SECRET_KEY) return json({ error: "Not configured" }, 500, c.headers);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      const r = await handleAdmin(request, env, url, { stripeGet, stripePost, stockOf, loadCatalog, posCheckout, posCash, sendCashReceipt });
      if (r) return r;
    }
    const im = url.pathname.match(/^\/img\/([a-f0-9]+)\.jpg$/);
    if (im && request.method === "GET") return serveImage(env, im[1]);
    const pm = url.pathname.match(/^\/pay\/(cs_[A-Za-z0-9_]+)$/);
    if (pm && request.method === "GET") return payRedirect(env, pm[1]);
    if ((url.pathname === "/blog" || url.pathname.startsWith("/blog/")) && request.method === "GET") {
      const r = await blogPublic(url, env, c.headers, json, ctx);
      if (r) return r;
    }
    if (url.pathname.startsWith("/booking/")) {
      const r = await publicBooking(request, env, url, { stripeGet, stockOf });
      if (r) return r;
    }
    if (url.pathname === "/services" && request.method === "GET") return servicesPublic(env, c.headers, json);
    if (url.pathname === "/discounts" && request.method === "GET") {
      const names = {}; try { for (const p of await loadCatalog(env)) names[p.id] = p.name; } catch { /* ids show if names are unavailable */ }
      return publicDiscounts(env, c.headers, json, (x) => names[x] || x);
    }
    if (url.pathname === "/discount-preview" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return handleDiscountPreview(request, env, c);
    }
    if (url.pathname.startsWith("/ws/")) {
      const r = await wholesalePublic(request, env, url, c, { json, loadCatalog, stdSize, stripePost });
      if (r) return r;
    }
    if (url.pathname === "/events" && request.method === "GET") {
      return json(upcoming(await readEvents(env)), 200, { ...c.headers, "Cache-Control": "public, max-age=60" });
    }
    if (url.pathname === "/classes" && request.method === "GET") {
      return json(await publicClasses(env), 200, { ...c.headers, "Cache-Control": "public, max-age=30" });
    }
    if (url.pathname === "/class-checkout" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return classCheckout(request, env, c, { json, stripePost });
    }
    if (url.pathname === "/products" && request.method === "GET") return handleProducts(request, env, c, ctx);
    if (url.pathname === "/checkout" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return handleCheckout(request, env, c);
    }
    if (url.pathname === "/class-request" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return handleClassRequest(request, env, c);
    }
    if (url.pathname === "/ship-quote" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return handleShipQuote(request, env, c);
    }
    if (url.pathname === "/wholesale-request" && request.method === "POST") {
      if (!c.ok) return json({ error: "Origin not allowed" }, 403, c.headers);
      return handleWholesaleRequest(request, env, c);
    }
    if (url.pathname === "/shippo-webhook" && request.method === "POST") return shippoWebhook(request, env, ctx, { stripeGet });
    if (url.pathname === "/stripe-webhook" && request.method === "POST") return handleStripeWebhook(request, env);
    if (url.pathname === "/admin/set-stock" && request.method === "POST") return handleSetStock(request, env, c, url);
    if (url.pathname === "/admin/seed" && request.method === "POST") return handleSeed(request, env, c);
    return json({ error: "Not found" }, 404, c.headers);
  },
};

// Every response gets the basic browser protections (added only where a route has not set its own).
const BASE_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Resource-Policy": "same-site",
};
export default {
  scheduled: worker.scheduled,
  async fetch(request, env, ctx) {
    const res = await worker.handle(request, env, ctx);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(BASE_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
    return out;
  },
};
