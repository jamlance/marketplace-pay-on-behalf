/**
 * Pay-on-behalf / Diaspora sponsorship — backend.
 *
 * Self-contained: reads the merchant's paid Inkress orders (orders:read) to
 * build a roster of beneficiaries (local customers), lets the merchant raise a
 * funding request for a beneficiary, and exposes a PUBLIC sponsor link a relative
 * abroad can open to pledge to cover it. State lives in its own Postgres schema
 * (pay_on_behalf). No core payment changes — this is a sponsorship ledger; the
 * actual settlement stays in the merchant's normal Inkress flow.
 *
 *   GET  /api/overview            KPIs (beneficiaries, open, pledged, funded $) + recent
 *   POST /api/sync                paid orders → beneficiaries (find-or-create)
 *   GET  /api/beneficiaries       roster with spend + order counts
 *   GET  /api/requests?status=    funding requests + their public sponsor link
 *   POST /api/requests            raise a request {beneficiary_id, amount, note}
 *   POST /api/requests/:id/fund   mark a pledged request as funded (merchant confirms)
 *   POST /api/requests/:id/cancel cancel an open/pledged request
 *   GET  /sponsor/:token          public sponsor page (no session)
 *   POST /sponsor/:token          public pledge (sponsor name + contact)
 */
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const BASE = process.env.PUBLIC_BASE_URL || "";
const CHECKOUT_BASE = process.env.INKRESS_CHECKOUT_BASE || "https://dev.inkress.com";

for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) {
    console.error(`[pay-on-behalf] Missing env: ${k}`);
    process.exit(1);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS beneficiaries (
  id            bigserial PRIMARY KEY,
  merchant_id   bigint NOT NULL,
  customer_ref  text,
  name          text NOT NULL,
  contact       text,
  orders_count  integer NOT NULL DEFAULT 0,
  total_spent   numeric NOT NULL DEFAULT 0,
  currency      text NOT NULL DEFAULT 'JMD',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS requests (
  id             bigserial PRIMARY KEY,
  merchant_id    bigint NOT NULL,
  beneficiary_id bigint NOT NULL,
  amount         numeric NOT NULL DEFAULT 0,
  currency       text NOT NULL DEFAULT 'JMD',
  note           text,
  token          text NOT NULL UNIQUE,
  status         text NOT NULL DEFAULT 'open',
  sponsor_name   text,
  sponsor_contact text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  pledged_at     timestamptz,
  funded_at      timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS beneficiaries_contact_uidx ON beneficiaries (merchant_id, contact) WHERE contact IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_status_idx ON requests (merchant_id, status);
CREATE TABLE IF NOT EXISTS merchant_meta (
  merchant_id bigint PRIMARY KEY,
  username    text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
`;

const app = express();
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID,
  clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE,
  frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
});
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
const db = await openPg("pay_on_behalf", SCHEMA);

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const token = () => crypto.randomBytes(9).toString("base64url");
const money = (n, cur) => `${cur || "JMD"} ${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// Inkress order status codes: 3=paid, 4=confirmed, 9=completed.
const PAID = new Set([3, 4, 9]);
const isPaid = (o) => PAID.has(Number(o.status));
const custName = (c) =>
  [c?.first_name, c?.last_name].filter(Boolean).join(" ") || c?.username || c?.email || "Customer";

app.get("/api/overview", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const _m = req.session.data?.merchant || req.session.merchant || {};
    if (_m.username) await db.run("INSERT INTO merchant_meta (merchant_id, username) VALUES ($1,$2) ON CONFLICT (merchant_id) DO UPDATE SET username=$2, updated_at=now()", [mid, _m.username]).catch(() => {});
    const stats = await db.one(
      `SELECT
         (SELECT count(*) FROM beneficiaries WHERE merchant_id=$1) AS beneficiaries,
         (SELECT count(*) FROM requests WHERE merchant_id=$1 AND status='open') AS open,
         (SELECT count(*) FROM requests WHERE merchant_id=$1 AND status='pledged') AS pledged,
         (SELECT count(*) FROM requests WHERE merchant_id=$1 AND status='funded') AS funded,
         (SELECT coalesce(sum(amount),0) FROM requests WHERE merchant_id=$1 AND status='funded' AND funded_at > now() - interval '30 days') AS funded_30d`,
      [mid],
    );
    const recent = await db.q(
      `SELECT r.id, r.amount, r.currency, r.status, r.sponsor_name, r.created_at, r.funded_at, b.name AS beneficiary
         FROM requests r JOIN beneficiaries b ON b.id=r.beneficiary_id
        WHERE r.merchant_id=$1 ORDER BY r.created_at DESC LIMIT 12`,
      [mid],
    );
    res.json({ stats, recent });
  } catch (err) {
    res.status(500).json({ error: "overview_failed", message: err?.message });
  }
});

app.post("/api/sync", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const fallbackCur = req.session.merchant?.currency_code || "JMD";
    const r = await core.callInkress(req.session, "orders?limit=200&order=id desc").catch(() => null);
    const orders = r?.result?.entries || r?.result || [];
    // Aggregate per beneficiary (by contact) from paid orders.
    const byContact = new Map();
    for (const o of orders) {
      if (!isPaid(o)) continue;
      const c = o.customer || {};
      const contact = c.phone || c.email || null;
      if (!contact) continue;
      const cur = o.currency_code || fallbackCur;
      const e = byContact.get(contact) || { name: custName(c), contact, ref: String(c.id ?? o.customer_id ?? ""), count: 0, spent: 0, currency: cur };
      e.count += 1;
      e.spent += num(o.total ?? o.amount, 0);
      byContact.set(contact, e);
    }
    let created = 0;
    for (const e of byContact.values()) {
      const row = await db.one(
        `INSERT INTO beneficiaries (merchant_id, customer_ref, name, contact, orders_count, total_spent, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (merchant_id, contact) WHERE contact IS NOT NULL
         DO UPDATE SET orders_count=EXCLUDED.orders_count, total_spent=EXCLUDED.total_spent, name=EXCLUDED.name
         RETURNING (xmax = 0) AS inserted`,
        [mid, e.ref, e.name, e.contact, e.count, e.spent, e.currency],
      );
      if (row?.inserted) created += 1;
    }
    res.json({ created, beneficiaries: byContact.size });
  } catch (err) {
    res.status(502).json({ error: "sync_failed", message: err?.message });
  }
});

app.get("/api/beneficiaries", core.requireSession, async (req, res) => {
  const rows = await db.q(
    `SELECT b.*,
            (SELECT count(*) FROM requests r WHERE r.beneficiary_id=b.id AND r.status IN ('open','pledged')) AS open_requests
       FROM beneficiaries b WHERE b.merchant_id=$1 ORDER BY b.total_spent DESC LIMIT 300`,
    [req.session.merchantId],
  );
  res.json({ beneficiaries: rows });
});

app.get("/api/requests", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const status = (req.query.status || "").toString();
  const valid = ["open", "pledged", "funded", "cancelled"];
  let where = "r.merchant_id=$1";
  const params = [mid];
  if (valid.includes(status)) {
    where += " AND r.status=$2";
    params.push(status);
  }
  const rows = await db.q(
    `SELECT r.*, b.name AS beneficiary, b.contact AS beneficiary_contact
       FROM requests r JOIN beneficiaries b ON b.id=r.beneficiary_id
      WHERE ${where} ORDER BY r.created_at DESC LIMIT 300`,
    params,
  );
  res.json({ requests: rows.map((r) => ({ ...r, link: `${BASE}/sponsor/${r.token}` })) });
});

