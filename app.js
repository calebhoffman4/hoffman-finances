"use strict";
/* Hoffman Finances — plain vanilla JS.
   Reads and writes the "Hoffman Family Finances" Google Sheet directly from
   the browser using the signed-in user's own Google access token. */

const CONFIG = window.FINANCE_CONFIG || {};
const SHEET_ID = CONFIG.spreadsheetId;
const SCOPE = "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email";
const API_BASE = "https://sheets.googleapis.com/v4/spreadsheets/" + SHEET_ID;

/* The 18 assignable categories (Needs-a-category picker / Move picker). */
const PICKER_CATEGORIES = [
  "Groceries", "Gas", "Eating Out/Fun", "Misc", "Penny", "Subscriptions",
  "Home Items", "Vacation", "Christmas", "Tithe", "SDGE", "Trash",
  "Car Insurance", "Life Insurance", "School Payment", "Phone Bill",
  "Emma's Gymnastics", "Grove Reimbursable"
];
/* Pace-bar section of the Budget view. */
const PACE_CATEGORIES = [
  "Tithe", "Groceries", "Gas", "Eating Out/Fun", "Misc", "Penny",
  "Subscriptions", "Home Items", "Vacation", "Christmas", "Uncategorized"
];
/* Monthly-bills checkbox section of the Budget view. */
const BILL_CATEGORIES = [
  "SDGE", "Trash", "Mortgage (rental property)", "Car Insurance",
  "Life Insurance", "School Payment", "Roth IRA", "Trailer Payment",
  "Savings", "Phone Bill", "Car Payment", "Emma's Gymnastics"
];
const RENT_OFFSET_NAME = "Rent from tenants (offsets mortgage)";
const NEEDS_CUTOFF = "2026-12-01"; // December 2026 is the system's first month.

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"
];
const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

/* ---------------- state ---------------- */
let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;
let userEmail = "";
let firstSignIn = true;

const state = {
  dashboard: [],   // rows of the Dashboard tab
  budget: [],      // rows of the Budget tab (A1:H61 working area)
  budgetCats: {},  // name -> {budget, spent, pace}
  monthLabel: "",  // e.g. "December 2026"
  monthKey: "",    // e.g. "2026-12"
  cards: [],       // parsed open cards
  closedCards: [], // {name, holder, bank, status}
  totalOwedCards: 0,
  transactions: [],// parsed transaction rows (with sheet row numbers)
  reportRows: [],  // Budget archive grid rows 65+
  expandedCats: {} // category -> true when its purchases dropdown is open
};

/* ---------------- small helpers ---------------- */
function $(id) { return document.getElementById(id); }

function showScreen(id) {
  ["setup-screen", "signin-screen", "access-screen", "loading-screen", "app-screen"]
    .forEach(function (s) { $(s).classList.toggle("hidden", s !== id); });
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* Parse a formatted money cell: "$1,187.08", "-$2,400.00", "$0", "—", "".
   Returns null when there is no usable number. */
function parseMoney(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === "" || s === "—" || s === "-") return null;
  const neg = s.indexOf("-") !== -1 || /^\(.*\)$/.test(s);
  const num = parseFloat(s.replace(/[^0-9.]/g, ""));
  if (isNaN(num)) return null;
  return neg ? -num : num;
}

/* Parse a percent cell like "19%" -> 19. */
function parsePercent(v) {
  const n = parseMoney(v);
  return n == null ? 0 : n;
}

/* Parse a plain-number cell (Transactions amounts). */
function parseAmount(v) {
  if (v == null) return 0;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ""));
  return isNaN(n) ? 0 : n;
}

function fmtMoney(n) {
  if (n == null || isNaN(n)) return "—";
  const neg = n < 0;
  const abs = Math.abs(n);
  const s = abs.toLocaleString("en-US", {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  });
  return (neg ? "-$" : "$") + s;
}

/* Whole-dollar money for the dashboard's big figures: "$18,263". */
function fmtMoney0(n) {
  if (n == null || isNaN(n)) return "—";
  const neg = n < 0;
  const s = Math.abs(Math.round(n)).toLocaleString("en-US");
  return (neg ? "-$" : "$") + s;
}

/* "2026-12-04" -> "Dec 4". Falls back to the raw string. */
function fmtDate(iso) {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso).trim());
  if (!m) return String(iso);
  return MONTH_SHORT[parseInt(m[2], 10) - 1] + " " + parseInt(m[3], 10);
}

/* Credit Cards "next fee" cell: normally a date or "—", but the sheet can
   hand back an Excel serial rendered as money ("$46,447.00"). A parsed value
   between 20000 and 80000 is a serial: days since 1899-12-30. */
function fmtFeeDate(v) {
  if (v == null) return "";
  const s = String(v).trim();
  if (s === "" || s === "—") return "";
  const n = parseMoney(s);
  if (n != null && n > 20000 && n < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000);
    return MONTH_SHORT[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear();
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s.slice(0, 10) + "T12:00:00");
    return MONTH_SHORT[d.getMonth()] + " " + d.getDate() + ", " + d.getFullYear();
  }
  return s;
}

function fmtDueDate(v) {
  if (!v) return "—";
  const s = String(v).trim();
  if (s === "" || s === "—") return "—";
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return fmtDate(s);
  return s;
}

/* "Marriott Bonvoy 3726" -> "Cara's Marriott card" style short labels. */
function accountLabel(account) {
  const a = String(account || "");
  if (a.indexOf("3726") !== -1) return "Cara's Marriott card";
  if (a.indexOf("4818") !== -1) return "Caleb's Marriott card";
  if (a.indexOf("7454") !== -1) return "Alaska card";
  if (a.indexOf("7066") !== -1) return "Hawaiian card";
  if (a.indexOf("1007") !== -1) return "Hilton Amex";
  if (a.indexOf("5604") !== -1) return "Savings";
  if (a.indexOf("8245") !== -1 || /checking/i.test(a)) return "Checking";
  if (/credit card/i.test(a)) return "Credit card";
  return a;
}

function cell(rows, r, c) {
  // r, c are 0-based; missing cells read as "".
  if (!rows || !rows[r] || rows[r][c] == null) return "";
  return String(rows[r][c]);
}

