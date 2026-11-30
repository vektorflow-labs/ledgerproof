/* LedgerProof free missing bank statement checker.
   Runs entirely in the browser. Nothing is uploaded, stored or sent anywhere.
   It checks only the dates and balances typed in. It does not read PDFs. */
(function () {
  "use strict";

  var MAX_ROWS = 2000;
  var MAX_GRID_CELLS = 20000;
  var MAX_FILE_BYTES = 5 * 1024 * 1024;
  var MAX_SPAN_DAYS = 36525; // 100 years
  var MIN_YEAR = 1900, MAX_YEAR = 2100;
  var DAY_MS = 86400000;

  // ---------- core (pure functions, also used by tests under Node) ----------
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  function dayNum(y, m, d) {
    if (y < MIN_YEAR || y > MAX_YEAR || m < 1 || m > 12 || d < 1 || d > 31) return null;
    var t = Date.UTC(y, m - 1, d);
    var dt = new Date(t);
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null; // real calendar dates only
    return t / DAY_MS;
  }
  function pad(n, w) { var s = String(n); while (s.length < w) s = "0" + s; return s; }
  function iso(n) { var d = new Date(n * DAY_MS); return pad(d.getUTCFullYear(), 4) + "-" + pad(d.getUTCMonth() + 1, 2) + "-" + pad(d.getUTCDate(), 2); }
  function ymdOf(n) { var d = new Date(n * DAY_MS); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }; }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

  // fmt: "auto" (ask when ambiguous), "mdy" or "dmy". YYYY-MM-DD is always accepted.
  function parseDate(raw, fmt) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return { blank: true };
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s), n;
    if (m) {
      n = dayNum(+m[1], +m[2], +m[3]);
      return n === null ? { error: "\"" + s + "\" is not a real calendar date (years " + MIN_YEAR + " to " + MAX_YEAR + ")" } : { day: n };
    }
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!m) return { error: "\"" + s + "\" is not a date in YYYY-MM-DD, MM/DD/YYYY or DD/MM/YYYY form" };
    var a = +m[1], b = +m[2], y = +m[3], order = fmt;
    if (order !== "mdy" && order !== "dmy") {
      if (a === b) order = "mdy";
      else if (a > 12 && b <= 12) order = "dmy";
      else if (b > 12 && a <= 12) order = "mdy";
      else if (a <= 12 && b <= 12) return { error: "\"" + s + "\" could be MM/DD or DD/MM. Choose the date format in the settings", ambiguous: true };
      else return { error: "\"" + s + "\" is not a real calendar date" };
    }
    n = order === "mdy" ? dayNum(y, a, b) : dayNum(y, b, a);
    return n === null ? { error: "\"" + s + "\" is not a real calendar date in " + (order === "mdy" ? "MM/DD/YYYY" : "DD/MM/YYYY") + " form" } : { day: n };
  }

  // fmt: "auto" (ask when ambiguous), "us" (1,234.56) or "eu" (1.234,56). Returns integer cents.
  function parseMoney(raw, fmt) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return { blank: true };
    var orig = s, neg = false;
    s = s.replace(/[−–‒]/g, "-").replace(/[ \s]+/g, " ");
    var p = /^\((.*)\)$/.exec(s);
    if (p) { neg = true; s = p[1].trim(); }
    s = s.replace(/[$€£¥₹¢]/g, "").replace(/\s+/g, "");
    if (/^[+-]/.test(s)) { if (s[0] === "-") neg = true; s = s.slice(1); }
    else if (/-$/.test(s)) { neg = true; s = s.slice(0, -1); }
    if (/^\(.*\)$/.test(s) || !s) return { error: "\"" + orig + "\" is not an amount" };
    if (!/^[\d.,]+$/.test(s)) return { error: "\"" + orig + "\" is not an amount" };
    var dec, thou, hasDot = s.indexOf(".") > -1, hasComma = s.indexOf(",") > -1;
    if (fmt === "us") { dec = "."; thou = ","; }
    else if (fmt === "eu") { dec = ","; thou = "."; }
    else if (hasDot && hasComma) { dec = s.lastIndexOf(".") > s.lastIndexOf(",") ? "." : ","; thou = dec === "." ? "," : "."; }
    else if (hasDot || hasComma) {
      var sep = hasDot ? "." : ",", parts = s.split(sep);
      if (parts.length > 2) { thou = sep; dec = sep === "." ? "," : "."; }
      else if (parts[1].length === 3 && parts[0].length >= 1 && parts[0].length <= 3) {
        return { error: "\"" + orig + "\" is ambiguous (thousands or decimals). Choose the number format in the settings", ambiguous: true };
      } else { dec = sep; thou = sep === "." ? "," : "."; }
    } else { dec = "."; thou = ","; }
    var re = new RegExp("^(\\d{1,3}(?:\\" + thou + "\\d{3})+|\\d+)(?:\\" + dec + "(\\d+))?$");
    var mm = re.exec(s);
    if (!mm) return { error: "\"" + orig + "\" is not an amount in the chosen number format" };
    if (mm[2] && mm[2].length > 2) return { error: "\"" + orig + "\" has more than 2 decimal places" };
    var intPart = mm[1].split(thou).join("");
    if (intPart.length > 13) return { error: "\"" + orig + "\" is too large" };
    var frac = (mm[2] || "") + "00";
    var cents = parseInt(intPart, 10) * 100 + parseInt(frac.slice(0, 2), 10);
    return { cents: neg && cents ? -cents : cents };
  }

  function fmtCents(c) {
    if (c === null || c === undefined) return "";
    var neg = c < 0, a = Math.abs(c), w = Math.floor(a / 100), f = pad(a % 100, 2);
    return (neg ? "-" : "") + String(w).replace(/\B(?=(\d{3})+$)/g, ",") + "." + f;
  }
  function plainCents(c) { var neg = c < 0, a = Math.abs(c); return (neg ? "-" : "") + Math.floor(a / 100) + "." + pad(a % 100, 2); }

  // Quote-aware delimited parser (handles quoted fields, doubled quotes and line breaks inside quotes).
  function parseDelimited(text, d) {
    var rows = [], row = [], cur = "", q = false, i, c;
    text = String(text).replace(/^﻿/, "");
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"' && cur === "") q = true;
      else if (c === d) { row.push(cur); cur = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cur); cur = ""; rows.push(row); row = [];
      } else cur += c;
    }
    if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  function detectDelimiter(text) {
    var order = ["	", ";", ","];
    for (var min = 5; min >= 3; min -= 2) for (var i = 0; i < order.length; i++) {
      var rows = parseDelimited(text, order[i]).filter(function (r) { return r.some(function (x) { return String(x).trim(); }); });
      if (rows.length && rows[0].length >= min) return order[i];
    }
    return ",";
  }

  // Text (tab-separated or CSV, with or without a header) -> rows of 5 strings. Nothing is dropped except a header and empty lines.
  function parseTable(text) {
    var d = detectDelimiter(text);
    var rows = parseDelimited(text, d).filter(function (r) { return r.some(function (x) { return String(x).trim(); }); });
    var headerSkipped = false;
    if (rows.length) {
      var r0 = rows[0];
      if (!/\d/.test(r0.slice(1).join(" ")) && /start|from|begin/i.test(r0[1] || "") && /end|to\b|through/i.test(r0[2] || "")) { rows = rows.slice(1); headerSkipped = true; }
    }
    return { rows: rows.map(function (r) { return r.map(function (x) { return String(x).trim(); }); }), delimiter: d, headerSkipped: headerSkipped, tooMany: rows.length > MAX_ROWS };
  }

  function normLabel(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }

  function analyze(rows, opts) {
    opts = opts || {};
    var dateFmt = opts.dateFmt || "auto", numFmt = opts.numFmt || "auto";
    var res = { errors: [], optionErrors: [], statements: [], accounts: [], issues: [], grid: null, blocked: false, review: null, rowCount: 0, summary: null, status: "empty", headline: "", scope: "" };
    rows = rows || [];
    var nonBlank = [];
    rows.forEach(function (r, i) { if ((r || []).some(function (x) { return String(x == null ? "" : x).trim(); })) nonBlank.push(i); });
    res.rowCount = nonBlank.length;
    if (nonBlank.length > MAX_ROWS) {
      res.blocked = true;
      res.errors.push({ row: null, message: "Too many rows: " + nonBlank.length + ". The limit is " + MAX_ROWS + " rows. Nothing was checked. Split the set into smaller parts." });
      return finish(res);
    }
    // review dates
    var rf = null, rt = null;
    var f = parseDate(opts.reviewFrom, dateFmt), t = parseDate(opts.reviewTo, dateFmt);
    if (f.error) res.optionErrors.push("Review from: " + f.error); else if (!f.blank) rf = f.day;
    if (t.error) res.optionErrors.push("Review to: " + t.error); else if (!t.blank) rt = t.day;
    if (rf !== null && rt !== null && rt < rf) { res.optionErrors.push("Review dates: the end is before the start"); rf = rt = null; }
    if (rf !== null && rt !== null && rt - rf + 1 > MAX_SPAN_DAYS) { res.optionErrors.push("Review dates cover more than 100 years. Shorten the range"); rf = rt = null; }
    res.review = { from: rf, to: rt };

    // statements
    var sts = [], keyLabel = Object.create(null), order = [];
    nonBlank.forEach(function (i) {
      var r = rows[i], rowNo = i + 1, probs = [];
      var cells = [0, 1, 2, 3, 4].map(function (k) { return String(r[k] == null ? "" : r[k]).trim(); });
      if (r.slice(5).some(function (x) { return String(x == null ? "" : x).trim(); })) probs.push("more than 5 columns (expected: account, start, end, opening, closing). Check for separators inside amounts, then remove this row and enter it again");
      var label = normLabel(cells[0]);
      if (!label) probs.push("account label is empty");
      var a = parseDate(cells[1], dateFmt), b = parseDate(cells[2], dateFmt);
      if (a.blank) probs.push("period start is empty"); else if (a.error) probs.push("period start: " + a.error);
      if (b.blank) probs.push("period end is empty"); else if (b.error) probs.push("period end: " + b.error);
      if (a.day !== undefined && b.day !== undefined) {
        if (b.day < a.day) probs.push("period end is before period start");
        else if (b.day - a.day + 1 > MAX_SPAN_DAYS) probs.push("period is longer than 100 years");
      }
      var o = parseMoney(cells[3], numFmt), c = parseMoney(cells[4], numFmt);
      if (o.error) probs.push("opening balance: " + o.error);
      if (c.error) probs.push("closing balance: " + c.error);
      if (probs.length) { res.errors.push({ row: rowNo, message: probs.join("; "), values: cells.concat(r.slice(5)) }); return; }
      var key = label.toLowerCase();
      if (!keyLabel[key]) { keyLabel[key] = label; order.push(key); }
      sts.push({ row: rowNo, key: key, account: keyLabel[key], start: a.day, end: b.day, open: o.blank ? null : o.cents, close: c.blank ? null : c.cents });
    });
    res.statements = sts;
    // overall span
    if (sts.length) {
      var lo = Math.min.apply(null, sts.map(function (s) { return s.start; })), hi = Math.max.apply(null, sts.map(function (s) { return s.end; }));
      if (rf !== null) lo = Math.min(lo, rf); if (rt !== null) hi = Math.max(hi, rt);
      if (hi - lo + 1 > MAX_SPAN_DAYS) {
        res.blocked = true;
        res.errors.push({ row: null, message: "The dates entered span more than 100 years (" + iso(lo) + " to " + iso(hi) + "). Nothing was checked. Look for a mistyped year." });
        return finish(res);
      }
    }
    // expected accounts
    var expected = [], expKeys = Object.create(null);
    (opts.expected || []).forEach(function (e) {
      var l = normLabel(e); if (!l || expKeys[l.toLowerCase()]) return;
      expKeys[l.toLowerCase()] = true; expected.push(l);
      if (!keyLabel[l.toLowerCase()]) { keyLabel[l.toLowerCase()] = l; order.push(l.toLowerCase()); }
    });
    var hasExpected = expected.length > 0;

    order.forEach(function (key) {
      var mine = sts.filter(function (s) { return s.key === key; });
      var acc = analyzeAccount(keyLabel[key], mine, res.review);
      acc.expectedButNone = !mine.length;
      acc.notExpected = hasExpected && !!mine.length && !expKeys[key];
      if (acc.expectedButNone) acc.issues.push({ type: "no_statements", severity: "gap", account: acc.label, rows: [], from: rf, to: rt, days: rf !== null && rt !== null ? rt - rf + 1 : null,
        message: "No statements were entered for this expected account" + (rf !== null && rt !== null ? ". Dates not covered by the statements entered: " + iso(rf) + " to " + iso(rt) : "") });
      if (acc.notExpected) acc.issues.push({ type: "unexpected_account", severity: "info", account: acc.label, rows: mine.map(function (s) { return s.row; }), from: null, to: null, days: null,
        message: "This label is not in the list of expected accounts. Check for a typing difference in the label" });
      res.accounts.push(acc);
      acc.issues.forEach(function (x) { res.issues.push(x); });
    });
    buildGrid(res);
    return finish(res);
  }

  function mergeIntervals(sts) {
    var out = [];
    sts.forEach(function (s) {
      var last = out[out.length - 1];
      if (last && s.start <= last.end + 1) { if (s.end > last.end) last.end = s.end; }
      else out.push({ start: s.start, end: s.end });
    });
    return out;
  }

  function analyzeAccount(label, list, review) {
    var acc = { label: label, statements: list.slice(), merged: [], issues: [], passed: 0, checked: 0, first: null, last: null };
    function add(o) { o.account = label; acc.issues.push(o); }
    if (!list.length) return acc;
    var sts = list.slice().sort(function (a, b) { return a.start - b.start || a.end - b.end || a.row - b.row; });
    acc.statements = sts;
    var flagged = {}, pairs = [], seen = {}, maxEnd = sts[0].end, maxSt = sts[0];
    seen[sts[0].start + "|" + sts[0].end] = sts[0];
    sts.slice(1).forEach(function (s) {
      var k = s.start + "|" + s.end, prev = seen[k];
      if (prev) {
        var conflict = (prev.open !== null && s.open !== null && prev.open !== s.open) || (prev.close !== null && s.close !== null && prev.close !== s.close);
        flagged[s.row] = flagged[prev.row] = true;
        if (conflict) add({ type: "conflict", severity: "review", rows: [prev.row, s.row], from: s.start, to: s.end, days: s.end - s.start + 1,
          message: "Same period, different balances. Row " + prev.row + ": opening " + show(prev.open) + ", closing " + show(prev.close) + ". Row " + s.row + ": opening " + show(s.open) + ", closing " + show(s.close) });
        else add({ type: "duplicate", severity: "review", rows: [prev.row, s.row], from: s.start, to: s.end, days: s.end - s.start + 1,
          message: "Same period entered twice (rows " + prev.row + " and " + s.row + "), with no balance that differs" });
        return;
      }
      seen[k] = s;
      if (s.start > maxEnd + 1) {
        var gs = maxEnd + 1, ge = s.start - 1;
        var cs = review.from !== null ? Math.max(gs, review.from) : gs, ce = review.to !== null ? Math.min(ge, review.to) : ge;
        if (cs > ce) add({ type: "gap_outside", severity: "info", rows: [maxSt.row, s.row], from: gs, to: ge, days: ge - gs + 1,
          message: "These dates between row " + maxSt.row + " and row " + s.row + " are outside the review dates, so they are not counted" });
        else add({ type: "gap", severity: "gap", rows: [maxSt.row, s.row], from: cs, to: ce, days: ce - cs + 1,
          message: "Dates not covered by the statements entered, between row " + maxSt.row + " and row " + s.row + (cs !== gs || ce !== ge ? ". Only the part inside the review dates is counted; the whole range between these rows is " + iso(gs) + " to " + iso(ge) : "") });
        pairs.push({ kind: "gap", prev: maxSt, next: s });
      } else if (s.start >= maxEnd) {
        if (s.start === maxEnd) add({ type: "boundary", severity: "info", rows: [maxSt.row, s.row], from: s.start, to: s.start, days: 1,
          message: "Rows " + maxSt.row + " and " + s.row + " share the boundary day " + iso(s.start) + ". Treated as consecutive, not as a gap or an overlap" });
        pairs.push({ kind: "next", prev: maxSt, next: s });
      } else {
        var oe = Math.min(s.end, maxEnd);
        flagged[s.row] = flagged[maxSt.row] = true;
        add({ type: "overlap", severity: "review", rows: [maxSt.row, s.row], from: s.start, to: oe, days: oe - s.start + 1,
          message: "Row " + s.row + " overlaps row " + maxSt.row + (s.end <= maxEnd ? " (it sits inside that period)" : "") });
      }
      if (s.end > maxEnd) { maxEnd = s.end; maxSt = s; }
    });
    pairs.forEach(function (p) {
      var base = { rows: [p.prev.row, p.next.row], from: p.next.start, to: null, days: null, prevClose: p.prev.close, nextOpen: p.next.open };
      if (p.kind === "gap") {
        add(extend(base, { type: "continuity_gap", severity: "info", message: "Balance continuity not checked across a gap. Closing balance before the gap: " + show(p.prev.close) + ". Opening balance after the gap: " + show(p.next.open) + ". Equal balances would not show that nothing happened in the gap" }));
      } else if (flagged[p.prev.row] || flagged[p.next.row]) {
        add(extend(base, { type: "continuity_skipped", severity: "info", message: "Balance continuity not checked: a duplicate or overlap involves row " + (flagged[p.prev.row] ? p.prev.row : p.next.row) }));
      } else if (p.prev.close === null || p.next.open === null) {
        add(extend(base, { type: "continuity_blank", severity: "info", message: "Balance continuity not checked: a balance was left blank" }));
      } else {
        acc.checked++;
        var diff = p.next.open - p.prev.close;
        if (diff === 0) acc.passed++;
        else add(extend(base, { type: "continuity_mismatch", severity: "review", diff: diff,
          message: "Closing balance of row " + p.prev.row + " (" + fmtCents(p.prev.close) + ") does not equal the opening balance of row " + p.next.row + " (" + fmtCents(p.next.open) + "). Difference: " + fmtCents(diff) }));
      }
    });
    acc.merged = mergeIntervals(sts);
    acc.first = sts[0].start; acc.last = maxEnd;
    var rf = review.from, rt = review.to;
    if (rf !== null && rf < acc.first) {
      var e = rt !== null ? Math.min(acc.first - 1, rt) : acc.first - 1;
      add({ type: "start_gap", severity: "gap", rows: [], from: rf, to: e, days: e - rf + 1, message: "Dates not covered by the statements entered, at the start of the review" });
    }
    if (rt !== null && rt > acc.last) {
      var s2 = rf !== null ? Math.max(acc.last + 1, rf) : acc.last + 1;
      add({ type: "end_gap", severity: "gap", rows: [], from: s2, to: rt, days: rt - s2 + 1, message: "Dates not covered by the statements entered, at the end of the review" });
    }
    acc.issues.sort(function (a, b) { return (a.from === null ? 1e9 : a.from) - (b.from === null ? 1e9 : b.from); });
    return acc;
  }
  function extend(a, b) { for (var k in b) a[k] = b[k]; return a; }
  function show(c) { return c === null ? "blank" : fmtCents(c); }

  function buildGrid(res) {
    var all = res.statements.slice(), lo = null, hi = null;
    all.forEach(function (s) { if (lo === null || s.start < lo) lo = s.start; if (hi === null || s.end > hi) hi = s.end; });
    var rv = res.review;
    if (rv.from !== null && (lo === null || rv.from < lo)) lo = rv.from;
    if (rv.to !== null && (hi === null || rv.to > hi)) hi = rv.to;
    if (lo === null || hi === null) return;
    var a = ymdOf(lo), b = ymdOf(hi), months = [], y = a.y, m = a.m;
    if (((b.y - a.y) * 12 + b.m - a.m + 1) * res.accounts.length > MAX_GRID_CELLS) { res.gridSkipped = true; return; }
    while (y < b.y || (y === b.y && m <= b.m)) {
      var s = dayNum(y, m, 1), e = dayNum(y, m, daysInMonth(y, m));
      months.push({ key: y + "-" + pad(m, 2), start: s, end: e });
      m++; if (m > 12) { m = 1; y++; }
    }
    var rows = res.accounts.map(function (acc) {
      var cells = months.map(function (mo) {
        var ws = mo.start, we = mo.end, from, to;
        if (rv.from !== null || rv.to !== null) { from = rv.from !== null ? rv.from : (acc.first !== null ? acc.first : mo.start); to = rv.to !== null ? rv.to : (acc.last !== null ? acc.last : mo.end); }
        else if (acc.first !== null) { from = acc.first; to = acc.last; }
        else { from = mo.start; to = mo.end; }
        ws = Math.max(ws, from); we = Math.min(we, to);
        if (ws > we) return { status: "outside", covered: 0, total: 0 };
        var total = we - ws + 1, covered = 0;
        acc.merged.forEach(function (iv) { var x = Math.max(iv.start, ws), z = Math.min(iv.end, we); if (z >= x) covered += z - x + 1; });
        return { status: covered === total ? "complete" : covered === 0 ? "missing" : "partial", covered: covered, total: total };
      });
      return { account: acc.label, cells: cells };
    });
    res.grid = { months: months.map(function (mo) { return mo.key; }), rows: rows };
  }

  function finish(res) {
    var c = { gaps: 0, gapDays: 0, startEnd: 0, noAccount: 0, overlaps: 0, duplicates: 0, conflicts: 0, mismatches: 0, passed: 0, checked: 0, notChecked: 0 };
    res.issues.forEach(function (x) {
      if (x.type === "gap") { c.gaps++; c.gapDays += x.days; }
      else if (x.type === "start_gap" || x.type === "end_gap") { c.startEnd++; c.gapDays += x.days; }
      else if (x.type === "no_statements") c.noAccount++;
      else if (x.type === "overlap") c.overlaps++;
      else if (x.type === "duplicate") c.duplicates++;
      else if (x.type === "conflict") c.conflicts++;
      else if (x.type === "continuity_mismatch") c.mismatches++;
      else if (/^continuity_(gap|skipped|blank)$/.test(x.type)) c.notChecked++;
    });
    res.accounts.forEach(function (a) { c.passed += a.passed; c.checked += a.checked; });
    res.summary = c;
    var nErr = res.errors.length + res.optionErrors.length;
    var hasReview = res.review && (res.review.from !== null || res.review.to !== null);
    res.scope = hasReview ? "Review dates were used, so dates before the first statement and after the last statement of each account are checked against them. Gaps outside the review dates are shown as notes and are not counted."
      : "No review dates were entered, so this check can only look between the first and last statement of each account. It cannot tell whether earlier or later statements exist.";
    res.status = "empty";
    res.headline = "Enter at least one statement row to run the check.";
    if (res.statements.length || res.accounts.length) {
      if (nErr) { res.status = "errors"; res.headline = "Not confirmed: " + nErr + " input problem" + (nErr === 1 ? "" : "s") + " must be fixed first. Unreadable rows are listed under Errors and are not part of the results. The set cannot be called complete while errors remain."; }
      else if (c.gaps + c.startEnd + c.noAccount) { res.status = "gaps"; res.headline = "Dates not covered by the statements entered were found: " + (c.gaps + c.startEnd) + " period" + (c.gaps + c.startEnd === 1 ? "" : "s") + (c.noAccount ? " and " + c.noAccount + " expected account" + (c.noAccount === 1 ? "" : "s") + " with no statements" : "") + (c.gapDays ? " (" + c.gapDays + " day" + (c.gapDays === 1 ? "" : "s") + ")" : "") + "."; }
      else if (c.overlaps + c.duplicates + c.conflicts + c.mismatches) { res.status = "review"; res.headline = "No dates not covered were found, but some items need review: overlaps, duplicates, differing balances or balance differences."; }
      else { res.status = "clear"; res.headline = "No dates not covered were found among the statements entered" + (hasReview ? ", within the review dates." : ", between the first and last statement of each account."); }
    } else if (nErr) {
      res.status = "errors";
      res.headline = "Not confirmed: " + nErr + " input problem" + (nErr === 1 ? "" : "s") + " must be fixed first. The set cannot be called complete while errors remain.";
    }
    return res;
  }

  function missingText(res) {
    var lines = [], ranges = res.issues.filter(function (x) { return x.type === "gap" || x.type === "start_gap" || x.type === "end_gap"; });
    var none = res.issues.filter(function (x) { return x.type === "no_statements"; });
    lines.push("Dates not covered by the statements entered (checked from typed dates and balances only):");
    ranges.forEach(function (x) { lines.push(x.account + ": " + iso(x.from) + " to " + iso(x.to) + " (" + x.days + " day" + (x.days === 1 ? "" : "s") + ")"); });
    none.forEach(function (x) { lines.push(x.account + ": no statements entered" + (x.from !== null && x.to !== null ? " for " + iso(x.from) + " to " + iso(x.to) : "")); });
    if (!ranges.length && !none.length) lines.push("None found.");
    if (res.errors.length || res.optionErrors.length) lines.push("Note: " + (res.errors.length + res.optionErrors.length) + " input problem(s) were not resolved, so this list may be incomplete.");
    return lines.join("\n");
  }

  function csvCell(v) {
    var s;
    if (v === null || v === undefined) s = "";
    else if (typeof v === "number") s = String(v);
    else if (typeof v === "object" && v.n !== undefined) s = String(v.n); // numeric text such as -1.50 stays valid
    else {
      s = String(v);
      if (/^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
    }
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function num(c) { return c === null || c === undefined ? "" : { n: plainCents(c) }; }

  function toCSV(res) {
    var head = ["Type", "Account", "Rows", "From", "To", "Days", "Closing balance before", "Opening balance after", "Difference", "Detail"];
    var out = [head.map(csvCell).join(",")];
    function line(a) { out.push(a.map(csvCell).join(",")); }
    line(["Summary", "", "", "", "", "", "", "", "", res.headline + " " + res.scope]);
    res.errors.forEach(function (e) { line(["Unreadable row", "", e.row === null ? "" : String(e.row), "", "", "", "", "", "", e.message]); });
    res.optionErrors.forEach(function (e) { line(["Settings problem", "", "", "", "", "", "", "", "", e]); });
    res.issues.forEach(function (x) {
      var cont = /^continuity_/.test(x.type);
      line([typeLabel(x.type), x.account, (x.rows || []).join(" and "), !cont && x.from !== null && x.from !== undefined ? iso(x.from) : "", !cont && x.to !== null && x.to !== undefined ? iso(x.to) : "",
        x.days === null || x.days === undefined ? "" : x.days, num(x.prevClose), num(x.nextOpen), x.diff !== undefined ? num(x.diff) : "", x.message]);
    });
    return out.join("\r\n") + "\r\n";
  }

  var TYPE_LABELS = { gap: "Dates not covered", start_gap: "Dates not covered (start)", end_gap: "Dates not covered (end)", no_statements: "No statements for account", overlap: "Overlap", duplicate: "Duplicate period",
    conflict: "Same period, different balances", continuity_mismatch: "Balance difference", continuity_gap: "Not checked across a gap", continuity_skipped: "Not checked (duplicate or overlap)", continuity_blank: "Not checked (blank balance)",
    gap_outside: "Gap outside the review dates (note)", boundary: "Shared boundary day (note)", unexpected_account: "Label not in expected list (note)" };
  function typeLabel(t) { return TYPE_LABELS[t] || t; }

  var core = { parseDate: parseDate, parseMoney: parseMoney, parseTable: parseTable, parseDelimited: parseDelimited, analyze: analyze, toCSV: toCSV, csvCell: csvCell, missingText: missingText,
    fmtCents: fmtCents, iso: iso, esc: esc, typeLabel: typeLabel, MAX_ROWS: MAX_ROWS, MAX_SPAN_DAYS: MAX_SPAN_DAYS };
  if (typeof module !== "undefined" && module.exports) { module.exports = core; return; }

  // ---------- UI ----------
  var $ = function (id) { return document.getElementById(id); };
  var COLS = ["Account label", "Period start", "Period end", "Opening balance", "Closing balance"];
  var lastResult = null;

  function makeRow(vals) {
    var tr = document.createElement("tr");
    var extra = vals ? vals.slice(5).filter(function (x) { return String(x).trim(); }) : [];
    if (extra.length) tr.setAttribute("data-extra", extra.join(" | "));
    var th = document.createElement("td"); th.className = "sc-n"; tr.appendChild(th);
    for (var c = 0; c < 5; c++) {
      var td = document.createElement("td"), inp = document.createElement("input");
      inp.type = "text"; inp.setAttribute("data-c", c); inp.value = (vals && vals[c]) || "";
      inp.autocomplete = "off"; inp.spellcheck = false;
      td.appendChild(inp); tr.appendChild(td);
    }
    var st = document.createElement("td"); st.className = "sc-st"; tr.appendChild(st);
    var rm = document.createElement("td"), b = document.createElement("button");
    b.type = "button"; b.className = "sc-btn sc-small"; b.setAttribute("data-rm", "1"); b.textContent = "Remove"; rm.appendChild(b); tr.appendChild(rm);
    return tr;
  }
  function renumber() {
    var trs = $("sc-body").children;
    for (var i = 0; i < trs.length; i++) {
      trs[i].children[0].textContent = String(i + 1);
      var ins = trs[i].querySelectorAll("input");
      for (var c = 0; c < ins.length; c++) ins[c].setAttribute("aria-label", "Row " + (i + 1) + ", " + COLS[c]);
      trs[i].querySelector("button").setAttribute("aria-label", "Remove row " + (i + 1));
    }
    $("sc-count").textContent = trs.length + " row" + (trs.length === 1 ? "" : "s") + " in the table";
  }
  function getRows() {
    var out = [], trs = $("sc-body").children;
    for (var i = 0; i < trs.length; i++) {
      var ins = trs[i].querySelectorAll("input"), r = [];
      for (var c = 0; c < ins.length; c++) r.push(ins[c].value);
      if (trs[i].hasAttribute("data-extra")) r.push(trs[i].getAttribute("data-extra"));
      out.push(r);
    }
    return out;
  }
  function invalidate() {
    if (!lastResult) return;
    lastResult = null;
    $("sc-results").innerHTML = ""; $("sc-results-wrap").classList.add("hidden");
    $("sc-copymsg").textContent = ""; $("sc-copybox").value = ""; $("sc-copybox").classList.add("hidden");
    var trs = $("sc-body").children;
    for (var i = 0; i < trs.length; i++) { trs[i].classList.remove("sc-errrow"); trs[i].children[6].textContent = ""; trs[i].children[6].className = "sc-st"; }
    msg("The data or settings changed, so the earlier results were cleared. Press Check statements again.");
  }
  function setRows(rows) {
    invalidate();
    var body = $("sc-body"); body.innerHTML = "";
    rows.forEach(function (r) { body.appendChild(makeRow(r)); });
    if (!rows.length) body.appendChild(makeRow());
    renumber();
  }
  function isBlankRow(r) { return !r.some(function (x) { return String(x).trim(); }); }
  function loadText(text) {
    var t = parseTable(text);
    if (!t.rows.length) { msg("Nothing to load: no rows were found in the text."); return; }
    var existing = getRows().filter(function (r) { return !isBlankRow(r); });
    if (existing.length + t.rows.length > MAX_ROWS) { msg("Not loaded: that would be more than " + MAX_ROWS + " rows. Split the set into smaller parts."); return; }
    setRows(existing.concat(t.rows));
    msg("Loaded " + t.rows.length + " row" + (t.rows.length === 1 ? "" : "s") + (t.headerSkipped ? " (header row skipped)" : "") + ". Check the table, then press Check statements.");
  }
  function msg(s) { $("sc-msg").textContent = s; }
  function expectedList() { return $("sc-expected").value.split(/\r?\n/).map(normLabel).filter(Boolean); }

  function run() {
    var rows = getRows();
    var trs = $("sc-body").children;
    var res = analyze(rows, { dateFmt: $("sc-datefmt").value, numFmt: $("sc-numfmt").value, reviewFrom: $("sc-from").value, reviewTo: $("sc-to").value, expected: expectedList() });
    lastResult = res; msg(""); $("sc-copymsg").textContent = ""; $("sc-copybox").classList.add("hidden");
    var bad = {}; res.errors.forEach(function (e) { if (e.row) bad[e.row] = e.message; });
    for (var i = 0; i < trs.length; i++) {
      var st = trs[i].children[6], blank = isBlankRow(rows[i]);
      st.textContent = blank ? "" : bad[i + 1] ? "Error" : "Read";
      st.className = "sc-st" + (bad[i + 1] ? " sc-bad" : "");
      trs[i].classList.toggle("sc-errrow", !!bad[i + 1]);
    }
    render(res);
  }

  var CELL = { complete: ["✓", "complete", "sc-c-ok"], partial: ["◐", "partial", "sc-c-part"], missing: ["✗", "missing", "sc-c-miss"], outside: ["–", "outside", "sc-c-out"] };
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function render(res) {
    var h = [], hasReview = res.review && (res.review.from !== null || res.review.to !== null);
    h.push('<div class="sc-sum sc-' + res.status + '" role="status"><p class="sc-head">' + esc(res.headline) + "</p><p>" + esc(res.scope) + "</p>");
    if (res.statements.length) {
      var c = res.summary;
      h.push('<ul class="sc-list"><li>' + res.statements.length + " statement row" + (res.statements.length === 1 ? "" : "s") + " read in " + res.accounts.filter(function (a) { return a.statements.length; }).length + " account" + (res.accounts.filter(function (a) { return a.statements.length; }).length === 1 ? "" : "s") + "; " + res.errors.length + " unreadable.</li>" +
        "<li>Dates not covered: " + (c.gaps + c.startEnd) + " period" + (c.gaps + c.startEnd === 1 ? "" : "s") + ", " + c.gapDays + " day" + (c.gapDays === 1 ? "" : "s") + " in total. Expected accounts with no statements: " + c.noAccount + ".</li>" +
        "<li>Overlaps: " + c.overlaps + ". Duplicate periods: " + c.duplicates + ". Same period with different balances: " + c.conflicts + ".</li>" +
        "<li>Closing balance equal to next opening balance: " + c.passed + " of " + c.checked + " checked. Differences: " + c.mismatches + ". Not checked (gap, duplicate, overlap or blank balance): " + c.notChecked + ".</li></ul>");
    }
    h.push("</div>");
    if (res.errors.length || res.optionErrors.length) {
      h.push('<h3 class="sc-h">Errors</h3><table class="sc-t"><thead><tr><th>Row</th><th>Problem</th></tr></thead><tbody>');
      res.optionErrors.forEach(function (e) { h.push("<tr><td>Settings</td><td>" + esc(e) + "</td></tr>"); });
      res.errors.forEach(function (e) { h.push("<tr><td>" + (e.row === null ? "All" : e.row) + "</td><td>" + esc(e.message) + (e.values ? '<br><span class="sc-raw">Entered: ' + esc(e.values.join(" | ")) + "</span>" : "") + "</td></tr>"); });
      h.push("</tbody></table>");
    }
    if (res.gridSkipped) h.push('<p class="sc-fine">The account-by-month grid is not shown because it would be too large. The results below are still complete.</p>');
    if (res.grid) {
      h.push('<h3 class="sc-h">Account by month</h3><p class="sc-legend">✓ complete &nbsp; ◐ partial (days covered / days in the month checked) &nbsp; ✗ missing &nbsp; – outside the ' + (hasReview ? "review dates" : "first to last statement") + '</p>');
      h.push('<div class="sc-scroll"><table class="sc-t sc-grid"><caption class="sc-cap">Coverage by account and month</caption><thead><tr><th scope="col">Account</th>');
      res.grid.months.forEach(function (k) { h.push('<th scope="col">' + MON[+k.slice(5) - 1] + " " + k.slice(0, 4) + "</th>"); });
      h.push("</tr></thead><tbody>");
      res.grid.rows.forEach(function (r) {
        h.push('<tr><th scope="row">' + esc(r.account) + "</th>");
        r.cells.forEach(function (cell) {
          var d = CELL[cell.status], t = d[0] + " " + (cell.status === "partial" ? cell.covered + "/" + cell.total + " d" : d[1]);
          h.push('<td class="' + d[2] + '">' + esc(t) + "</td>");
        });
        h.push("</tr>");
      });
      h.push("</tbody></table></div>");
    }
    if (res.issues.length) {
      h.push('<h3 class="sc-h">Issues and notes</h3><div class="sc-scroll"><table class="sc-t"><thead><tr><th>Type</th><th>Account</th><th>Rows</th><th>From</th><th>To</th><th>Days</th><th>Detail</th></tr></thead><tbody>');
      res.issues.forEach(function (x) {
        var showTo = !/^continuity_/.test(x.type);
        h.push("<tr><td>" + esc(typeLabel(x.type)) + "</td><td>" + esc(x.account) + "</td><td>" + esc((x.rows || []).join(", ")) + "</td><td>" + (x.from !== null && x.from !== undefined && showTo ? iso(x.from) : "") + "</td><td>" + (x.to !== null && x.to !== undefined && showTo ? iso(x.to) : "") + "</td><td>" + (x.days === null || x.days === undefined ? "" : x.days) + "</td><td>" + esc(x.message) + "</td></tr>");
      });
      h.push("</tbody></table></div>");
    }
    h.push('<p class="sc-fine">This tool only checks the dates and balances typed in. It does not prove that documents are authentic or complete, and it is not legal or accounting advice.</p>');
    $("sc-results").innerHTML = h.join("");
    $("sc-actions").classList.toggle("hidden", !res.statements.length && !res.errors.length);
    $("sc-results-wrap").classList.remove("hidden");
  }

  function download() {
    if (!lastResult) run();
    var blob = new Blob(["﻿" + toCSV(lastResult)], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = "statement-check.csv"; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function copyList() {
    if (!lastResult) run();
    var text = missingText(lastResult), done = function () { $("sc-copymsg").textContent = "Copied to the clipboard."; };
    var fallback = function () {
      var ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.top = "0"; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); done(); } catch (e) { $("sc-copymsg").textContent = "Copy was blocked by the browser. Select the text in the box below and copy it."; $("sc-copybox").value = text; $("sc-copybox").classList.remove("hidden"); }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
  }
  function clearAll() {
    setRows([]); ["sc-from", "sc-to", "sc-paste"].forEach(function (id) { $(id).value = ""; }); $("sc-expected").value = "";
    $("sc-datefmt").value = "auto"; $("sc-numfmt").value = "auto"; $("sc-file").value = "";
    $("sc-results").innerHTML = ""; $("sc-results-wrap").classList.add("hidden"); $("sc-copymsg").textContent = ""; $("sc-copybox").classList.add("hidden"); $("sc-copybox").value = "";
    lastResult = null; msg("Everything was cleared from this page.");
  }
  function sample() {
    var s = [
      ["Example Checking (USD)", "2026-01-01", "2026-01-31", "1000.00", "1250.00"],
      ["Example Checking (USD)", "2026-02-01", "2026-02-28", "1250.00", "1100.50"],
      ["Example Checking (USD)", "2026-04-01", "2026-04-30", "1180.50", "1300.00"],
      ["Example Checking (USD)", "2026-05-01", "2026-05-31", "1300.00", "1295.00"],
      ["Example Checking (USD)", "2026-06-01", "2026-06-30", "1290.00", "1400.00"],
      ["Example Savings (USD)", "2026-01-15", "2026-02-14", "5000.00", "5010.00"],
      ["Example Savings (USD)", "2026-02-15", "2026-03-14", "5010.00", "5020.00"],
      ["Example Savings (USD)", "2026-03-15", "2026-04-14", "5020.00", "5030.00"]
    ];
    setRows(s);
    $("sc-datefmt").value = "auto"; $("sc-numfmt").value = "auto"; $("sc-from").value = "2026-01-01"; $("sc-to").value = "2026-06-30";
    $("sc-expected").value = "Example Checking (USD)\nExample Savings (USD)\nExample Card (USD)";
    run(); msg("Fictional sample loaded. Every name, date and amount is made up.");
  }

  document.addEventListener("DOMContentLoaded", function () {
    setRows([]);
    $("sc-add").addEventListener("click", function () {
      if ($("sc-body").children.length >= MAX_ROWS) { msg("The limit is " + MAX_ROWS + " rows."); return; }
      $("sc-body").appendChild(makeRow()); renumber(); var l = $("sc-body").lastChild.querySelector("input"); l.focus();
    });
    $("sc-body").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("button[data-rm]") : null; if (!b) return;
      var tr = b.parentNode.parentNode, next = tr.nextSibling || tr.previousSibling;
      invalidate(); tr.remove(); if (!$("sc-body").children.length) $("sc-body").appendChild(makeRow());
      renumber(); var f = next && next.querySelector ? next.querySelector("input") : null; if (f) f.focus();
    });
    $("sc-body").addEventListener("input", invalidate);
    ["sc-datefmt", "sc-numfmt", "sc-from", "sc-to", "sc-expected"].forEach(function (id) {
      $(id).addEventListener("input", invalidate); $(id).addEventListener("change", invalidate);
    });
    $("sc-body").addEventListener("keydown", function (e) {
      if (e.key !== "Enter" || e.target.tagName !== "INPUT") return;
      e.preventDefault();
      var tr = e.target.parentNode.parentNode, c = e.target.getAttribute("data-c"), nx = tr.nextSibling;
      if (!nx) { if ($("sc-body").children.length >= MAX_ROWS) return; $("sc-body").appendChild(makeRow()); renumber(); nx = tr.nextSibling; }
      nx.querySelector('input[data-c="' + c + '"]').focus();
    });
    $("sc-body").addEventListener("paste", function (e) {
      var t = (e.clipboardData || window.clipboardData).getData("text");
      if (/[\t\n]/.test(t.replace(/\n$/, ""))) { e.preventDefault(); loadText(t); }
    });
    $("sc-loadpaste").addEventListener("click", function () { loadText($("sc-paste").value); $("sc-paste").value = ""; });
    $("sc-file").addEventListener("change", function (e) {
      var f = e.target.files[0]; if (!f) return;
      e.target.value = ""; // so the same file can be chosen again after a fix
      if (f.size > MAX_FILE_BYTES) { msg("Not loaded: the file is larger than 5 MB."); return; }
      var rd = new FileReader();
      rd.onload = function () { loadText(String(rd.result)); };
      rd.onerror = function () { msg("The file could not be read."); };
      rd.readAsText(f, "utf-8");
    });
    $("sc-sample").addEventListener("click", function (e) { e.preventDefault(); sample(); });
    $("sc-check").addEventListener("click", run);
    $("sc-clear").addEventListener("click", clearAll);
    $("sc-csv").addEventListener("click", download);
    $("sc-copy").addEventListener("click", copyList);
    $("sc-print").addEventListener("click", function () { if (!lastResult) run(); window.print(); });
  });
})();
