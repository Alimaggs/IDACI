/* IDACI postcode lookup: everything runs in the browser. */
(function () {
  "use strict";

  // Special LSOA codes written by scripts/build_data.py
  var SPECIAL = {
    65530: "Postcode has no LSOA (e.g. large user or PO box)",
    65531: "Channel Islands: not covered by IDACI (England only)",
    65532: "Isle of Man: not covered by IDACI (England only)",
    65533: "Wales: not covered by IDACI (England only)",
    65534: "Scotland: not covered by IDACI (England only)",
    65535: "Northern Ireland: not covered by IDACI (England only)"
  };
  var TERMINATED_BIT = 0x8000;
  var FALLBACK_BIT = 0x4000; // postcode not in the GOV.UK file; LSOA from newer ONS data
  var INWARD_MASK = 0x1FFF;
  var POSTCODE_RE = /^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/;
  var ADDED_HEADERS = [
    "Postcode (cleaned)",
    "Match status",
    "LSOA code (2021)",
    "LSOA name (2021)",
    "Local authority (2024)",
    "IDACI score",
    "IDACI rank (1 = most deprived)",
    "IDACI decile (1 = most deprived 10%)",
    "Compared with England (GOV.UK wording)"
  ];
  var LSOA_COUNT = 33755;
  var LSOA_COUNT_2019 = 32844;
  var NEWER_THAN_2019_BIT = 0x2000; // postcode introduced after the IoD2019 data
  // Bump when docs/data is rebuilt so browsers fetch the new files.
  var DATA_VERSION = "2";

  // The sentence the GOV.UK Local Deprivation Explorer shows for a rank, e.g.
  // "Less deprived than 72% of neighbourhoods". Areas in the more deprived half
  // are described by how many are less deprived, and vice versa. GOV.UK rounds
  // to the nearest whole number but never shows 100% (it caps at 99%).
  function govukWording(rank) {
    var pct = function (x) { return Math.min(99, Math.round(x / LSOA_COUNT * 100)); };
    if (rank <= LSOA_COUNT / 2) {
      return "More deprived than " + pct(LSOA_COUNT - rank) + "% of neighbourhoods";
    }
    return "Less deprived than " + pct(rank - 1) + "% of neighbourhoods";
  }

  // The single-postcode "2019" line. ranks is the IDACI 2019 rank of the 2011
  // neighbourhood this area came from, or a list when it was formed from
  // several. The 2019 decile follows from the rank (checked in build_data.py).
  function idaci2019Line(ranks, newerPostcode) {
    if (ranks === undefined || (Array.isArray(ranks) && !ranks.length)) return "";
    var list = Array.isArray(ranks) ? ranks : [ranks];
    var dec = list.map(function (r) { return Math.ceil(r * 10 / LSOA_COUNT_2019); });
    var lo = Math.min.apply(null, dec), hi = Math.max.apply(null, dec);
    var words = ["", "one", "two", "three", "four", "five", "six"];
    var n = words[list.length] || String(list.length);
    var text;
    if (list.length === 1) {
      text = "decile " + lo + " (rank " + list[0].toLocaleString() + " out of " + LSOA_COUNT_2019.toLocaleString() + ").";
    } else if (lo === hi) {
      text = "decile " + lo + ". This area was formed from parts of " + n + " 2019 neighbourhoods, all in that decile.";
    } else {
      text = "decile " + lo + "–" + hi + ". This area was formed from parts of " + n +
        " 2019 neighbourhoods, which were in different deciles.";
    }
    if (newerPostcode) text += " The postcode itself is newer than the 2019 data.";
    return text;
  }

  function blanks(pretty, status) { return [pretty, status, "", "", "", "", "", "", ""]; }

  var $ = function (id) { return document.getElementById(id); };
  var state = { workbook: null, fileName: "", isCsv: false, rows: null, output: null };
  var lsoaPromise = null;
  var areaCache = {};

  // ---------- data loading ----------
  function loadLsoas() {
    if (!lsoaPromise) {
      lsoaPromise = fetch("data/lsoa.json?v=" + DATA_VERSION).then(function (r) {
        if (!r.ok) throw new Error("Could not load IDACI data (" + r.status + ")");
        return r.json();
      }).then(function (j) { return j.rows; });
    }
    return lsoaPromise;
  }

  function loadArea(area) {
    if (!areaCache[area]) {
      areaCache[area] = fetch("data/pc/" + area + ".bin?v=" + DATA_VERSION).then(function (r) {
        if (r.status === 404) return null; // unknown postcode area
        if (!r.ok) throw new Error("Could not load postcode data for " + area + " (" + r.status + ")");
        return r.arrayBuffer().then(parseArea);
      });
    }
    return areaCache[area];
  }

  function parseArea(buf) {
    var view = new DataView(buf);
    var bytes = new Uint8Array(buf);
    var pos = 0;
    var n = view.getUint16(pos, true); pos += 2;
    var districts = {};
    for (var d = 0; d < n; d++) {
      var len = bytes[pos++];
      var outward = String.fromCharCode.apply(null, bytes.subarray(pos, pos + len)); pos += len;
      var count = view.getUint32(pos, true); pos += 4;
      districts[outward] = { offset: pos, count: count };
      pos += count * 4;
    }
    return { view: view, districts: districts };
  }

  function inwardIndex(inward) {
    return (inward.charCodeAt(0) - 48) * 676 + (inward.charCodeAt(1) - 65) * 26 + (inward.charCodeAt(2) - 65);
  }

  // Binary search within an outward code's sorted entries.
  function findInArea(area, outward, inward) {
    var dist = area && area.districts[outward];
    if (!dist) return null;
    var target = inwardIndex(inward);
    var lo = 0, hi = dist.count - 1, v = area.view;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var key = v.getUint16(dist.offset + mid * 4, true);
      var k = key & INWARD_MASK;
      if (k === target) return {
        lsoa: v.getUint16(dist.offset + mid * 4 + 2, true),
        terminated: !!(key & TERMINATED_BIT),
        fallback: !!(key & FALLBACK_BIT),
        newerThan2019: !!(key & NEWER_THAN_2019_BIT)
      };
      if (k < target) lo = mid + 1; else hi = mid - 1;
    }
    return null;
  }

  // ---------- postcode handling ----------
  function cleanPostcode(value) {
    if (value === null || value === undefined) return null;
    var s = String(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
    return POSTCODE_RE.test(s) ? s : null;
  }

  function formatPostcode(clean) { return clean.slice(0, -3) + " " + clean.slice(-3); }
  function areaOf(clean) { return clean.match(/^[A-Z]+/)[0]; }

  function detectColumn(rows) {
    var header = rows[0] || [];
    for (var i = 0; i < header.length; i++) {
      if (/post\s*code|^pcd|^pc$|zip/i.test(String(header[i] || ""))) return i;
    }
    // Fall back to the column with the most valid-looking postcodes.
    var best = -1, bestCount = 0, sample = rows.slice(1, 301);
    for (var c = 0; c < header.length; c++) {
      var count = 0;
      for (var r = 0; r < sample.length; r++) if (cleanPostcode(sample[r][c])) count++;
      if (count > bestCount) { best = c; bestCount = count; }
    }
    return best;
  }

  // ---------- UI helpers ----------
  function setStatus(msg, isError) {
    var el = $("status");
    el.textContent = msg || "";
    el.className = "status" + (isError ? " error" : "");
  }

  function columnLabel(i) {
    var s = "";
    i++;
    while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
    return s;
  }

  // ---------- file handling ----------
  function handleFile(file) {
    if (!file) return;
    state.fileName = file.name;
    state.isCsv = /\.csv$/i.test(file.name);
    $("file-name").textContent = file.name;
    $("step-results").hidden = true;
    setStatus("Reading " + file.name + "…");
    loadLsoas().catch(function () {}); // start loading data in the background

    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var data = new Uint8Array(e.target.result);
        state.workbook = XLSX.read(data, { type: "array", cellDates: true, raw: state.isCsv, codepage: 65001 });
      } catch (err) {
        setStatus("Sorry, that file couldn't be read. Is it a CSV or Excel file?", true);
        return;
      }
      var names = state.workbook.SheetNames;
      var sel = $("sheet");
      sel.innerHTML = "";
      names.forEach(function (n) { var o = document.createElement("option"); o.value = n; o.textContent = n; sel.appendChild(o); });
      $("sheet-wrap").hidden = names.length < 2;
      selectSheet(names[0]);
      $("step-options").hidden = false;
      setStatus("");
    };
    reader.onerror = function () { setStatus("Sorry, that file couldn't be read.", true); };
    reader.readAsArrayBuffer(file);
  }

  function selectSheet(name) {
    var ws = state.workbook.Sheets[name];
    var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true, blankrows: false });
    state.sheetName = name;
    state.rows = rows;
    var header = rows[0] || [];
    var sel = $("column");
    sel.innerHTML = "";
    header.forEach(function (h, i) {
      var o = document.createElement("option");
      o.value = i;
      o.textContent = columnLabel(i) + ": " + (String(h).trim() || "(no heading)");
      sel.appendChild(o);
    });
    var detected = detectColumn(rows);
    if (detected >= 0) sel.value = detected;
    $("column-hint").textContent = rows.length < 2
      ? "This sheet looks empty."
      : (rows.length - 1).toLocaleString() + " rows found. " +
        (detected >= 0 ? "We picked the column that looks like postcodes; change it if that's wrong." : "Pick the column that holds the postcodes.");
    $("run").disabled = rows.length < 2 || header.length === 0;
  }

  // ---------- lookup ----------
  function run() {
    var col = parseInt($("column").value, 10);
    var rows = state.rows;
    $("run").disabled = true;
    setStatus("Loading postcode data…");

    var cleaned = [];
    var areas = {};
    for (var r = 1; r < rows.length; r++) {
      var c = cleanPostcode(rows[r][col]);
      cleaned[r] = c;
      if (c) areas[areaOf(c)] = true;
    }

    var areaNames = Object.keys(areas);
    Promise.all([loadLsoas()].concat(areaNames.map(loadArea))).then(function (res) {
      var lsoas = res[0];
      var loaded = {};
      areaNames.forEach(function (a, i) { loaded[a] = res[i + 1]; });

      var counts = { matched: 0, terminated: 0, fallback: 0, outside: 0, notFound: 0, invalid: 0, blank: 0 };
      var out = [rows[0].concat(ADDED_HEADERS)];
      var width = rows[0].length;

      for (var r = 1; r < rows.length; r++) {
        var row = rows[r].slice();
        while (row.length < width) row.push("");
        var raw = rows[r][col];
        var c = cleaned[r];
        var added;
        if (raw === "" || raw === null || raw === undefined || String(raw).trim() === "") {
          counts.blank++;
          added = blanks("", "No postcode");
        } else if (!c) {
          counts.invalid++;
          added = blanks("", "Not a valid postcode");
        } else {
          var hit = findInArea(loaded[areaOf(c)], c.slice(0, -3), c.slice(-3));
          var pretty = formatPostcode(c);
          if (!hit) {
            counts.notFound++;
            added = blanks(pretty, "Postcode not found");
          } else if (SPECIAL[hit.lsoa]) {
            counts.outside++;
            added = blanks(pretty, SPECIAL[hit.lsoa]);
          } else {
            var l = lsoas[hit.lsoa];
            counts.matched++;
            if (hit.terminated) counts.terminated++;
            if (hit.fallback) counts.fallback++;
            var status = hit.fallback ? "Matched (new postcode, not yet on the GOV.UK explorer)"
              : hit.terminated ? "Matched (postcode no longer in use)" : "Matched";
            added = [pretty, status, l[0], l[1], l[2], l[3], l[4], l[5], govukWording(l[4])];
          }
        }
        out.push(row.concat(added));
      }

      state.output = out;
      state.addedFrom = width;
      showResults(counts, rows.length - 1);
      setStatus("");
    }).catch(function (err) {
      setStatus(err.message + ". If you opened this page straight from your computer, it needs to be served from a web server (see README).", true);
    }).then(function () { $("run").disabled = false; });
  }

  // ---------- single postcode ----------
  function quickLookup(e) {
    e.preventDefault();
    var box = $("quick-result");
    var raw = $("quick-input").value;
    var c = cleanPostcode(raw);
    box.hidden = false;
    box.innerHTML = "";
    var msg = function (text, cls) {
      var p = document.createElement("p");
      p.className = "msg " + (cls || "");
      p.textContent = text;
      box.appendChild(p);
    };
    if (!c) { msg(raw.trim() ? "That doesn't look like a UK postcode. Check it and try again." : "Type a postcode first.", "bad"); return; }

    $("quick-go").disabled = true;
    msg("Looking up " + formatPostcode(c) + "…");
    Promise.all([loadLsoas(), loadArea(areaOf(c))]).then(function (res) {
      box.innerHTML = "";
      var pretty = formatPostcode(c);
      var hit = findInArea(res[1], c.slice(0, -3), c.slice(-3));
      if (!hit) { msg(pretty + " wasn't found. It may be mistyped, or too new to be listed.", "bad"); return; }
      if (SPECIAL[hit.lsoa]) { msg(pretty + ": " + SPECIAL[hit.lsoa], "warn"); return; }
      var l = res[0][hit.lsoa];
      showQuick(pretty, l, hit);
    }).catch(function (err) {
      box.innerHTML = "";
      msg(err.message, "bad");
    }).then(function () { $("quick-go").disabled = false; });
  }

  function showQuick(pretty, l, hit) {
    var box = $("quick-result");
    var where = document.createElement("p");
    where.className = "where";
    where.innerHTML = "<span></span> is in <b></b>, <span></span> (<span></span>).";
    var spans = where.querySelectorAll("span");
    spans[0].textContent = pretty;
    where.querySelector("b").textContent = l[1];
    spans[1].textContent = l[2];
    spans[2].textContent = l[0];
    box.appendChild(where);

    var stats = document.createElement("div");
    stats.className = "summary";
    [
      [String(l[5]), "IDACI decile (1 = most deprived 10%)", "stat decile-stat d" + l[5]],
      [(l[3] * 100).toFixed(1) + "%", "of children are in income-deprived families (IDACI score " + l[3].toFixed(3) + ")"],
      [l[4].toLocaleString(), "IDACI rank out of 33,755 (1 = most deprived)"]
    ].forEach(function (s) {
      var d = document.createElement("div");
      d.className = s[2] || "stat";
      d.innerHTML = "<b></b><span></span>";
      d.querySelector("b").textContent = s[0];
      d.querySelector("span").textContent = s[1];
      stats.appendChild(d);
    });
    box.appendChild(stats);

    var compare = document.createElement("p");
    compare.className = "govuk-compare";
    compare.innerHTML = "<b></b> in England";
    compare.querySelector("b").textContent = govukWording(l[4]);
    box.appendChild(compare);

    var bar = document.createElement("div");
    bar.className = "decile-bar";
    bar.setAttribute("aria-hidden", "true");
    for (var i = 1; i <= 10; i++) {
      var seg = document.createElement("span");
      seg.textContent = i;
      if (i === l[5]) seg.className = "on";
      bar.appendChild(seg);
    }
    box.appendChild(bar);
    var ends = document.createElement("div");
    ends.className = "decile-ends";
    ends.innerHTML = "<span>← More deprived</span><span>Less deprived →</span>";
    box.appendChild(ends);

    var then = idaci2019Line(l[6], hit.newerThan2019);
    if (then) {
      var p2019 = document.createElement("p");
      p2019.className = "then-2019";
      p2019.innerHTML = "<b>2019:</b> <span></span>";
      p2019.querySelector("span").textContent = then;
      box.appendChild(p2019);
    }

    var link = document.createElement("p");
    link.className = "govuk-link";
    var a = document.createElement("a");
    a.href = "https://deprivation.communities.gov.uk/about-your-neighbourhood/" + encodeURIComponent(l[0]);
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "See " + l[1] + " on the Local Deprivation Explorer";
    link.appendChild(a);
    box.appendChild(link);

    if (hit.fallback || hit.terminated) {
      var n = document.createElement("p");
      n.className = "note";
      n.textContent = hit.fallback
        ? "This postcode is too new for the GOV.UK explorer, so it was matched using newer ONS postcode data."
        : "This postcode is no longer in use. It was matched to the area it used to belong to.";
      box.appendChild(n);
    }
  }

  function showResults(counts, total) {
    var stats = [
      ["ok", counts.matched, "matched"],
      ["warn", counts.outside, "outside England"],
      ["bad", counts.notFound + counts.invalid, "not found or invalid"],
      ["", counts.blank, "blank"]
    ];
    var s = $("summary");
    s.innerHTML = "";
    stats.forEach(function (st) {
      if (st[0] === "" && !st[1]) return;
      var d = document.createElement("div");
      d.className = "stat " + st[0];
      d.innerHTML = "<b></b><span></span>";
      d.querySelector("b").textContent = st[1].toLocaleString();
      d.querySelector("span").textContent = st[2];
      s.appendChild(d);
    });
    if (counts.terminated) {
      var t = document.createElement("p");
      t.className = "hint";
      t.style.gridColumn = "1 / -1";
      t.textContent = counts.terminated.toLocaleString() + " matched postcode" + (counts.terminated === 1
        ? " is no longer in use; it was matched to the area it used to belong to."
        : "s are no longer in use; they were matched to the area they used to belong to.");
      s.appendChild(t);
    }
    if (counts.fallback) {
      var nf = document.createElement("p");
      nf.className = "hint";
      nf.style.gridColumn = "1 / -1";
      nf.textContent = counts.fallback.toLocaleString() + " postcode" + (counts.fallback === 1 ? " is" : "s are") + " too new for the GOV.UK explorer; we matched " + (counts.fallback === 1 ? "it" : "them") + " using newer ONS postcode data.";
      s.appendChild(nf);
    }
    renderPreview();
    $("step-results").hidden = false;
    $("step-results").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function renderPreview() {
    var out = state.output, table = $("preview"), limit = 25;
    table.innerHTML = "";
    var thead = document.createElement("thead"), tr = document.createElement("tr");
    out[0].forEach(function (h, i) {
      var th = document.createElement("th");
      th.textContent = h;
      if (i >= state.addedFrom) th.className = "added";
      tr.appendChild(th);
    });
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    out.slice(1, limit + 1).forEach(function (row) {
      var tr = document.createElement("tr");
      row.forEach(function (v) {
        var td = document.createElement("td");
        if (v instanceof Date) v = v.toLocaleDateString();
        if (typeof v === "number") td.className = "num";
        td.textContent = v;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    $("preview-note").textContent = out.length - 1 > limit ? "(first " + limit + " of " + (out.length - 1).toLocaleString() + " rows)" : "";
  }

  // ---------- download ----------
  function baseName() { return state.fileName.replace(/\.[^.]+$/, "") + " - IDACI"; }

  function downloadXlsx() {
    var wb = XLSX.utils.book_new();
    var ws = XLSX.utils.aoa_to_sheet(state.output, { cellDates: true });
    ws["!cols"] = state.output[0].map(function (h, i) { return { wch: i >= state.addedFrom ? Math.max(14, String(h).length + 2) : 14 }; });
    ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: state.output.length - 1, c: state.output[0].length - 1 } }) };
    // Format the score as 0.000
    var scoreCol = state.addedFrom + 5;
    for (var r = 1; r < state.output.length; r++) {
      var cell = ws[XLSX.utils.encode_cell({ r: r, c: scoreCol })];
      if (cell && cell.t === "n") cell.z = "0.000";
    }
    XLSX.utils.book_append_sheet(wb, ws, (state.sheetName || "Sheet1").slice(0, 31));
    XLSX.writeFile(wb, baseName() + ".xlsx", { compression: true });
  }

  function downloadCsv() {
    var ws = XLSX.utils.aoa_to_sheet(state.output, { cellDates: true });
    var csv = XLSX.utils.sheet_to_csv(ws, { blankrows: false });
    var blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = baseName() + ".csv";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // ---------- wiring ----------
  $("file").addEventListener("change", function (e) { handleFile(e.target.files[0]); });
  $("sheet").addEventListener("change", function (e) { selectSheet(e.target.value); $("step-results").hidden = true; });
  $("column").addEventListener("change", function () { $("step-results").hidden = true; });
  $("run").addEventListener("click", run);
  $("quick-form").addEventListener("submit", quickLookup);
  $("dl-xlsx").addEventListener("click", downloadXlsx);
  $("dl-csv").addEventListener("click", downloadCsv);

  var drop = $("drop");
  ["dragenter", "dragover"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("over"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("over"); });
  });
  drop.addEventListener("drop", function (e) { handleFile(e.dataTransfer.files[0]); });

  // "Last updated": the newest server date of the page's own files, which the host
  // sets when a changed file is deployed. Shown in UK time; hidden if unavailable.
  (function showLastUpdated() {
    var el = $("last-updated");
    if (!el || !window.fetch) return;
    var files = [location.pathname, "app.js", "style.css"];
    Promise.all(files.map(function (f) {
      return fetch(f, { method: "HEAD", cache: "no-store" })
        .then(function (r) { return Date.parse(r.headers.get("Last-Modified")) || 0; })
        .catch(function () { return 0; });
    })).then(function (times) {
      var newest = Math.max.apply(null, times);
      if (!newest) return;
      var when = new Date(newest), uk = { timeZone: "Europe/London" };
      var day = when.toLocaleDateString("en-GB", Object.assign({ day: "numeric", month: "long", year: "numeric" }, uk));
      var time = when.toLocaleTimeString("en-GB", Object.assign({ hour: "numeric", minute: "2-digit", hour12: true }, uk))
        .replace(/\s/g, "").toLowerCase();
      el.textContent = "Last updated " + day + " at " + time;
      el.hidden = false;
    });
  })();
})();