/* ---------------- auth ---------------- */
function isPlaceholderClientId() {
  return !CONFIG.clientId ||
    CONFIG.clientId === "PASTE_GOOGLE_OAUTH_CLIENT_ID" ||
    CONFIG.clientId.trim() === "";
}

/* The token is kept in localStorage so reopening the home-screen app
   doesn't demand a fresh sign-in while the token is still good
   (Google caps these tokens at about an hour). */
const TOKEN_KEY = "hf_access_token";
const TOKEN_EXP_KEY = "hf_token_expires";
const EMAIL_KEY = "hf_user_email";

function persistToken() {
  try {
    localStorage.setItem(TOKEN_KEY, accessToken || "");
    localStorage.setItem(TOKEN_EXP_KEY, String(tokenExpiresAt || 0));
    if (userEmail) localStorage.setItem(EMAIL_KEY, userEmail);
  } catch (e) { /* storage unavailable; sign-in just won't persist */ }
}

function clearStoredToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_EXP_KEY);
    localStorage.removeItem(EMAIL_KEY);
  } catch (e) { /* ignore */ }
}

function restoreStoredToken() {
  try {
    const tok = localStorage.getItem(TOKEN_KEY);
    const exp = parseInt(localStorage.getItem(TOKEN_EXP_KEY) || "0", 10);
    if (tok && exp && Date.now() < exp - 60000) {
      accessToken = tok;
      tokenExpiresAt = exp;
      userEmail = localStorage.getItem(EMAIL_KEY) || "";
      firstSignIn = false;
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

function requestToken(promptMode) {
  return new Promise(function (resolve, reject) {
    if (!tokenClient) { reject(new Error("Sign-in is not ready yet.")); return; }
    tokenClient.callback = function (resp) {
      if (resp && resp.access_token) {
        accessToken = resp.access_token;
        tokenExpiresAt = Date.now() + (resp.expires_in ? resp.expires_in * 1000 : 3600000);
        persistToken();
        resolve(accessToken);
      } else {
        reject(new Error((resp && resp.error) || "Sign-in was cancelled."));
      }
    };
    tokenClient.requestAccessToken({ prompt: promptMode || "" });
  });
}

async function ensureToken() {
  if (accessToken && Date.now() < tokenExpiresAt - 60000) return accessToken;
  // Silent refresh once signed in; consent prompt the very first time.
  return requestToken(firstSignIn ? "consent" : "");
}

async function fetchUserEmail() {
  try {
    const resp = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: "Bearer " + accessToken }
    });
    if (resp.ok) {
      const info = await resp.json();
      userEmail = info.email || "";
      persistToken();
    }
  } catch (e) { /* email display is best-effort */ }
  renderAuthArea();
}

function renderAuthArea() {
  const area = $("auth-area");
  if (accessToken) {
    area.innerHTML =
      (userEmail ? '<span class="user-email">' + esc(userEmail) + "</span>" : "") +
      '<button id="signout-btn" class="btn btn-small">Sign out</button>';
    $("signout-btn").addEventListener("click", signOut);
  } else {
    area.innerHTML = "";
  }
}

function signOut() {
  if (accessToken && window.google && google.accounts && google.accounts.oauth2) {
    google.accounts.oauth2.revoke(accessToken, function () {});
  }
  accessToken = null;
  tokenExpiresAt = 0;
  userEmail = "";
  firstSignIn = true;
  clearStoredToken();
  renderAuthArea();
  showScreen("signin-screen");
}

/* ---------------- Sheets API ---------------- */
async function apiFetch(url, options, retried) {
  const tok = await ensureToken();
  const opts = Object.assign({}, options || {}, {
    headers: Object.assign({}, (options && options.headers) || {}, {
      Authorization: "Bearer " + tok
    })
  });
  const resp = await fetch(url, opts);
  if (resp.status === 401 && !retried) {
    // Token expired or was revoked: get a fresh one silently and retry once.
    accessToken = null;
    tokenExpiresAt = 0;
    clearStoredToken();
    await requestToken("");
    return apiFetch(url, options, true);
  }
  return resp;
}

function valuesUrl(range) {
  return API_BASE + "/values/" + encodeURIComponent(range);
}

async function getValues(range) {
  const resp = await apiFetch(valuesUrl(range));
  if (resp.status === 403) {
    const err = new Error("access-denied");
    err.code = 403;
    throw err;
  }
  if (!resp.ok) throw new Error("Sheets read failed (" + resp.status + ") for " + range);
  const data = await resp.json();
  return data.values || [];
}

async function putValues(range, values) {
  const resp = await apiFetch(valuesUrl(range) + "?valueInputOption=RAW", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ range: range, majorDimension: "ROWS", values: values })
  });
  if (resp.status === 403) {
    const err = new Error("access-denied");
    err.code = 403;
    throw err;
  }
  if (!resp.ok) throw new Error("Sheets write failed (" + resp.status + ") for " + range);
  return resp.json();
}

/* ---------------- data loading ---------------- */
async function loadAll() {
  const results = await Promise.all([
    getValues("Dashboard!A1:D60"),
    getValues("Budget!A1:H61"),
    getValues("Budget!A65:X90"),
    getValues("Credit Cards!A1:L40"),
    getValues("Transactions!A1:H3000")
  ]);
  state.dashboard = results[0];
  state.budget = results[1];
  state.reportRows = results[2];
  parseBudget();
  parseCards(results[3]);
  parseTransactions(results[4]);
}

