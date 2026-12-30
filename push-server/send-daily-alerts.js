'use strict';
/**
 * Novas Agro — প্রতিদিন সকাল ৯টার পুশ অ্যালার্ট
 * GitHub Actions থেকে চলে (ফ্রি, পাবলিক রিপো)। Cloud Functions নয় — Spark (ফ্রি) প্ল্যানেই চলে।
 *
 * কাজ: Firebase Realtime DB পড়ে অ্যাপের ভেতরের নোটিফিকেশন নিয়মগুলোই প্রয়োগ করে
 * (বাকি ৳১০,০০০-এর বেশি, ৭ দিন কালেকশন নেই, স্টক কম/শেষ, ডেলিভারি বাকি,
 * সাপ্লায়ার দেনা বেশি, ড্যামেজ বাকি) — তারপর fcmTokens-এ জমা থাকা প্রতিটি
 * ডিভাইসে FCM দিয়ে একটা সারাংশ মেসেজ পাঠায়। অ্যাডমিন পায় পুরো ব্যবসার
 * অ্যালার্ট, SR পায় সব পার্টির বাকি ও কালেকশন অ্যালার্ট; ডেলিভারি শুধু নিজেরটা,
 * সাপ্লায়ার/ড্যামেজ শুধু অ্যাডমিনের।
 *
 * চালানো: FIREBASE_SERVICE_ACCOUNT (service-account JSON, GitHub Secret)
 *        + FIREBASE_DATABASE_URL env দিয়ে `node send-daily-alerts.js`
 */
const DATABASE_URL = process.env.FIREBASE_DATABASE_URL ||
  'https://novas-agro-default-rtdb.asia-southeast1.firebasedatabase.app';

// অ্যাপের (admin/SR) computeAlerts()-এর নিয়ম — হুবহু একই সংখ্যা।
const DUE_LIMIT = 10000;            // টাকা: পার্টির বাকি এর বেশি হলে অ্যালার্ট
const NO_COLLECT_DAYS = 7;          // দিন: এতদিন কালেকশন না দিলে অ্যালার্ট
const LOW_STOCK = 5;                // পিস: স্টক এত বা এর কম হলে অ্যালার্ট
const STOCK_LOOKBACK_DAYS = 30;     // দিন: এই সময়ে বিক্রি হয়েছে এমন পণ্যের স্টকই দেখা হবে
const SUPPLIER_DUE_LIMIT = 10000;   // টাকা: সাপ্লায়ারকে দেনা এর বেশি হলে অ্যালার্ট (শুধু অ্যাডমিন)
const DELIVERY_MIN_DAYS = 1;        // দিন: ডেলিভারি এতদিন বাকি থাকলে অ্যালার্ট
const DAY_MS = 86400000;
const INVALID_TOKEN_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
]);

function num(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
function toDate(v) { const d = new Date(v); return isNaN(d.getTime()) ? null : d; }
function toArray(obj) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj).map((k) => {
    const v = obj[k];
    if (v && typeof v === 'object') return Object.assign({}, v, { key: k });
    return { key: k, value: v };
  });
}
function fmtMoney(n) { return '৳' + Math.round(num(n)).toLocaleString('en-US'); }