app.post("/api/requests", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const b = req.body || {};
  const benId = int(b.beneficiary_id, 0);
  const ben = await db.one("SELECT * FROM beneficiaries WHERE id=$1 AND merchant_id=$2", [benId, mid]);
  if (!ben) return res.status(404).json({ error: "beneficiary_not_found" });
  const amount = num(b.amount, 0);
  if (!amount) return res.status(400).json({ error: "amount_required" });
  const row = await db.one(
    "INSERT INTO requests (merchant_id, beneficiary_id, amount, currency, note, token) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
    [mid, benId, amount, ben.currency || "JMD", b.note ? String(b.note).slice(0, 300) : null, token()],
  );
  res.json({ request: { ...row, link: `${BASE}/sponsor/${row.token}` } });
});

app.post("/api/requests/:id/fund", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const id = int(req.params.id, 0);
  const r = await db.one("UPDATE requests SET status='funded', funded_at=now() WHERE id=$1 AND merchant_id=$2 AND status IN ('open','pledged') RETURNING *", [id, mid]);
  if (!r) return res.status(409).json({ error: "not_fundable" });
  res.json({ request: r });
});

app.post("/api/requests/:id/cancel", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const id = int(req.params.id, 0);
  const r = await db.one("UPDATE requests SET status='cancelled' WHERE id=$1 AND merchant_id=$2 AND status IN ('open','pledged') RETURNING id", [id, mid]);
  if (!r) return res.status(409).json({ error: "not_cancellable" });
  res.json({ ok: true });
});