function parseBudget() {
  const rows = state.budget;
  // Month from the A1 title, e.g. "💰 Monthly Budget — December 2026".
  const title = cell(rows, 0, 0);
  let monthIdx = -1, year = 0;
  for (let i = 0; i < MONTH_NAMES.length; i++) {
    const idx = title.indexOf(MONTH_NAMES[i]);
    if (idx !== -1) {
      monthIdx = i;
      const ym = /(\d{4})/.exec(title.slice(idx));
      year = ym ? parseInt(ym[1], 10) : new Date().getFullYear();
      break;
    }
  }
  if (monthIdx === -1) {
    const now = new Date();
    monthIdx = now.getMonth();
    year = now.getFullYear();
  }
  state.monthLabel = MONTH_NAMES[monthIdx] + " " + year;
  state.monthKey = year + "-" + String(monthIdx + 1).padStart(2, "0");

  // Category rows 9–32 (0-based 8..31): A name, B budget, C spent, F pace.
  state.budgetCats = {};
  for (let r = 8; r <= 31; r++) {
    const name = cell(rows, r, 0).trim();
    if (!name) continue;
    state.budgetCats[name] = {
      budget: parseMoney(cell(rows, r, 1)),
      spent: parseMoney(cell(rows, r, 2)) || 0,
      pace: parseMoney(cell(rows, r, 5))
    };
  }
}

function budgetFigure(rowIdx) {
  // 0-based row index into the Budget tab; returns column C as a number.
  return parseMoney(cell(state.budget, rowIdx, 2)) || 0;
}

function parseCards(rows) {
  state.cards = [];
  state.closedCards = [];
  state.totalOwedCards = parseMoney(cell(rows, 13, 4)) || 0; // row 14, col E
  for (let r = 5; r <= 12; r++) { // rows 6–13
    const name = cell(rows, r, 0).trim();
    if (!name) continue;
    state.cards.push({
      name: name,
      holder: cell(rows, r, 1).trim(),
      bank: cell(rows, r, 2).trim(),
      last4: cell(rows, r, 3).trim(),
      owed: parseMoney(cell(rows, r, 4)),
      statement: parseMoney(cell(rows, r, 5)),
      minDue: parseMoney(cell(rows, r, 6)),
      dueDate: cell(rows, r, 7).trim(),
      limit: parseMoney(cell(rows, r, 8)),
      yearlyFee: parseMoney(cell(rows, r, 9)),
      nextFeeRaw: cell(rows, r, 10),
      monthsUntilFee: cell(rows, r, 11).trim()
    });
  }
  for (let r = 17; r < rows.length; r++) { // closed cards start at row 18; row 17 is the Card/Whose/Bank/Status sub-header
    const name = cell(rows, r, 0).trim();
    if (!name) continue;
    if (name === "Card" && cell(rows, r, 1).trim() === "Whose") continue; // sub-header row, not a card
    state.closedCards.push({
      name: name,
      holder: cell(rows, r, 1).trim(),
      bank: cell(rows, r, 2).trim(),
      status: cell(rows, r, 3).trim()
    });
  }
}

function parseTransactions(rows) {
  state.transactions = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const date = String(r[0] || "").trim();
    if (!date) continue;
    state.transactions.push({
      row: i + 1, // sheet row number — the write key
      date: date,
      account: String(r[1] || "").trim(),
      name: String(r[2] || "").trim(),
      amount: parseAmount(r[3]),
      bankCategory: String(r[4] || "").trim(),
      category: String(r[5] || "").trim(),
      type: String(r[6] || "").trim(),
      tag: String(r[7] || "").trim()
    });
  }
}

/* Category spent recomputed from local transactions for the current month:
   Spending adds, Refunds subtract; Transfer/Income/Excluded never count
   toward a named category. Uncategorized also nets Income rows filed there. */
function computeCategorySpent() {
  const totals = {};
  state.transactions.forEach(function (t) {
    if (t.date.indexOf(state.monthKey) !== 0) return;
    const cat = t.category || "Uncategorized";
    if (t.type === "Spending") totals[cat] = (totals[cat] || 0) + t.amount;
    else if (t.type === "Refund") totals[cat] = (totals[cat] || 0) - Math.abs(t.amount); // refunds subtract
    else if (t.type === "Income" && cat === "Uncategorized") totals[cat] = (totals[cat] || 0) - t.amount;
  });
  return totals;
}

/* Effective spent for display: prefer the locally recomputed figure when the
   category has current-month transactions, else the Budget tab's column C
   (which covers transfer-driven lines like Savings / Roth IRA and the
   smoothed Trash line). */
function effectiveSpent(cat, totals) {
  const info = state.budgetCats[cat];
  const sheetSpent = info ? info.spent : 0;
  const hasTx = state.transactions.some(function (t) {
    return t.date.indexOf(state.monthKey) === 0 &&
      (t.category || "Uncategorized") === cat &&
      (t.type === "Spending" || t.type === "Refund");
  });
  if (hasTx && totals && totals[cat] != null) return totals[cat];
  return sheetSpent;
}

function currentMonthTx() {
  return state.transactions.filter(function (t) {
    return t.date.indexOf(state.monthKey) === 0;
  });
}

function categoryPurchases(cat) {
  return currentMonthTx().filter(function (t) {
    return t.category === cat && (t.type === "Spending" || t.type === "Refund");
  });
}

function needsCategoryItems() {
  return state.transactions.filter(function (t) {
    return t.date >= NEEDS_CUTOFF &&
      t.date.indexOf(state.monthKey) === 0 &&
      (t.category === "" || t.category === "Uncategorized") &&
      (t.type === "Spending" || t.type === "Refund" || t.type === "Income");
  });
}

/* ---------------- rendering: shared bits ---------------- */
function amountHtml(amount, isRefundRow) {
  if (amount < 0) {
    return '<span class="money-back">' + esc(fmtMoney(Math.abs(amount))) + " money back</span>";
  }
  return esc(fmtMoney(amount));
}

function renderAll() {
  renderDashboard();
  renderBudget();
  renderCards();
  renderReport();
}

/* ---------------- Dashboard view ---------------- */
const PIE_COLORS = ["#2f7d5b", "#8fc1a9", "#f2c572", "#e08e79", "#7aa5c4",
  "#a58fc4", "#d98cb3", "#94a187", "#c9b458"];
const PIE_OTHER = "#b9beb4";

function pieSlicePath(cx, cy, r, startAngle, endAngle) {
  const x1 = cx + r * Math.cos(startAngle), y1 = cy + r * Math.sin(startAngle);
  const x2 = cx + r * Math.cos(endAngle), y2 = cy + r * Math.sin(endAngle);
  const large = (endAngle - startAngle) > Math.PI ? 1 : 0;
  return "M" + cx + "," + cy + " L" + x1.toFixed(2) + "," + y1.toFixed(2) +
    " A" + r + "," + r + " 0 " + large + " 1 " + x2.toFixed(2) + "," + y2.toFixed(2) + " Z";
}