/** ঢাকার আজকের তারিখ YYYY-MM-DD (ঢাকা UTC+6, DST নেই)। */
function dhakaToday(now) {
  const d = new Date((now ? now.getTime() : Date.now()) + 6 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/** অ্যাপের calculatePartyDue() — approvedSales + transactions। */
function calcPartyDue(db, party) {
  let due = num(party.previousDue);
  (db.approvedSales || []).forEach((s) => {
    if ((s.customerName === party.name || s.partyId === party.id) && !s.isVoided) {
      due += num(s.total) - num(s.paid);
    }
  });
  (db.transactions || []).forEach((t) => {
    if (t.partyId !== party.id || t.isVoided) return;
    if (t.type === 'sales') due += (t.due !== undefined && t.due !== null) ? num(t.due) : (num(t.total) - num(t.paid));
    else if (t.type === 'due_collect' || t.type === 'cash_in' || t.type === 'goods_settlement') due -= num(t.amount);
    else if (t.type === 'sales_return') due -= (num(t.total) - num(t.paid));
  });
  return due;
}

/** অ্যাপের calculateSupplierDue()। */
function calcSupplierDue(db, supplierId) {
  const sup = (db.suppliers || []).find((s) => s.id === supplierId);
  let due = num(sup && sup.previousDue);
  (db.transactions || []).forEach((t) => {
    if (t.supplierId !== supplierId || t.isVoided) return;
    if (t.type === 'purchase') due += num(t.total) - num(t.paid);
    else if (t.type === 'due_pay' || t.type === 'cash_out') due -= num(t.amount);
    else if (t.type === 'purchase_return') due -= num(t.total) - num(t.paid);
    else if (t.type === 'shortage' && t.status === 'adjusted') due -= num(t.total);
  });
  return due;
}

/** অ্যাপের lastPayInfo()। */
function lastPayInfo(db, partyId) {
  let lastPay = null, lastSale = null;
  (db.transactions || []).forEach((t) => {
    if (t.partyId !== partyId || t.isVoided) return;
    const d = toDate(t.date); if (!d) return;
    if (t.type === 'sales') {
      if (!lastSale || d > lastSale) lastSale = d;
      if (num(t.paid) > 0 && (!lastPay || d > lastPay)) lastPay = d;
    } else if (t.type === 'cash_in' || t.type === 'due_collect' || t.type === 'goods_settlement') {
      if (num(t.amount || t.paid) > 0 && (!lastPay || d > lastPay)) lastPay = d;
    }
  });
  return { lastPay, lastSale };
}

/** অ্যাপের productStock() — batches-এর qty যোগফল। */
function productStock(db, pid) {
  return (db.batches || []).filter((b) => b.productId === pid)
    .reduce((a, b) => a + num(b.qty), 0);
}

/** অ্যাপের soldInLastDays() — গত N দিনে বিক্রি হয়েছে এমন productId-গুলো। */
function soldInLastDays(db, days, now) {
  const out = {};
  const ms = days * DAY_MS;
  (db.transactions || []).forEach((t) => {
    if (t.type !== 'sales' || t.isVoided) return;
    const d = toDate(t.date); if (!d) return;
    if ((now - d) > ms) return;
    (t.items || []).forEach((it) => { if (it.productId) out[it.productId] = 1; });
    if (t.productId) out[t.productId] = 1;
  });
  return out;
}

/** অ্যাপের isMyTxn() — লেনদেনটা এই SR-এর কি না। */
function isMyTxn(t, sr) {
  if (!sr) return true;
  return (t.srId === sr.id || t.srPhone === sr.phone || t.createdBy === sr.phone);
}

/** অ্যাপের isMyParty() — পার্টিটা এই SR-এর কি না। */
function isMyParty(db, party, sr) {
  if (!sr) return true;
  const txns = db.transactions || [];
  for (let i = 0; i < txns.length; i++) {
    const t = txns[i];
    if (t.partyId === party.id && (t.srId === sr.id || t.srPhone === sr.phone || t.createdBy === sr.phone)) return true;
  }
  const ap = db.approvedSales || [];
  for (let j = 0; j < ap.length; j++) {
    const s = ap[j];
    if ((s.partyId === party.id || s.customerName === party.name) &&
        (s.srId === sr.id || s.srPhone === sr.phone || s.createdBy === sr.phone)) return true;
  }
  return false;
}

/**
 * অ্যাপের computeAlerts()-এর হুবহু প্রতিরূপ — শুধু সংখ্যা (count/total) ফেরত দেয়।
 * opts: { isSR: boolean, sr: {id, phone} | null, now: Date }
 */
function computeAlertsForBusiness(db, opts) {
  const now = (opts && opts.now) || new Date();
  const isSR = !!(opts && opts.isSR);
  const sr = (opts && opts.sr) || null;
  const counts = { due: 0, dueTotal: 0, nocoll: 0, delivery: 0, stock: 0, supplier: 0, supplierTotal: 0, damage: 0, shortage: 0 };

  (db.parties || []).forEach((p) => {
    // SR-ও সব পার্টির বাকি পায় (isMyParty গার্ড নেই) — ডেলিভারি শুধু নিজেরটা।
    const due = calcPartyDue(db, p);
    if (!(due > 0)) return; // বাকি না থাকলে কোনো অ্যালার্ট না
    if (due > DUE_LIMIT) { counts.due++; counts.dueTotal += due; }
    const info = lastPayInfo(db, p.id);
    const ref = info.lastPay || info.lastSale;
    if (ref) {
      const days = Math.floor((now - ref) / DAY_MS);
      if (days >= NO_COLLECT_DAYS) counts.nocoll++;
    }
  });

  (db.transactions || []).forEach((t) => {
    if (t.type !== 'sales' || t.isVoided) return;
    if ((t.deliveryStatus || 'delivered') !== 'pending') return;
    if (!isMyTxn(t, isSR ? sr : null)) return;
    const d = toDate(t.date); if (!d) return;
    const days = Math.floor((now - d) / DAY_MS);
    if (days < DELIVERY_MIN_DAYS) return;
    counts.delivery++;
  });

  const sold = soldInLastDays(db, STOCK_LOOKBACK_DAYS, now);
  (db.products || []).forEach((prod) => {
    if (!sold[prod.id]) return;
    if (productStock(db, prod.id) > LOW_STOCK) return;
    counts.stock++;
  });

  if (!isSR) {
    (db.suppliers || []).forEach((s) => {
      const due = calcSupplierDue(db, s.id);
      if (due > SUPPLIER_DUE_LIMIT) { counts.supplier++; counts.supplierTotal += due; }
    });
    (db.transactions || []).forEach((t) => {
      if (t.type !== 'damage' || t.isVoided || t.settled) return;
      counts.damage++;
    });
    (db.transactions || []).forEach((t) => {
      if (t.type !== 'shortage' || t.isVoided || t.status !== 'pending') return;
      counts.shortage++;
    });
  }

  counts.total = counts.due + counts.nocoll + counts.delivery + counts.stock + counts.supplier + counts.damage + counts.shortage;
  return counts;
}

/** সংখ্যা থেকে এক লাইনের বাংলা সারাংশ বানায়; কোনো অ্যালার্ট না থাকলে null। */
function buildMessage(counts) {
  if (!counts || !counts.total) return null;
  const parts = [];
  if (counts.due > 0) parts.push('বাকি ' + fmtMoney(counts.dueTotal) + ' (' + counts.due + ' জন)');
  if (counts.nocoll > 0) parts.push(counts.nocoll + ' জনের ৭ দিন কালেকশন নেই');
  if (counts.delivery > 0) parts.push('ডেলিভারি বাকি ' + counts.delivery + 'টি');
  if (counts.stock > 0) parts.push('স্টক কম/শেষ ' + counts.stock + 'টি পণ্য');
  if (counts.supplier > 0) parts.push('সাপ্লায়ার দেনা ' + fmtMoney(counts.supplierTotal) + ' (' + counts.supplier + ' জন)');
  if (counts.damage > 0) parts.push('ড্যামেজ বাকি ' + counts.damage + 'টি');
  if (counts.shortage > 0) parts.push('কম পাওয়া বাকি ' + counts.shortage + 'টি');
  if (parts.length === 0) return null;
  return {
    title: 'Novas Agro — আজকের সতর্কতা',
    body: parts.join(' • '),
  };
}

const BUSINESS_COLLECTIONS = ['products', 'batches', 'srs', 'parties', 'suppliers', 'transactions', 'partyRequests', 'pendingSales', 'approvedSales', 'deliveries', 'activityLogs', 'srTargets'];

function buildBusinessDb(root, bid) {
  const src = (bid === 'root') ? root : ((root.businesses || {})[bid] || {});
  const db = {};
  BUSINESS_COLLECTIONS.forEach((c) => { db[c] = toArray(src[c]); });
  return db;
}

/** মূল কাজ — fake/real যেকোনো admin SDK দিয়ে চালানো যায় (পরীক্ষার জন্য)। */
async function runWithAdmin(admin, opts) {
  const now = (opts && opts.now) || new Date();
  const today = dhakaToday(now);
  const db = admin.database();
  const messaging = admin.messaging();
  const rootSnap = await db.ref('/').once('value');
  const root = rootSnap.val() || {};

  const bids = [];
  if (root.businesses && typeof root.businesses === 'object') {
    Object.keys(root.businesses).forEach((b) => bids.push(b));
  }
  // পুরনো (root) ব্যবসা: পার্টি/লেনদেন সরাসরি টপ-লেভেলে থাকলে
  if (root.parties || root.transactions) bids.push('root');

  const tokensRoot = root.fcmTokens || {};
  const sentRoot = root.pushSent || {};
  let sentTotal = 0, businessCount = 0, skipped = 0;

  for (const bid of bids) {
    if (sentRoot[bid] && sentRoot[bid][today]) {
      console.log('[' + bid + '] আজকের পুশ ইতিমধ্যে পাঠানো হয়েছে (' + today + ') — বাদ দেওয়া হলো।');
      skipped++;
      continue;
    }
    businessCount++;
    const bdb = buildBusinessDb(root, bid);
    const tokens = tokensRoot[bid] || {};
    const uids = Object.keys(tokens);
    let sentThisBusiness = 0;
    for (const uid of uids) {
      const rec = tokens[uid] || {};
      if (!rec.token) continue;
      const isSR = rec.role === 'sr';
      let sr = null;
      if (isSR) {
        sr = { id: rec.srId || '', phone: rec.phone || '' };
        if (!sr.id && !sr.phone) {
          // ফলব্যাক: srAuth ম্যাপিং থেকে srId, তারপর srs থেকে ফোন নম্বর
          const m = (root.srAuth || {})[uid];
          if (m && m.srId) {
            sr.id = m.srId;
            const rec2 = (bdb.srs || []).find((x) => x.id === m.srId);
            if (rec2) sr.phone = rec2.phone || '';
          }
        }
        if (!sr.id && !sr.phone) { console.log('[' + bid + '] SR টোকেনের পরিচয় পাওয়া যায়নি (uid=' + uid + ') — বাদ।'); continue; }
        const srExists = (bdb.srs || []).some((x) => (sr.id && x.id === sr.id) || (sr.phone && x.phone === sr.phone));
        if (!srExists) { console.log('[' + bid + '] SR আর নেই (ডিলিট করা) — নোটিফিকেশন পাঠানো হলো না, টোকেন মুছে ফেলা হলো (uid=' + uid + ')'); try { await db.ref('fcmTokens/' + bid + '/' + uid).remove(); } catch (e) {} continue; }
      }
      let counts;
      try { counts = computeAlertsForBusiness(bdb, { isSR, sr, now }); }
      catch (e) { console.log('[' + bid + '] অ্যালার্ট হিসাব করতে সমস্যা: ' + e.message); continue; }
      const msg = buildMessage(counts);
      if (!msg) continue; // এই প্রাপকের জন্য কোনো অ্যালার্ট নেই
      try {
        await messaging.send({
          token: rec.token,
          notification: { title: msg.title, body: msg.body },
          data: { type: 'daily_alerts' },
        });
        sentThisBusiness++;
        console.log('[' + bid + '] পাঠানো হয়েছে (' + (isSR ? 'SR' : 'অ্যাডমিন') + '): ' + msg.body);
      } catch (e) {
        if (e && INVALID_TOKEN_CODES.has(e.code)) {
          console.log('[' + bid + '] মেয়াদোত্তীর্ণ টোকেন মুছে ফেলা হলো (uid=' + uid + ')');
          try { await db.ref('fcmTokens/' + bid + '/' + uid).remove(); } catch (e2) {}
        } else {
          console.log('[' + bid + '] পাঠাতে ব্যর্থ (uid=' + uid + '): ' + (e && e.message ? e.message : e));
        }
      }
    }
    if (sentThisBusiness > 0) {
      try {
        await db.ref('pushSent/' + bid + '/' + today).set({ sentAt: new Date().toISOString(), sent: sentThisBusiness });
      } catch (e) { console.log('[' + bid + '] চিহ্ন লিখতে সমস্যা: ' + e.message); }
      sentTotal += sentThisBusiness;
    } else {
      console.log('[' + bid + '] আজ পাঠানোর মতো কোনো অ্যালার্ট নেই।');
    }
  }

  const summary = { businesses: businessCount, skipped, sent: sentTotal, date: today };
  console.log('সারাংশ: ব্যবসা ' + businessCount + 'টি, বাদ ' + skipped + 'টি, পাঠানো ' + sentTotal + 'টি (' + today + ')');
  return summary;
}

async function main() {
  const svcJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!svcJson) {
    console.error('FIREBASE_SERVICE_ACCOUNT env পাওয়া যায়নি — GitHub Secret-এ service-account JSON বসাতে হবে।');
    process.exit(1);
  }
  let svc;
  try { svc = JSON.parse(svcJson); }
  catch (e) { console.error('FIREBASE_SERVICE_ACCOUNT সঠিক JSON নয়।'); process.exit(1); }
  const admin = require('firebase-admin'); // শুধু এখানে লোড হয় (পরীক্ষায় দরকার নেই)
  if (admin.apps.length === 0) {
    admin.initializeApp({
      credential: admin.credential.cert(svc),
      databaseURL: DATABASE_URL,
    });
  }
  try {
    await runWithAdmin(admin);
    process.exit(0);
  } catch (e) {
    console.error('ব্যর্থ: ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
}

if (require.main === module) { main(); }

module.exports = {
  computeAlertsForBusiness, buildMessage, dhakaToday, runWithAdmin,
  calcPartyDue, calcSupplierDue, lastPayInfo, productStock, soldInLastDays,
  isMyParty, isMyTxn, toArray, buildBusinessDb,
  DUE_LIMIT, NO_COLLECT_DAYS, LOW_STOCK, STOCK_LOOKBACK_DAYS, SUPPLIER_DUE_LIMIT, DELIVERY_MIN_DAYS,
};