// ---- public sponsor page (no session) -----------------------------------
function page(body) {
  return `<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1">
  <title>Sponsor a payment</title><style>
  body{font:16px/1.5 system-ui,sans-serif;background:#fbf6f9;margin:0;color:#241823;display:flex;min-height:100vh;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #f0e3ec;border-radius:18px;padding:30px;max-width:460px;width:92%;box-shadow:0 8px 30px rgba(40,20,40,.07)}
  h1{font-size:21px;margin:0 0 4px}.muted{color:#8a7682;font-size:14px;margin:0 0 18px}
  .amt{font-size:34px;font-weight:700;color:#be185d;margin:6px 0 2px}
  label{display:block;font-size:13px;font-weight:600;margin:14px 0 4px}
  input{width:100%;box-sizing:border-box;border:1px solid #ecdce6;border-radius:11px;padding:11px;font:inherit}
  button{margin-top:18px;width:100%;background:#be185d;color:#fff;border:0;border-radius:11px;padding:13px;font:600 16px system-ui;cursor:pointer}
  .row{display:flex;justify-content:space-between;align-items:baseline;border-top:1px solid #f0e3ec;margin-top:16px;padding-top:14px;font-size:14px;color:#8a7682}
  </style></head><body><div class=card>${body}</div></body></html>`;
}

app.get("/sponsor/:token", async (req, res) => {
  const r = await db.one(
    "SELECT r.*, b.name AS beneficiary FROM requests r JOIN beneficiaries b ON b.id=r.beneficiary_id WHERE r.token=$1",
    [req.params.token],
  );
  if (!r) return res.status(404).send(page("<h1>Link not found</h1><p class=muted>This sponsorship link is invalid.</p>"));
  if (r.status === "funded") return res.send(page(`<h1>Already covered 💛</h1><p class=muted>This payment for ${esc(r.beneficiary)} has been fully funded. Thank you!</p>`));
  if (r.status === "cancelled") return res.send(page("<h1>No longer needed</h1><p class=muted>This request has been cancelled.</p>"));
  const pledged = r.status === "pledged";
  res.send(page(`
    <h1>${pledged ? "Pledge received" : "Sponsor a payment"}</h1>
    <p class=muted>${pledged ? `${esc(r.sponsor_name || "A sponsor")} has pledged to cover this. You can still confirm your details below.` : `Help cover an order for <strong>${esc(r.beneficiary)}</strong>.`}</p>
    <div class=amt>${esc(money(r.amount, r.currency))}</div>
    ${r.note ? `<p class=muted>${esc(r.note)}</p>` : ""}
    <form method=post action="/sponsor/${esc(req.params.token)}">
      <label>Your name</label>
      <input name=sponsor_name required value="${esc(r.sponsor_name || "")}" placeholder="e.g. Aunt Marcia">
      <label>Your email or phone</label>
      <input name=sponsor_contact value="${esc(r.sponsor_contact || "")}" placeholder="So the store can reach you">
      <button type=submit>Continue to payment</button>
    </form>
    <div class=row><span>Secure checkout by</span><span>Inkress</span></div>`));
});

app.post("/sponsor/:token", async (req, res) => {
  const r = await db.one("SELECT r.*, b.name AS beneficiary FROM requests r JOIN beneficiaries b ON b.id=r.beneficiary_id WHERE r.token=$1", [req.params.token]);
  if (!r) return res.status(404).send(page("<h1>Link not found</h1>"));
  if (r.status === "funded" || r.status === "cancelled") return res.send(page("<h1>Thank you</h1><p class=muted>This request is already closed.</p>"));
  const name = String(req.body?.sponsor_name || "").slice(0, 120).trim();
  const contact = String(req.body?.sponsor_contact || "").slice(0, 120).trim() || null;
  if (!name) return res.status(400).send(page("<h1>Name needed</h1><p class=muted>Please go back and enter your name.</p>"));
  await db.run("UPDATE requests SET status='pledged', sponsor_name=$2, sponsor_contact=$3, pledged_at=now() WHERE id=$1", [r.id, name, contact]);
  // Send the sponsor to a REAL Inkress hosted checkout so they actually pay —
  // the order lands in the merchant's account. Needs only the merchant's public
  // username (captured on merchant_meta when they open the app).
  const meta = await db.one("SELECT username FROM merchant_meta WHERE merchant_id=$1", [r.merchant_id]);
  if (meta?.username) {
    const orderData = {
      total: Number(r.amount),
      currency_code: r.currency || "JMD",
      title: `Sponsorship for ${r.beneficiary}`,
      reference_id: `pob-${r.token}`,
      customer: { first_name: name, ...(contact && contact.includes("@") ? { email: contact } : contact ? { phone: contact } : {}) },
    };
    const orderToken = Buffer.from(JSON.stringify(orderData), "utf8").toString("base64");
    return res.redirect(`${CHECKOUT_BASE}/merchants/${encodeURIComponent(meta.username)}/order?order_token=${orderToken}`);
  }
  res.send(page(`<h1>Thank you, ${esc(name)} 💛</h1><p class=muted>Your pledge to cover ${esc(money(r.amount, r.currency))} has been recorded. The store will be in touch to complete it.</p>`));
});

app.listen(PORT, HOST, () => console.log(`[pay-on-behalf] listening on ${HOST}:${PORT}`));