function pieChartSVG(entries) {
  const positive = entries.filter(e => e.spent > 0);
  const total = positive.reduce((s, e) => s + e.spent, 0);
  if (!(total > 0)) return "";
  const colorOf = e => e.cat === "Other" ? PIE_OTHER : PIE_COLORS[entries.indexOf(e) % PIE_COLORS.length];
  if (positive.length === 1) {
    return '<svg viewBox="0 0 200 200" role="img" aria-label="Spending pie chart">' +
      '<circle cx="100" cy="100" r="90" fill="' + colorOf(positive[0]) + '"/></svg>';
  }
  let angle = -Math.PI / 2;
  let paths = "";
  positive.forEach(e => {
    const sweep = (e.spent / total) * Math.PI * 2;
    paths += '<path d="' + pieSlicePath(100, 100, 90, angle, angle + sweep) +
      '" fill="' + colorOf(e) + '" style="stroke: var(--surface)" stroke-width="2"/>';
    angle += sweep;
  });
  return '<svg viewBox="0 0 200 200" role="img" aria-label="Spending pie chart">' + paths + "</svg>";
}

/* Score band wording for the header pill. */
function scoreBand(scoreNum) {
  if (scoreNum == null || isNaN(scoreNum)) return "";
  if (scoreNum >= 75) return "On Track";
  if (scoreNum >= 60) return "Holding Steady";
  return "Needs Attention";
}

/* Days remaining in the sheet's current month (state.monthKey, "YYYY-MM"). */
function daysLeftInMonth() {
  const m = /^(\d{4})-(\d{2})$/.exec(state.monthKey || "");
  if (!m) return 0;
  const y = parseInt(m[1], 10), mo = parseInt(m[2], 10);
  const daysIn = new Date(y, mo, 0).getDate();
  const now = new Date();
  if (now.getFullYear() === y && now.getMonth() + 1 === mo) return daysIn - now.getDate();
  if (y * 100 + mo > now.getFullYear() * 100 + (now.getMonth() + 1)) return daysIn;
  return 0;
}

/* Bar fill tone for a spent-vs-target ratio: accent at/under target,
   amber up to ~115%, red above. */
function ndTone(ratio) {
  if (ratio > 1.15) return " red";
  if (ratio > 1) return " amber";
  return "";
}

function renderDashboard() {
  const rows = state.dashboard;
  const subtitle = cell(rows, 1, 0);
  const score = cell(rows, 4, 0).trim();
  const scoreNum = parseMoney(score);
  const scoreNote = cell(rows, 7, 0);
  const flag = cell(rows, 31, 0).trim();

  const income = budgetFigure(4);        // Budget row 5: regular income
  const extra = budgetFigure(5);         // Budget row 6: extra money
  const totalSpent = budgetFigure(32);   // Budget row 33: total money out
  const totalBudgeted = parseMoney(cell(state.budget, 32, 1)); // Budget B33
  const groveTotal = parseMoney(cell(state.budget, 40, 2)) || 0; // Budget C41

  const monthName = (state.monthLabel || "").split(" ")[0];
  const band = scoreBand(scoreNum);
  const daysLeft = daysLeftInMonth();

  let html = '<div class="nd-wrap">';

  // 1. Header: month name + score pill.
  html += '<div class="nd-head"><span class="nd-month">' + esc(monthName) + "</span>" +
    '<span class="nd-pill">' + (score ? "Score " + esc(score) : "Score —") +
    (band ? " · " + esc(band) : "") + "</span></div>";
  if (scoreNote) html += '<div class="nd-note">' + esc(scoreNote) + "</div>";
  if (subtitle) html += '<div class="nd-note">' + esc(subtitle) + "</div>";

  // 2. Hero: Spending.
  const spendRatio = totalBudgeted > 0 ? totalSpent / totalBudgeted : 0;
  html += '<div class="nd-card">' +
    '<div class="nd-row"><span class="nd-ico">👛</span>' +
    '<span class="nd-pill gray">' + daysLeft + (daysLeft === 1 ? " day" : " days") + " left</span></div>" +
    '<div class="nd-lbl">Spending</div>' +
    '<div class="nd-big">' + esc(fmtMoney0(totalSpent)) + " <small>spent</small></div>" +
    '<div class="nd-bar"><i class="' + ndTone(spendRatio).trim() + '" style="width:' +
    Math.max(0, Math.min(100, spendRatio * 100)) + '%"></i></div>' +
    '<div class="nd-caps"><span><b>' + esc(fmtMoney0(totalSpent)) + "</b> spent</span><span>" +
    esc(fmtMoney0(totalBudgeted)) + " budgeted</span></div></div>";

  // Coming up items, rows 24–28 (0-based 23..27) — feeds the Bills card.
  const comingItems = [];
  for (let r = 23; r <= 27; r++) {
    const what = cell(rows, r, 0).trim();
    if (!what) continue;
    comingItems.push({
      what: what,
      due: cell(rows, r, 1).trim(),
      amt: parseMoney(cell(rows, r, 2)) || 0
    });
  }
  const billsTotal = comingItems.reduce((s, e) => s + e.amt, 0);
  let nextDue = "";
  comingItems.forEach(function (e) {
    if (e.due && (!nextDue || e.due < nextDue)) nextDue = e.due;
  });

  // 3. Duo: Bills coming up / Earnings (extra money stays a separate caption).
  html += '<div class="nd-duo">' +
    '<div class="nd-card"><div class="nd-ico">🧾</div>' +
    '<div class="nd-lbl">Bills coming up</div>' +
    '<div class="nd-big sm">' + esc(fmtMoney0(billsTotal)) + " <small>to pay</small></div>" +
    '<div class="nd-caps"><span>' + comingItems.length +
    (comingItems.length === 1 ? " payment" : " payments") + "</span><span>" +
    (nextDue ? "next " + esc(fmtDate(nextDue)) : "") + "</span></div></div>" +
    '<div class="nd-card"><div class="nd-ico">💰</div>' +
    '<div class="nd-lbl">Earnings</div>' +
    '<div class="nd-big sm">' + esc(fmtMoney0(income)) + " <small>in</small></div>" +
    '<div class="nd-caps"><span>regular income</span><span>+' + esc(fmtMoney0(extra)) +
    " extra</span></div></div></div>";

  // 4. Savings target: Savings + Roth IRA, spent vs combined target.
  const sav = state.budgetCats["Savings"] || { budget: null, spent: 0 };
  const roth = state.budgetCats["Roth IRA"] || { budget: null, spent: 0 };
  const setAside = (sav.spent || 0) + (roth.spent || 0);
  const saveTarget = (sav.budget || 0) + (roth.budget || 0);
  if (saveTarget > 0) {
    const scale = Math.max(saveTarget, setAside, 1);
    const tgtPct = Math.round((saveTarget / scale) * 100);
    const actPct = Math.round((setAside / scale) * 100);
    html += '<div class="nd-sec">SAVINGS TARGET</div>' +
      '<div class="nd-card"><div class="nd-savewrap"><div>' +
      '<div class="nd-ico">🐷</div>' +
      '<div class="nd-lbl">Set aside</div>' +
      '<div class="nd-big" style="margin-bottom:2px">' + esc(fmtMoney0(setAside)) + "</div>" +
      '<div class="nd-lbl" style="margin-top:0">Of ' + esc(fmtMoney0(saveTarget)) + " target</div>" +
      "</div><div>" +
      (setAside >= saveTarget
        ? '<div style="text-align:right;margin-bottom:10px"><span class="nd-pill">Super Saver</span></div>'
        : "") +
      '<div class="nd-chart"><div class="nd-col tgt" style="height:' + Math.max(8, tgtPct) +
      '%"><div class="nd-dl"></div></div>' +
      '<div class="nd-col full" style="height:' + Math.max(8, actPct) + '%"></div></div>' +
      "</div></div></div>";
  }

  // 5. Categories: one slim row per category with a target (sheet order).
  let catRows = "";
  Object.keys(state.budgetCats).forEach(function (name) {
    if (name === "Christmas" || name === "Uncategorized" || name === RENT_OFFSET_NAME) return;
    const info = state.budgetCats[name];
    if (info.budget == null || !(info.budget > 0)) return;
    const spent = info.spent || 0;
    const ratio = spent / info.budget;
    catRows += '<div class="nd-cat"><span class="nd-catnm">' + esc(name) + "</span>" +
      '<div class="nd-bar"><i class="' + ndTone(ratio).trim() + '" style="width:' +
      Math.max(0, Math.min(100, ratio * 100)) + '%"></i></div>' +
      '<span class="nd-catamt"><b>' + esc(fmtMoney0(spent)) + "</b> / " + esc(fmtMoney0(info.budget)) +
      (spent > info.budget ? ' <span class="nd-over">over by ' + esc(fmtMoney0(spent - info.budget)) + "</span>" : "") +
      "</span></div>";
  });
  if (catRows) {
    html += '<div class="nd-sec">CATEGORIES</div>' +
      '<div class="nd-card nd-catcard">' + catRows + "</div>";
  }

  // 6. Duo: Cards owed / Grove owes you.
  html += '<div class="nd-duo">' +
    '<div class="nd-card"><div class="nd-lbl" style="margin-top:0">Cards owed</div>' +
    '<div class="nd-big sm" style="margin-bottom:2px">' + esc(fmtMoney0(state.totalOwedCards)) + "</div>" +
    '<div class="nd-lbl" style="margin-top:0">on all open cards</div></div>' +
    '<div class="nd-card"><div class="nd-lbl" style="margin-top:0">Grove owes you</div>' +
    '<div class="nd-big sm" style="margin-bottom:2px">' + esc(fmtMoney0(groveTotal)) + "</div>" +
    '<div class="nd-lbl" style="margin-top:0">reimbursements open</div></div></div>';

  // Suggestions (kept from the sheet, restyled): flag first, then tips.
  let suggCards = "";
  for (let r = 32; r <= 36; r++) {
    const s = cell(rows, r, 0).trim();
    if (s) suggCards += '<div class="nd-card nd-sugg">' + esc(s) + "</div>";
  }
  if (flag || suggCards) {
    html += '<div class="nd-sec">SUGGESTIONS FOR YOU</div>';
    if (flag) html += '<div class="nd-card nd-flag">' + esc(flag) + "</div>";
    html += suggCards;
  }

  // Big one-off purchases, rows 41–46 (0-based 40..45), restyled list card.
  let big = "";
  for (let r = 40; r <= 45; r++) {
    const what = cell(rows, r, 0).trim();
    if (!what) continue;
    const when = cell(rows, r, 1).trim();
    const amt = parseMoney(cell(rows, r, 2));
    const cat = cell(rows, r, 3).trim();
    big += '<li><span class="big-main"><span class="big-name">' + esc(what) + "</span>" +
      '<span class="big-date">' + (cat ? " · " : "") + esc(cat) +
      (when ? " · " + esc(fmtDate(when)) : "") + '</span></span>' +
      '<span class="big-amt">' + esc(fmtMoney(amt)) + "</span></li>";
  }
  if (big) {
    html += '<div class="nd-sec">BIG ONE-OFF PURCHASES ($200 AND UP)</div>' +
      '<div class="nd-card nd-listcard"><ul class="simple-list">' + big + "</ul></div>";
  }

  html += "</div>";
  $("view-dashboard").innerHTML = html;
}

/* ---------------- Cards view ---------------- */
function renderCards() {
  let html = '<div class="view-head"><h1>Credit cards</h1>' +
    '<p class="sub">Balances and yearly fees, straight from the sheet.</p></div>';

  html += '<div class="total-banner"><div class="tb-label">Total owed on all cards</div>' +
    '<div class="tb-value">' + esc(fmtMoney(state.totalOwedCards)) + "</div></div>";

  html += '<div class="cards-grid">';
  state.cards.forEach(function (c) {
    let feeText;
    if (c.yearlyFee != null && c.yearlyFee > 0) {
      const bits = [fmtMoney(c.yearlyFee) + "/yr"];
      const nf = fmtFeeDate(c.nextFeeRaw);
      if (nf) bits.push("next " + nf);
      feeText = bits.join(" · ");
    } else {
      feeText = "No Annual Fee";
    }
    const paidOff = !(c.owed > 0);
    html += '<div class="card credit-card"><div class="cc-top"><div>' +
      '<div class="cc-name">' + esc(c.name) + "</div>" +
      '<div class="cc-sub">' + esc([c.holder, c.bank, c.last4 ? "ends in " + c.last4 : ""].filter(Boolean).join(" · ")) + "</div></div>" +
      (paidOff ? '<span class="pill good">All paid</span>' : "") + "</div>" +
      '<div class="cc-owed' + (paidOff ? " paid-off" : "") + '">' +
      (paidOff ? "$0 owed" : esc(fmtMoney(c.owed)) + " owed") + "</div>" +
      '<div class="cc-lines">' +
      (c.dueDate ? ccRow("Payment due", fmtDueDate(c.dueDate)) : "") +
      ccRow("Yearly fee", feeText) +
      "</div></div>";
  });
  html += "</div>";

  if (state.closedCards.length) {
    html += '<div class="section-head"><h3 class="section-title">Closed</h3></div>';
    html += '<div class="cards-grid closed-grid">';
    state.closedCards.forEach(function (c) {
      html += '<div class="card credit-card closed-card"><div class="cc-top"><div>' +
        '<div class="cc-name">' + esc(c.name) + "</div>" +
        '<div class="cc-sub">' + esc([c.holder, c.bank].filter(Boolean).join(" · ")) + "</div></div>" +
        '<span class="pill dim">Closed</span></div></div>';
    });
    html += "</div>";
  }

  $("view-cards").innerHTML = html;
}

function ccRow(label, value, cls) {
  return '<div class="row"><span class="lbl">' + esc(label) +
    '</span><span class="val' + (cls ? " " + cls : "") + '">' + esc(value) + "</span></div>";
}

/* ---------------- Budget view ---------------- */
/* Inline chip-picker state (the app's picker pattern, no modal). */
let pickingRow = null;
let movingRow = null;

function renderBudget() {
  const totals = computeCategorySpent();
  const income = budgetFigure(4);       // row 5: regular income
  const extra = budgetFigure(5);        // row 6: extra money
  const totalOut = budgetFigure(32);    // row 33: total money out
  const leftOver = budgetFigure(33);    // row 34: left over

  let html = '<div class="view-head"><h1>This month\'s plan</h1></div>';

  html += '<div class="card list-card"><div class="plan-summary">' +
    '<div class="row"><span class="lbl">Regular income</span><span class="amt">' + esc(fmtMoney(income)) + "</span></div>" +
    '<div class="row"><span class="lbl">Total money out</span><span class="amt">' + esc(fmtMoney(totalOut)) + "</span></div>" +
    '<div class="row"><span class="lbl">Extra money (not regular income)</span><span class="amt">' + esc(fmtMoney(extra)) + "</span></div>" +
    '<div class="row"><span class="lbl">Left over</span><span class="amt ' +
    (leftOver < 0 ? "leftover-negative" : "leftover-positive") + '">' + esc(fmtMoney(leftOver)) + "</span></div>" +
    "</div></div>";

  // a. Pace-bar categories.
  html += '<div class="card list-card">';
  PACE_CATEGORIES.forEach(function (cat) {
    html += paceRowHtml(cat, totals);
  });
  html += "</div>";

  // b. Monthly bills (checkbox rows).
  let paidCount = 0;
  BILL_CATEGORIES.forEach(function (cat) {
    if (effectiveSpent(cat, totals) !== 0) paidCount++;
  });
  html += '<div class="section-head"><h3 class="section-title">Monthly bills</h3>' +
    '<p class="section-sub">' + paidCount + " of " + BILL_CATEGORIES.length + " paid this month</p></div>" +
    '<div class="card list-card">';
  BILL_CATEGORIES.forEach(function (cat) {
    html += billRowHtml(cat, totals);
  });
  html += "</div>";

  // c. Needs a category.
  const needs = needsCategoryItems();
  html += '<div class="section-head"><h3 class="section-title">Needs a category</h3>' +
    '<p class="section-sub">Tap Pick a category, then tap where it belongs. It files straight into the sheet.</p></div>' +
    '<div class="card list-card">';
  if (!needs.length) {
    html += '<p class="empty-note">Everything\'s filed. Nothing waiting.</p>';
  } else {
    needs.forEach(function (t) {
      html += '<div class="need-row"><div class="need-main">' +
        '<div class="need-name">' + esc(t.name || "(no name)") + "</div>" +
        '<div class="need-meta">' + esc(fmtDate(t.date)) + " · " + esc(accountLabel(t.account)) + "</div></div>" +
        '<div class="need-amt">' + amountHtml(t.amount) + "</div>" +
        '<button class="btn btn-accent" data-pick="' + t.row + '">Pick a category</button></div>';
      if (pickingRow === t.row) html += chipCloudHtml(t, false);
    });
  }
  html += "</div>";

  // Grove tracker (Budget tab rows 42–61, 0-based 41..60).
  const groveTotal = parseMoney(cell(state.budget, 40, 2)) || 0; // C41
  let groveItems = "";
  for (let r = 41; r <= 60; r++) {
    const d = cell(state.budget, r, 0).trim();
    const desc = cell(state.budget, r, 1).trim();
    const amtRaw = cell(state.budget, r, 2).trim();
    if (!d && !desc && !amtRaw) break;
    const status = cell(state.budget, r, 3).trim();
    groveItems += "<li><span>" + esc(desc) +
      (status ? ' <span class="when">(' + esc(status) + ")</span>" : "") +
      '</span><span class="when">' + esc(fmtDate(d)) +
      '</span><span class="amt">' + esc(fmtMoney(parseMoney(amtRaw))) + "</span></li>";
  }
  html += '<div class="section-head"><h3 class="section-title">Grove reimbursements</h3></div>' +
    '<div class="card list-card"><div class="grove-total">Grove owes us ' + esc(fmtMoney(groveTotal)) + "</div>";
  if (groveItems) html += '<ul class="simple-list">' + groveItems + "</ul>";
  html += "</div>";

  $("view-budget").innerHTML = html;
  wireBudgetButtons();
}

function statusPill(cat, spent, budget, pace) {
  if (cat === "Uncategorized") return '<span class="pill warn">Needs a category</span>';
  if (cat === "Christmas" || budget == null) return '<span class="pill dim">No target</span>';
  if (spent > budget) return '<span class="pill bad">Over budget</span>';
  if (pace != null && spent > pace) return '<span class="pill warn">Behind</span>';
  return '<span class="pill good">On track</span>';
}

function paceRowHtml(cat, totals) {
  const info = state.budgetCats[cat] || { budget: null, spent: 0, pace: null };
  const spent = effectiveSpent(cat, totals);
  const budget = info.budget;
  const pace = info.pace;

  let bar;
  if (cat === "Christmas" || cat === "Uncategorized" || budget == null) {
    bar = '<div class="pace-bars"><div class="bar-track tall"><div class="bar-fill ' +
      (cat === "Uncategorized" ? "tone-warn" : "tone-accent") + '" style="width:' +
      (spent > 0 ? 100 : 0) + '%"></div></div></div>';
  } else {
    const scale = Math.max(budget || 0, spent, pace || 0, 1);
    const pacePct = Math.max(0, Math.min(100, (((pace != null ? pace : budget) || 0) / scale) * 100));
    const spentPct = Math.max(0, Math.min(100, (spent / scale) * 100));
    const overPace = pace != null ? spent > pace : spent > (budget || 0);
    bar = '<div class="pace-bars">' +
      '<div class="bar-track"><div class="bar-fill pace" style="width:' + pacePct + '%"></div></div>' +
      '<div class="bar-track"><div class="bar-fill ' + (overPace ? "actual-over" : "actual-on") +
      '" style="width:' + spentPct + '%"></div></div></div>';
  }

  const caption = (cat === "Christmas" || cat === "Uncategorized" || budget == null)
    ? '<span class="spent">' + esc(fmtMoney(spent)) + "</span> spent"
    : '<span class="spent">' + esc(fmtMoney(spent)) + "</span> spent of " + esc(fmtMoney(budget));

  return '<div class="cat-row"><div class="cat-head"><span class="cat-name">' +
    esc(cat) + "</span>" + statusPill(cat, spent, budget, pace) + "</div>" +
    bar + '<div class="cat-caption">' + caption + "</div>" +
    purchasesHtml(cat) + "</div>";
}

function billRowHtml(cat, totals) {
  const info = state.budgetCats[cat] || { budget: null, spent: 0, pace: null };
  const spent = effectiveSpent(cat, totals);
  const paid = spent !== 0;
  const amt = info.budget != null ? info.budget : spent;
  const sub = paid
    ? esc(fmtMoney(spent)) + " paid"
    : esc(fmtMoney(amt)) + " · not paid yet";
  return '<div class="bill-row"><div class="bill-main"><div class="bill-name">' + esc(cat) + "</div>" +
    '<div class="bill-sub' + (paid ? "" : " unpaid") + '">' + sub + "</div></div>" +
    '<div class="bill-check' + (paid ? " paid" : "") + '">' + (paid ? "✓" : "") + "</div></div>" +
    purchasesHtml(cat);
}

function purchasesHtml(cat) {
  if (cat === "Uncategorized") return "";
  const items = categoryPurchases(cat);
  if (!items.length) return "";
  const open = !!state.expandedCats[cat];
  let html = '<button class="btn btn-small purchases-toggle' + (open ? " open" : "") +
    '" data-toggle="' + esc(cat) + '">' +
    (open ? "Hide purchases" : "See purchases (" + items.length + ")") +
    ' <span class="chev">▾</span></button>';
  if (open) {
    html += '<div class="purchases-list">';
    items.forEach(function (t) {
      html += '<div class="purchase-row"><div class="purchase-main">' +
        '<div class="purchase-name">' + esc(t.name || "(no name)") + "</div>" +
        '<div class="purchase-meta">' + esc(fmtDate(t.date)) + " · " + esc(accountLabel(t.account)) + "</div></div>" +
        '<div class="purchase-amt">' + amountHtml(t.amount) + "</div>" +
        '<button class="btn btn-small" data-move="' + t.row + '">Move</button></div>';
      if (movingRow === t.row) html += chipCloudHtml(t, true);
    });
    html += "</div>";
  }
  return html;
}

function chipCloudHtml(tx, isMove) {
  let html = '<div class="chip-cloud">';
  if (isMove) {
    html += '<button class="chip" data-chip="Uncategorized" data-row="' + tx.row +
      '" data-move="1">Needs a category</button>';
  }
  PICKER_CATEGORIES.forEach(function (cat) {
    html += '<button class="chip" data-chip="' + esc(cat) + '" data-row="' + tx.row +
      '" data-move="' + (isMove ? "1" : "0") + '">' + esc(cat) + "</button>";
  });
  html += '</div><div class="chip-status" id="chip-status-' + tx.row + '"></div>';
  return html;
}

function wireBudgetButtons() {
  document.querySelectorAll("[data-toggle]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const cat = btn.getAttribute("data-toggle");
      state.expandedCats[cat] = !state.expandedCats[cat];
      renderBudget();
    });
  });
  document.querySelectorAll("[data-pick]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const row = parseInt(btn.getAttribute("data-pick"), 10);
      pickingRow = pickingRow === row ? null : row;
      movingRow = null;
      renderBudget();
    });
  });
  document.querySelectorAll("[data-move]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const row = parseInt(btn.getAttribute("data-move"), 10);
      movingRow = movingRow === row ? null : row;
      pickingRow = null;
      renderBudget();
    });
  });
  document.querySelectorAll("[data-chip]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const t = findTx(parseInt(btn.getAttribute("data-row"), 10));
      if (t) applyCategoryChoice(t, btn.getAttribute("data-chip"),
        btn.getAttribute("data-move") === "1");
    });
  });
}

function findTx(rowNum) {
  return state.transactions.find(function (t) { return t.row === rowNum; }) || null;
}
/* ---------------- Report view ---------------- */
function renderReport() {
  const rows = state.reportRows; // Budget!A65:X90; rows[0] is the header (sheet row 65)
  const header = (rows[0] || []).map(function (c) { return String(c || "").trim(); });
  const monthRows = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (String(r[0] || "").trim()) monthRows.push(r);
  }
  if (!monthRows.length) {
    $("view-report").innerHTML =
      '<div class="view-head"><h1>Monthly report</h1></div>' +
      '<div class="card"><p class="empty-note">The first monthly report lands January 1, 2027, covering December 2026.</p></div>';
    return;
  }
  let html = '<div class="view-head"><h1>Monthly report</h1></div><div class="card"><div class="report-scroll">' +
    '<table class="report-table"><thead><tr>';
  header.forEach(function (h) { html += "<th>" + esc(h) + "</th>"; });
  html += "</tr></thead><tbody>";
  monthRows.forEach(function (r) {
    html += "<tr>";
    header.forEach(function (_, ci) {
      const v = String(r[ci] == null ? "" : r[ci]).trim();
      html += "<td>" + esc(v) + "</td>";
    });
    html += "</tr>";
  });
  html += "</tbody></table></div></div>";
  $("view-report").innerHTML = html;
}

/* ---------------- category writes (inline chip picker) ---------------- */
async function applyCategoryChoice(tx, category, isMove) {
  const statusEl = document.getElementById("chip-status-" + tx.row);
  if (statusEl) { statusEl.textContent = "Saving…"; statusEl.classList.remove("error"); }
  try {
    // One write covering F (category), G (type, unchanged), H (tag + note).
    const newTag = (tx.tag ? tx.tag + "; " : "") +
      (isMove ? "Moved on the website" : "Filed on the website");
    await putValues("Transactions!F" + tx.row + ":H" + tx.row,
      [[category, tx.type, newTag]]);

    // Grove Reimbursable also appends a reimbursement tracker item.
    if (category === "Grove Reimbursable") {
      await appendGroveTrackerItem(tx);
    }

    // Update local state, then re-render from the recomputed totals.
    tx.category = category;
    tx.tag = newTag;
    pickingRow = null;
    movingRow = null;
    renderBudget();
    renderDashboard();
  } catch (e) {
    if (e && e.code === 403) { showScreen("access-screen"); return; }
    if (statusEl) {
      statusEl.textContent = "That didn't save — check your connection and try again.";
      statusEl.classList.add("error");
    }
  }
}
async function appendGroveTrackerItem(tx) {
  // Budget tracker items live in rows 42–61 (0-based 41..60) of state.budget.
  let targetRow = -1;
  for (let r = 41; r <= 60; r++) {
    const a = cell(state.budget, r, 0).trim();
    const b = cell(state.budget, r, 1).trim();
    const c = cell(state.budget, r, 2).trim();
    if (!a && !b && !c) { targetRow = r + 1; break; } // back to 1-based
  }
  if (targetRow === -1) return; // tracker full; the category write still stands
  await putValues("Budget!A" + targetRow + ":D" + targetRow,
    [[tx.date, tx.name, String(tx.amount), "Waiting to submit"]]);
  // Keep the local copy in step so the tracker re-renders correctly.
  while (state.budget.length < targetRow) state.budget.push([]);
  state.budget[targetRow - 1] = [tx.date, tx.name, String(tx.amount), "Waiting to submit"];
}

/* ---------------- tabs ---------------- */
function wireTabs() {
  $("tab-bar").querySelectorAll(".tab-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      $("tab-bar").querySelectorAll(".tab-btn").forEach(function (b) {
        b.classList.toggle("active", b === btn);
      });
      ["dashboard", "budget", "cards", "report"].forEach(function (v) {
        $("view-" + v).classList.toggle("hidden", v !== btn.getAttribute("data-view"));
      });
    });
  });
}

/* ---------------- startup ---------------- */
async function onSignedIn() {
  showScreen("loading-screen");
  try {
    await fetchUserEmail();
    await loadAll();
    renderAll();
    showScreen("app-screen");
  } catch (e) {
    if (e && e.code === 403) { showScreen("access-screen"); return; }
    const errEl = $("signin-error");
    errEl.textContent = "Something went wrong loading the sheet. Try again.";
    errEl.classList.remove("hidden");
    showScreen("signin-screen");
  }
}

/* On open: reuse the stored token if it's still good; otherwise try a
   silent Google sign-in (no screens) before falling back to the button. */
async function attemptAutoSignIn() {
  showScreen("loading-screen");
  if (restoreStoredToken()) {
    try {
      await loadAll();
      renderAll();
      fetchUserEmail();
      showScreen("app-screen");
      return;
    } catch (e) {
      if (e && e.code === 403) { showScreen("access-screen"); return; }
      accessToken = null;
      tokenExpiresAt = 0;
      clearStoredToken();
    }
  }
  try {
    await requestToken("");
    firstSignIn = false;
    await onSignedIn();
  } catch (e) {
    showScreen("signin-screen");
  }
}

function init() {
  if (isPlaceholderClientId()) {
    showScreen("setup-screen");
    return;
  }
  showScreen("loading-screen");

  const waitForGis = setInterval(function () {
    if (window.google && google.accounts && google.accounts.oauth2) {
      clearInterval(waitForGis);
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.clientId,
        scope: SCOPE,
        callback: function () {} // replaced per-request in requestToken()
      });
      attemptAutoSignIn();
    }
  }, 100);

  $("signin-btn").addEventListener("click", async function () {
    const errEl = $("signin-error");
    errEl.classList.add("hidden");
    try {
      await requestToken("consent");
      firstSignIn = false;
      await onSignedIn();
    } catch (e) {
      errEl.textContent = "Sign-in didn't complete. Please try again.";
      errEl.classList.remove("hidden");
    }
  });

  $("access-retry-btn").addEventListener("click", function () { onSignedIn(); });
  wireTabs();
}

document.addEventListener("DOMContentLoaded", init);
