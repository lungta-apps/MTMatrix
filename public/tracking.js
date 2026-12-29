// MTMatrix — Parcel tracking (construction tracking).
//
// A "tracking set" is a group of parcels the user picked: select parcels on the map (click, Box or Polygon), click
// Track and name the set. Those parcels — and only those — make up the set. Each member starts white (the base
// color); the user paints members with legend colors (Foundation, Framing, …), tags them with short labels whose
// meaning the user writes down (e.g. NQ = Non-qual), and keeps dated notes. Every status change is kept as history.
//
// Everything is saved in THIS browser (IndexedDB), so each person who opens the site has their own tracking data.
// Signing in (username + password, see "Account sync" below and sync.js) also keeps the sets in an account on the
// server so they show up on other devices. Export / Import of a backup file still works either way.
//
// Hooks into index.html through window.MTCore (map, parcel layer, helpers). index.html calls back into
// window.MTTrack when tracking mode is on: parcel clicks, right-clicks, Box/Polygon areas, parcel loads, and
// whenever the selected parcels change.
(function(){
  "use strict";
  var C = window.MTCore;
  if(!C || !window.L) return;
  var map = C.map, esc = C.esc, norm = C.norm, toast = C.showToast;

  // ---------- Storage (IndexedDB: one record per tracking set) ----------
  var DB_NAME = "mtmatrix-tracking", STORE = "sets";
  var dbPromise = null, storageOk = !!window.indexedDB;
  function openDb(){
    if(!dbPromise) dbPromise = new Promise(function(resolve, reject){
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function(){ req.result.createObjectStore(STORE, {keyPath: "id"}); };
      req.onsuccess = function(){ resolve(req.result); };
      req.onerror = function(){ reject(req.error); };
    });
    return dbPromise;
  }
  function dbRun(mode, fn){
    return openDb().then(function(db){
      return new Promise(function(resolve, reject){
        var t = db.transaction(STORE, mode), req = fn(t.objectStore(STORE));
        t.oncomplete = function(){ resolve(req ? req.result : undefined); };
        t.onerror = t.onabort = function(){ reject(t.error); };
      });
    });
  }
  function dbAll(){ return dbRun("readonly", function(s){ return s.getAll(); }); }
  function dbPut(set){ return dbRun("readwrite", function(s){ return s.put(set); }); }
  function dbDelete(id){ return dbRun("readwrite", function(s){ return s.delete(id); }); }

  // Debounced save of the sets that changed. Ask the browser once to keep this data even when disk space runs low.
  // keepTime: housekeeping (e.g. filling in a parcel shape) that shouldn't count as an edit, so it never makes a
  // stale copy look newer than the one in the account.
  var dirty = {}, saveTimer = null, askedPersist = false;
  function save(set, keepTime){
    if(!keepTime || !set.updated) set.updated = new Date().toISOString();
    dirty[set.id] = set;
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, 250);
  }
  function flush(){
    clearTimeout(saveTimer);
    var list = Object.keys(dirty).map(function(k){ return dirty[k]; });
    dirty = {};
    queuePush(list);
    if(!list.length || !storageOk) return Promise.resolve();
    if(!askedPersist){ askedPersist = true; try{ navigator.storage && navigator.storage.persist && navigator.storage.persist(); }catch(e){} }
    return Promise.all(list.map(dbPut)).catch(function(){
      toast("Couldn't save tracking data in this browser");
    });
  }
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function(){ if(document.visibilityState === "hidden") flush(); });

  // ---------- Data ----------
  var BASE = "#ffffff";               // members with no color yet
  var DEFAULT_LEGEND = [
    ["Foundation", "#f2c14e"], ["Framing", "#4a9df8"], ["Dried in", "#b085f6"], ["Complete", "#4ed9b0"], ["Revisit", "#f06a6a"]
  ];
  var NEW_COLORS = ["#f2c14e","#4a9df8","#b085f6","#4ed9b0","#f06a6a","#e061c9","#6ae6f7","#ff8f3f","#9be15d","#8a94a6"];
  function uid(){ return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function nowIso(){ return new Date().toISOString(); }
  function plural(n, one, many){ return n + " " + (n === 1 ? one : (many || one + "s")); }
  function newSet(name){
    return { id: uid(), name: name, created: nowIso(), updated: nowIso(),
      legend: DEFAULT_LEGEND.map(function(l){ return {id: uid(), label: l[0], color: l[1]}; }),
      labels: [], parcels: {} };
  }
  // Fill in fields that older saves / backups don't have yet.
  function normSet(s){
    if(!Array.isArray(s.labels)) s.labels = [];
    Object.keys(s.parcels).forEach(function(k){
      var p = s.parcels[k];
      if(!Array.isArray(p.labels)) p.labels = [];
      if(!Array.isArray(p.notes)) p.notes = [];
      if(!Array.isArray(p.history)) p.history = [];
    });
    return s;
  }
  var sets = [], cur = null;
  var brush = "notes";               // "notes" (open the card), a legend id (paint), "lab:<id>" (label), or "erase"
  var open = false, cardKey = null, cardFeature = null, cardFresh = null, mineOpen = null;

  function legendById(id){ return cur && cur.legend.filter(function(l){ return l.id === id; })[0] || null; }
  function labelById(id){ return cur && cur.labels.filter(function(l){ return l.id === id; })[0] || null; }
  function brushLabel(){ return brush.indexOf("lab:") === 0 ? labelById(brush.slice(4)) : null; }
  function setById(id){ return sets.filter(function(s){ return s.id === id; })[0] || null; }
  function brushValid(){ return brush === "notes" || brush === "erase" || !!legendById(brush) || !!brushLabel(); }
  // id null = back to the list of sets (no set open; map clicks select parcels as usual).
  function selectSet(id, zoom){
    cur = setById(id);
    if(!brushValid()) brush = "notes";
    closeCard(); drawAll(); renderPanel(); updateHint();
    fillShapes().then(function(){ if(zoom) zoomToSet(); });
    syncRows(); C.refreshList();   // LV dates in the sidebar come from the open set
    checkDetails();
  }
  // LV date for the Properties sidebar: from the open set; with no set open, the most recent one in any set.
  function lvOf(k){
    var best = null;
    (open && cur ? [cur] : sets).forEach(function(s){
      var p = s.parcels[k];
      if(p && p.lv && (!best || p.lv > best.ymd)) best = {ymd: p.lv, set: s.name};
    });
    return best;
  }

  // What the user typed in about a parcel (p.mine: address, lot, builder; "at" = when). Kept apart from the state's
  // address, which never overwrites it. Like the LV date: from the open set, or with none open the latest in any set.
  var MINE = [["address", "Address", "e.g. 5412 Example St", 80], ["lot", "Lot & block", "e.g. Lot 3, Block 2", 60], ["builder", "Builder", "", 60]];
  function hasMine(p){ return !!p.mine && MINE.some(function(f){ return p.mine[f[0]]; }); }
  function infoOf(k){
    var best = null;
    (open && cur ? [cur] : sets).forEach(function(s){
      var p = s.parcels[k];
      if(p && hasMine(p) && (!best || String(p.mine.at) > String(best.at)))
        best = {address: p.mine.address || "", lot: p.mine.lot || "", builder: p.mine.builder || "", at: p.mine.at, set: s.name};
    });
    return best;
  }

  // While a set is open its parcels are in the Properties list (features, owner, land — same as selecting them),
  // so the sidebar shows what you're tracking. Parcels this loads are taken out again when the set is closed or
  // another set is opened; parcels the user had selected themselves are left alone.
  var autoRows = [], rowsToken = 0;
  function syncRows(){
    var token = ++rowsToken, want = {};
    if(open && cur) Object.keys(cur.parcels).forEach(function(k){ want[k] = true; });
    var drop = autoRows.filter(function(g){ return !want[norm(g)]; });
    autoRows = autoRows.filter(function(g){ return want[norm(g)]; });
    if(drop.length) C.removeMany(drop);
    if(!open || !cur) return;
    noteRows();
    var have = {};
    selRows().forEach(function(r){ have[norm(r.property.geocode)] = true; });
    var missing = Object.keys(cur.parcels).filter(function(k){ return !have[k]; }).map(function(k){ return cur.parcels[k].geocode; });
    if(!missing.length) return;
    C.addMany(missing, {quiet: true}).then(function(got){
      autoRows = autoRows.concat(got || []);
      if(token !== rowsToken) syncRows();   // another set was opened (or tracking closed) while loading: tidy up
      else { noteRows(); updateHint(); }
    });
  }

  // ---------- Heads-up when the state adds a lot's details ----------
  // New lots are tracked before the state has anything on them. p.wait says what we know about a parcel:
  //   "none" = the state had no records for it at all, "map" = only the parcel map was still blank,
  //   "done" = has details, nothing to wait for (missing = not checked yet, or it has an address already).
  // When details arrive, p.fresh is set (the date we noticed) and the lot is flagged until its card is opened.
  var DETAILS_EVERY = 5 * 60 * 1000, lastDetails = 0, checkingDetails = false;
  function arrived(p){ p.wait = "done"; p.fresh = nowIso(); }
  function freshKeys(s){ return Object.keys(s.parcels).filter(function(k){ return s.parcels[k].fresh; }); }
  // changed: the sets that got new facts; n: how many lots just got their details.
  function detailsNoted(changed, n){
    changed.forEach(function(s){ save(s, true); });
    if(!n) return;
    if(cur && changed.indexOf(cur) >= 0) drawAll();
    var el = document.getElementById("trkPanel");
    if(open && !el.querySelector("input:focus:not([readonly])")) renderPanel();   // not while someone is typing a name
    toast("The state added details for " + plural(n, "lot") + " you’re tracking");
  }
  // The open set's parcels as they load into Properties.
  function noteRows(){
    var n = 0, hit = false;
    selRows().forEach(function(r){
      var p = cur.parcels[norm(r.property.geocode)];
      if(!p) return;
      if(r.property.noDetails){ if(p.wait !== "none" && p.wait !== "done"){ p.wait = "none"; hit = true; } }
      else if(p.wait === "none"){
        arrived(p); n++; hit = true;
        if(!p.address){ p.address = rowAddress(r); p.csz = r.property.cityStateZip || ""; }
      }
    });
    if(hit) detailsNoted([cur], n);
  }
  // Every set's waiting lots, asked about together (100 per request), at most every few minutes.
  function checkDetails(){
    if(checkingDetails) return;
    var want = {}, unknown = false;
    sets.forEach(function(s){ Object.keys(s.parcels).forEach(function(k){
      var p = s.parcels[k];
      if(p.wait === "done" || (!p.wait && p.address)) return;
      want[k] = true; if(!p.wait) unknown = true;
    }); });
    var keys = Object.keys(want);
    if(!keys.length || (!unknown && Date.now() - lastDetails < DETAILS_EVERY)) return;
    checkingDetails = true; lastDetails = Date.now();
    var found = {}, chunks = [];
    for(var i = 0; i < keys.length; i += 100) chunks.push(keys.slice(i, i + 100));
    chunks.reduce(function(prev, c){
      return prev.then(function(){ return fetch("/api/has-details?geocodes=" + encodeURIComponent(c.join(","))); })
        .then(function(r){ return r.ok ? r.json() : {}; })
        .then(function(d){ Object.keys(d.parcels || {}).forEach(function(k){ found[norm(k)] = d.parcels[k]; }); });
    }, Promise.resolve()).catch(function(){}).then(function(){   // a failed check is simply tried again later
      checkingDetails = false;
      var changed = [], lots = {};
      sets.forEach(function(s){
        var hit = false;
        Object.keys(s.parcels).forEach(function(k){
          var p = s.parcels[k], f = found[k];
          if(!f || !want[k] || p.wait === "done") return;
          if(!f.details){ if(!p.wait){ p.wait = "map"; hit = true; } return; }
          if(p.wait){ arrived(p); lots[k] = true; } else p.wait = "done";
          if(!p.address && f.address){ p.address = f.address; p.csz = f.cityStateZip; }
          hit = true;
        });
        if(hit) changed.push(s);
      });
      detailsNoted(changed, Object.keys(lots).length);
    });
  }
  function clearFresh(keys){
    keys.forEach(function(k){ delete cur.parcels[k].fresh; });
    save(cur); drawAll(); renderPanel();
  }

  // ---------- Selected parcels (the Properties list) ----------
  function selRows(){ return C.rows() || []; }
  // A new lot the state has no details on yet has no address to save ("No state details yet" is only a stand-in).
  function rowAddress(r){ return r.property.noDetails ? "" : r.property.address || ""; }
  function selNotIn(s){ return selRows().filter(function(r){ return !(s && s.parcels[norm(r.property.geocode)]); }); }
  function addRows(s, rows){
    var n = 0;
    rows.forEach(function(r){
      var k = norm(r.property.geocode);
      if(!k || s.parcels[k]) return;
      var f = C.loadedFeature(k);
      s.parcels[k] = {geocode: r.property.geocode, address: rowAddress(r), csz: r.property.cityStateZip || "",
        status: null, labels: [], notes: [], history: [], shape: f ? f.geometry : null, added: nowIso()};
      if(r.property.noDetails) s.parcels[k].wait = "none";
      n++;
    });
    return n;
  }
  function createFromSelection(){
    var rows = selRows();
    if(!rows.length){ toast("Select parcels on the map first (click them, or use Box or Polygon)"); return false; }
    var n = promptName("Name the tracking set for the " + plural(rows.length, "selected parcel") + " (e.g. 2027 new construction, Billings West):", "");
    if(!n) return false;
    var s = newSet(n); addRows(s, rows); sets.push(s); save(s);
    brush = "notes"; selectSet(s.id, true);
    toast("Tracking set “" + n + "” made with " + plural(rows.length, "parcel"));
    return true;
  }
  function addSelectionToCur(){
    if(!cur) return;
    var n = addRows(cur, selNotIn(cur));
    if(!n){ toast("All selected parcels are already in “" + cur.name + "”"); return; }
    save(cur); drawAll(); renderPanel();
    fillShapes();
    toast("Added " + plural(n, "parcel") + " to “" + cur.name + "”");
  }

  // ---------- Map layers ----------
  // Members are drawn on their own clickable layer (so they show and can be clicked at any zoom). Below the
  // clickable-parcel zoom a dot marks each one so small parcels stay findable; zoomed in, labels sit on the parcel
  // and a small amber dot in a corner means the parcel has notes.
  var shapeLayer = L.layerGroup(), dotLayer = L.layerGroup(), markLayer = L.layerGroup();
  var MARKZOOM = 15;
  function styleFor(p){
    var l = legendById(p.status), c = l ? l.color : BASE;
    return {color: c, weight: 2, opacity: 1, fillColor: c, fillOpacity: 0.45};
  }
  function featureOf(key, p){
    return {type: "Feature", properties: {PARCELID: p.geocode, ADDRESS: p.address, CITYSTATEZIP: p.csz}, geometry: p.shape};
  }
  // The shape's north-east-most corner (a real vertex of its outline), for the note dot. dir -1: south-west-most.
  function cornerOf(geom, dir){
    var best = null, score = -Infinity, polys = geom.type === "Polygon" ? [geom.coordinates] : geom.type === "MultiPolygon" ? geom.coordinates : [];
    polys.forEach(function(poly){ (poly[0] || []).forEach(function(pt){
      var s = (dir || 1) * (pt[1] + 0.66 * pt[0]);      // a degree of longitude is ~2/3 of a degree of latitude in Montana
      if(s > score){ score = s; best = pt; }
    }); });
    return best ? L.latLng(best[1], best[0]) : null;
  }
  function labelText(p){
    // In the order of the set's Labels list (which the user can rearrange), not the order they were applied.
    return cur.labels.filter(function(l){ return p.labels.indexOf(l.id) >= 0; }).map(function(l){ return l.code; }).join(" · ");
  }
  function drawAll(){
    shapeLayer.clearLayers(); dotLayer.clearLayers(); markLayer.clearLayers();
    C.trackedChanged();
    if(!cur) return;
    Object.keys(cur.parcels).forEach(function(k){
      var p = cur.parcels[k];
      if(!p.shape) return;
      var feat = featureOf(k, p), gj;
      try{ gj = L.geoJSON(feat, {style: function(){ return styleFor(p); }}); }catch(e){ return; }
      // While Box / Polygon is drawing, let clicks fall through to the map so corners land on members too.
      gj.on("click", function(e){ if(C.drawing()) return; L.DomEvent.stop(e); parcelClick(feat); });
      gj.on("contextmenu", function(e){ if(e.originalEvent) L.DomEvent.preventDefault(e.originalEvent); if(C.drawing()) return; L.DomEvent.stop(e); openCard(feat); });
      gj.addTo(shapeLayer);
      if(cardKey === k) gj.eachLayer(function(l){ if(l.setStyle) l.setStyle({weight: 3.5}); });
      var l = legendById(p.status), c = gj.getBounds().getCenter();
      L.circleMarker(c, {radius: 5, color: "#03060c", weight: 1.5, fillColor: l ? l.color : BASE, fillOpacity: .95, interactive: false}).addTo(dotLayer);
      var txt = labelText(p);
      // Codes sit just under the address number (same anchor point, see .trk-lab-ic in tracking.css).
      if(txt) L.marker((C.labelPoint && C.labelPoint(p.shape)) || c, {interactive: false, keyboard: false,
        icon: L.divIcon({className: "trk-lab-ic", html: "<span>" + esc(txt) + "</span>", iconSize: null})}).addTo(markLayer);
      var corner = p.notes.length ? cornerOf(p.shape) : null;
      if(corner) L.marker(corner, {interactive: false, keyboard: false,
        icon: L.divIcon({className: "trk-note-ic", iconSize: [8, 8], iconAnchor: [11, -3]})}).addTo(markLayer);
      var low = p.fresh ? cornerOf(p.shape, -1) : null;   // new state details: a green dot in the opposite corner
      if(low) L.marker(low, {interactive: false, keyboard: false,
        icon: L.divIcon({className: "trk-note-ic trk-fresh-ic", iconSize: [8, 8], iconAnchor: [-3, 11]})}).addTo(markLayer);
    });
    layerVisibility();
  }
  function layerVisibility(){
    var z = map.getZoom();
    [[dotLayer, open && z < C.MINZOOM], [markLayer, open && z >= MARKZOOM]].forEach(function(x){
      if(x[1] && !map.hasLayer(x[0])) x[0].addTo(map);
      else if(!x[1] && map.hasLayer(x[0])) map.removeLayer(x[0]);
    });
  }
  map.on("zoomend", layerVisibility);

  // Members saved without a shape (e.g. selected by owner search while zoomed out): look their shapes up.
  var fetching = {}, noShape = {};
  function fillShapes(){
    var s = cur;
    if(!s) return Promise.resolve();
    var todo = Object.keys(s.parcels).filter(function(k){ return !s.parcels[k].shape && !fetching[k] && !noShape[k]; });
    if(!todo.length) return Promise.resolve();
    var i = 0, got = 0;
    function worker(){
      if(i >= todo.length) return Promise.resolve();
      var k = todo[i++], p = s.parcels[k];
      fetching[k] = true;
      return Promise.resolve().then(function(){ return C.shapeOf(p.geocode); }).then(function(fc){
        var f = fc && fc.features && fc.features[0];
        if(f && f.geometry){ p.shape = f.geometry; got++; } else noShape[k] = true;
      }, function(){}).then(function(){ delete fetching[k]; return worker(); });
    }
    var workers = []; for(var w = 0; w < Math.min(6, todo.length); w++) workers.push(worker());
    return Promise.all(workers).then(function(){ if(got){ save(s, true); if(s === cur) drawAll(); } });
  }

  // ---------- Painting (members only) ----------
  function keyOf(feat){ return norm(feat.properties.PARCELID); }
  function findRow(k){ return selRows().filter(function(r){ return norm(r.property.geocode) === k; })[0] || null; }
  // Keep a member's address + shape current from what the map has loaded.
  function refresh(p, feat){
    var row = findRow(keyOf(feat));
    p.address = feat.properties.ADDRESS || p.address || (row && rowAddress(row)) || "";
    p.csz = feat.properties.CITYSTATEZIP || p.csz || (row && row.property.cityStateZip) || "";
    if(feat.geometry && !p.shape) p.shape = feat.geometry;
  }
  function setStatus(p, status){
    if(p.status === status) return false;
    p.status = status;
    p.history.push({at: nowIso(), status: status});
    return true;
  }
  function setLabel(p, id, on){
    var has = p.labels.indexOf(id) >= 0;
    if(on === has) return false;
    if(on) p.labels.push(id); else p.labels = p.labels.filter(function(x){ return x !== id; });
    return true;
  }
  // labelOn: for a label brush, true = add, false = remove.
  function paint(p, labelOn){
    if(brush === "erase") return setStatus(p, null) ? 1 : 0;
    var lab = brushLabel();
    if(lab) return setLabel(p, lab.id, labelOn) ? 1 : 0;
    var l = legendById(brush);
    return l && setStatus(p, l.id) ? 1 : 0;
  }
  function parcelClick(feat){
    if(!cur) return;
    if(!keyOf(feat)){ toast("This shape has no parcel ID on Montana's map, so it can't be tracked"); return; }
    var p = cur.parcels[keyOf(feat)];
    if(brush === "notes" || !p){
      if(!p && brush !== "notes") toast("That parcel isn't in “" + cur.name + "” — right-click it to add it");
      else openCard(feat);
      return;
    }
    refresh(p, feat);
    var lab = brushLabel();
    var n = paint(p, lab ? p.labels.indexOf(lab.id) < 0 : undefined);
    if(n){ save(cur); drawAll(); renderPanel(); refreshCard(); }
  }
  function paintMany(features){
    if(!cur) return;
    if(brush === "notes"){ toast("Pick a color, label or the eraser first, then draw the area"); return; }
    var members = features.filter(function(f){ return cur.parcels[keyOf(f)]; }).map(function(f){ var p = cur.parcels[keyOf(f)]; refresh(p, f); return p; });
    if(!members.length){ toast("None of those parcels are in “" + cur.name + "”"); return; }
    var lab = brushLabel();
    // Label brush over an area: add the label, or take it off if every member there already has it.
    var labelOn = lab ? !members.every(function(p){ return p.labels.indexOf(lab.id) >= 0; }) : undefined;
    var n = 0;
    members.forEach(function(p){ n += paint(p, labelOn); });
    save(cur); drawAll(); renderPanel(); refreshCard();
    var l = legendById(brush), what = plural(n, "parcel");
    toast(brush === "erase" ? "Set " + what + " back to white"
      : lab ? (labelOn ? "Labeled " + what + " “" + lab.code + "”" : "Took “" + lab.code + "” off " + what)
      : "Painted " + what + " “" + l.label + "”");
  }

  // ---------- Parcel card (color, labels, history, dated notes) ----------
  function fmtDate(iso, withTime){
    var d = new Date(iso);
    if(isNaN(d)) return "";
    var o = {month: "short", day: "numeric", year: "numeric"};
    if(withTime){ o.hour = "numeric"; o.minute = "2-digit"; }
    return d.toLocaleString("en-US", o);
  }
  function openCard(feat){
    if(!cur) return;
    if(!keyOf(feat)){ toast("This shape has no parcel ID on Montana's map, so it can't be tracked"); return; }
    cardKey = keyOf(feat); cardFeature = feat;
    var p = cur.parcels[cardKey]; if(p) refresh(p, feat);
    if(cardFresh && cardFresh.key !== cardKey) cardFresh = null;
    if(p && p.fresh){ cardFresh = {key: cardKey, at: p.fresh}; clearFresh([cardKey]); }   // opening the card = seen
    renderCard(); drawAll();
    if(p) setTimeout(function(){ var t = document.getElementById("trkNote"); if(t) t.focus(); }, 0);
  }
  function closeCard(){
    commitMine();
    var was = cardKey; cardKey = null; cardFeature = null; cardFresh = null;
    var el = document.getElementById("trkCard"); if(el) el.hidden = true;
    if(was) drawAll();
  }
  function refreshCard(){ if(cardKey) renderCard(); }
  function todayYmd(){
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function setLv(p, ymd){
    ymd = /^\d{4}-\d{2}-\d{2}$/.test(ymd || "") ? ymd : "";
    if((p.lv || "") === ymd) return;
    if(ymd) p.lv = ymd; else delete p.lv;
    save(cur); C.refreshList();   // the Properties sidebar shows the LV date too
    // Update the card in place (re-drawing it would interrupt someone typing a date).
    var inp = document.getElementById("trkLv"), clr = document.querySelector('#trkCard [data-k="lvclear"]');
    if(inp && inp.value !== ymd) inp.value = ymd;
    if(clr) clr.hidden = !ymd;
  }
  // Saved as each box is left (or Enter), without re-drawing the card under someone who is tabbing through the boxes.
  function setMine(p, field, inp){
    var v = inp.value.replace(/\s+/g, " ").trim(), m = p.mine || {};
    inp.value = v;
    if((m[field] || "") === v) return;
    if(v) m[field] = v; else delete m[field];
    m.at = nowIso(); p.mine = m;
    if(!hasMine(p)) delete p.mine;
    save(cur); C.refreshList();   // the Properties list and the map's house numbers show it too
    var t = document.getElementById("trkAddr"); if(t) t.innerHTML = titleHtml(p, "");
    if(p.fresh) renderPanel();
  }
  // Save a box that is still being typed in before the card closes or is re-drawn (each box knows its own lot).
  function commitMine(){
    var a = document.activeElement, p = a && a.dataset && a.dataset.mine && cur && cur.parcels[a.dataset.lot];
    if(p) setMine(p, a.dataset.mine, a);
  }
  // The card's address: the state's, else the one typed in (marked), else a note that there is none.
  function titleHtml(p, addr){
    addr = (p && p.address) || addr;
    if(addr) return esc(addr);
    if(p && p.mine && p.mine.address) return '<span class="trk-mine">' + esc(p.mine.address) + '</span> <span class="trk-yours">yours</span>';
    return '<span class="trk-muted">No address on file</span>';
  }
  function renderCard(){
    commitMine();
    var el = document.getElementById("trkCard");
    if(!cardKey || !cur){ el.hidden = true; return; }
    var p = cur.parcels[cardKey], f = cardFeature;
    var addr = (p && p.address) || f.properties.ADDRESS || "", csz = (p && p.csz) || f.properties.CITYSTATEZIP || "";
    var geo = (p && p.geocode) || f.properties.PARCELID;
    var h = '<div class="trk-card-head" title="Drag to move · double-click to put it back"><span class="trk-grip" aria-hidden="true">⠿</span><div class="trk-card-title">'
      + '<div class="trk-addr" id="trkAddr">' + titleHtml(p, addr) + '</div>'
      + (csz ? '<div class="trk-muted">' + esc(csz) + '</div>' : '')
      + '<div class="trk-geo">' + esc(geo) + '</div></div>'
      + '<button class="trk-x" data-k="close" title="Close" aria-label="Close">&times;</button></div>'
      + '<div id="trkTax" hidden></div>';
    if(!p){
      h += '<p class="trk-muted trk-out">This parcel isn’t in “' + esc(cur.name) + '”.</p>'
        + '<div class="trk-row"><button class="btn primary trk-small" data-k="addone">Add it to this set</button></div>';
      el.innerHTML = h; el.hidden = false; fillTax(geo); placeCard(); return;
    }
    if(cardFresh && cardFresh.key === cardKey) h += '<div class="trk-fresh">The state added details for this lot · noticed ' + esc(fmtDate(cardFresh.at)) + '</div>';
    var status = p.status, sl = legendById(status);
    h += '<label class="trk-lbl" for="trkStatus">Color</label><div class="trk-status-row">'
      + '<span class="trk-sw" style="background:' + esc(sl ? sl.color : BASE) + '"></span>'
      + '<select id="trkStatus"><option value="">White (no color yet)</option>'
      + cur.legend.map(function(l){ return '<option value="' + esc(l.id) + '"' + (l.id === status ? " selected" : "") + '>' + esc(l.label) + '</option>'; }).join("")
      + '</select></div>';
    // LV date = the last day someone visited the property. Kept as a plain "YYYY-MM-DD" (no time zone surprises).
    h += '<label class="trk-lbl" for="trkLv">LV date · last visited</label><div class="trk-status-row">'
      + '<input type="date" id="trkLv" class="trk-date" value="' + esc(p.lv || "") + '" max="' + todayYmd() + '">'
      + '<button class="trk-link" data-k="lvtoday" title="Set the LV date to today">Today</button>'
      + '<button class="trk-link danger" data-k="lvclear" title="Clear the LV date"' + (p.lv ? '' : ' hidden') + '>Clear</button>'
      + '</div>';
    // Your info: open when there's something in it or the state has no address; otherwise a link to open it.
    if(hasMine(p) || !p.address || mineOpen === cardKey){
      h += '<div class="trk-lbl">Your info <span class="trk-yours">typed in by you</span></div><div class="trk-minebox">' + MINE.map(function(f){
        return '<label for="trkMine_' + f[0] + '">' + esc(f[1]) + '</label><input id="trkMine_' + f[0] + '" class="trk-date" data-mine="' + f[0] + '" data-lot="' + esc(cardKey) + '" maxlength="' + f[3] + '" placeholder="' + esc(f[2])
          + '" autocomplete="off" value="' + esc((p.mine && p.mine[f[0]]) || "") + '">';
      }).join("") + '</div>';
    } else h += '<div class="trk-row"><button class="trk-link" data-k="addmine">+ Add your own info</button></div>';
    h += '<div class="trk-lbl">Labels</div>';
    if(cur.labels.length){
      h += '<div class="trk-chips">' + cur.labels.map(function(l){
        var on = p.labels.indexOf(l.id) >= 0;
        return '<button class="trk-chip' + (on ? " on" : "") + '" data-k="toglab" data-id="' + esc(l.id) + '" title="' + esc(l.meaning || l.code) + (on ? " — click to remove" : " — click to add") + '">'
          + esc(l.code) + (l.meaning ? '<span>' + esc(l.meaning) + '</span>' : '') + '</button>';
      }).join("") + '</div>';
    } else h += '<div class="trk-muted">No labels yet — add them in the Tracking panel.</div>';
    var hist = p.history.slice().reverse();
    if(hist.length){
      h += '<div class="trk-lbl">History</div><ul class="trk-hist">' + hist.slice(0, 6).map(function(x, i){
        var l = legendById(x.status), idx = p.history.length - 1 - i;   // position in p.history (list is shown newest first)
        return '<li><span class="trk-dot" style="background:' + esc(l ? l.color : (x.status ? "transparent" : BASE)) + '"></span>'
          + (l ? esc(l.label) : (x.status ? '<span class="trk-muted">(deleted color)</span>' : '<span class="trk-muted">White</span>'))
          + '<span class="trk-when">' + esc(fmtDate(x.at)) + '</span>'
          + '<button class="trk-x small" data-k="delhist" data-idx="' + idx + '" data-at="' + esc(x.at) + '" title="Remove from history (doesn’t change the current color)" aria-label="Remove history entry">&times;</button></li>';
      }).join("") + (hist.length > 6 ? '<li class="trk-muted">… ' + (hist.length - 6) + ' earlier</li>' : '') + '</ul>';
    }
    h += '<label class="trk-lbl" for="trkNote">Notes</label>'
      + '<textarea id="trkNote" rows="2" placeholder="Add a note… (Ctrl+Enter to save)"></textarea>'
      + '<div class="trk-row"><button class="btn primary trk-small" data-k="addnote">Add note</button></div>';
    var notes = p.notes.slice().reverse();
    if(notes.length){
      h += '<ul class="trk-notes">' + notes.map(function(n){
        return '<li><div class="trk-note-meta">' + esc(fmtDate(n.at, true))
          + '<button class="trk-x small" data-k="delnote" data-id="' + esc(n.id) + '" title="Delete note" aria-label="Delete note">&times;</button></div>'
          + '<div class="trk-note-text">' + esc(n.text) + '</div></li>';
      }).join("") + '</ul>';
    }
    h += '<div class="trk-row end"><button class="trk-link" data-k="untrack">Remove from this set</button></div>';
    el.innerHTML = h; el.hidden = false; fillTax(geo); placeCard();
  }
  // "County tax details" link on the card (Yellowstone County only). The address comes with the parcel's
  // map shape, which isn't loaded yet when the map is zoomed out, so it may need a lookup first.
  function fillTax(geo){
    if(norm(geo).slice(0, 2) !== "03") return;
    var key = cardKey;
    function show(f){
      var el = document.getElementById("trkTax"), u = f && f.properties && f.properties.TAXURL;
      if(!u || !el || cardKey !== key) return;
      el.innerHTML = '<a class="taxlink" href="' + esc(u) + '" target="_blank" rel="noopener" title="Open this parcel on Yellowstone County’s tax site">County tax details ↗</a>';
      el.hidden = false; placeCard();
    }
    var f = C.loadedFeature(key);
    if(f) show(f);
    else Promise.resolve(C.shapeOf(geo)).then(function(fc){ show(fc && fc.features && fc.features[0]); }).catch(function(){});
  }
  function addNote(){
    var p = cur && cur.parcels[cardKey];
    var t = document.getElementById("trkNote"), text = t ? t.value.trim() : "";
    if(!p) return;
    if(!text){ toast("Type a note first"); return; }
    p.notes.push({id: uid(), at: nowIso(), text: text});
    save(cur); drawAll(); renderPanel(); renderCard();
  }
  (function wireCard(){
    var el = document.getElementById("trkCard");
    L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el);
    el.addEventListener("click", function(e){
      var b = e.target.closest("[data-k]"); if(!b || !cur) return;
      var k = b.dataset.k, p = cur.parcels[cardKey];
      if(k === "close") closeCard();
      else if(k === "addnote") addNote();
      else if(k === "addone" && !p && cardFeature){
        var f = cardFeature;
        cur.parcels[cardKey] = {geocode: f.properties.PARCELID, address: f.properties.ADDRESS || "", csz: f.properties.CITYSTATEZIP || "",
          status: null, labels: [], notes: [], history: [], shape: f.geometry || null, added: nowIso()};
        refresh(cur.parcels[cardKey], f);
        save(cur); drawAll(); renderPanel(); renderCard(); fillShapes(); checkDetails();
      }
      else if(k === "addmine" && p){ mineOpen = cardKey; renderCard(); document.getElementById("trkMine_address").focus(); }
      else if(k === "lvtoday" && p) setLv(p, todayYmd());
      else if(k === "lvclear" && p) setLv(p, "");
      else if(k === "toglab" && p){
        setLabel(p, b.dataset.id, p.labels.indexOf(b.dataset.id) < 0);
        save(cur); drawAll(); renderPanel(); renderCard();
      }
      else if(k === "delhist" && p){
        var hi = +b.dataset.idx;
        if(!p.history[hi] || p.history[hi].at !== b.dataset.at) return;   // stale card; don't remove the wrong entry
        p.history.splice(hi, 1);
        save(cur); renderCard();
      }
      else if(k === "delnote" && p){
        if(!confirm("Delete this note?")) return;
        p.notes = p.notes.filter(function(n){ return n.id !== b.dataset.id; });
        save(cur); drawAll(); renderPanel(); renderCard();
      }
      else if(k === "untrack" && p){
        if((p.notes.length || p.history.length || hasMine(p)) && !confirm("Remove this parcel from “" + cur.name + "”? Its notes, history and the info you typed in will be deleted.")) return;
        delete cur.parcels[cardKey]; save(cur); drawAll(); renderPanel(); renderCard(); C.refreshList();
      }
    });
    el.addEventListener("change", function(e){
      if(e.target.dataset.mine){ var mp = cur && cur.parcels[e.target.dataset.lot]; if(mp) setMine(mp, e.target.dataset.mine, e.target); return; }
      var p = cur && cur.parcels[cardKey];
      if(!p) return;
      if(e.target.id === "trkLv"){ setLv(p, e.target.value); return; }
      if(e.target.id !== "trkStatus") return;
      setStatus(p, e.target.value || null); save(cur); drawAll(); renderPanel(); renderCard();
    });
    el.addEventListener("keydown", function(e){
      if(e.target.dataset.mine && e.key === "Enter"){ e.preventDefault(); e.target.blur(); }
      if(e.target.id === "trkNote" && e.key === "Enter" && (e.ctrlKey || e.metaKey)){ e.preventDefault(); addNote(); }
    });
  })();

  // ---------- Tracking panel (sets, selection, colors, labels, backup) ----------
  function counts(){
    var c = {}, lc = {}, total = 0;
    if(cur) Object.keys(cur.parcels).forEach(function(k){
      var p = cur.parcels[k], s = p.status || ""; c[s] = (c[s] || 0) + 1; total++;
      p.labels.forEach(function(id){ lc[id] = (lc[id] || 0) + 1; });
    });
    c._total = total; c._labels = lc; return c;
  }
  // Grip dots to drag a color ("color") or label ("label") row up or down (see wireRowDrag). Arrow keys work too.
  function grip(kind, id, name){
    return '<span class="trk-drag" data-drag="' + kind + '" data-id="' + esc(id) + '" tabindex="0" role="button"'
      + ' title="Drag to reorder" aria-label="Reorder ' + esc(name) + ' (drag, or arrow keys)">⠿</span>';
  }
  // Turn a read-only name box into an editable one (double-click, or a brand-new color / label).
  function startEdit(inp){
    if(!inp) return;
    inp.dataset.was = inp.value;
    inp.readOnly = false; inp.classList.add("editing");
    inp.focus(); inp.select();
  }
  // Save a new order of colors or labels, read from the rows as they now sit in the panel.
  function applyOrder(kind, ids){
    var list = kind === "color" ? cur.legend : cur.labels, byId = {};
    list.forEach(function(x){ byId[x.id] = x; });
    var next = ids.map(function(id){ return byId[id]; }).filter(Boolean);
    if(next.length !== list.length || next.every(function(x, i){ return x === list[i]; })) return false;
    if(kind === "color") cur.legend = next; else cur.labels = next;
    save(cur); refreshCard();
    if(kind === "label") drawAll();   // label codes on the map follow the list order
    return true;
  }
  function rowIds(box, kind){
    return Array.prototype.map.call(box.querySelectorAll('[data-row="' + kind + '"]'), function(r){ return r.dataset.id; });
  }
  // Keyboard: focus a grip, then ↑ / ↓ moves that row.
  function keyReorder(e){
    if(e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    var g = e.target, kind = g.dataset.drag, id = g.dataset.id, row = g.closest("[data-row]");
    var ids = rowIds(row.parentNode, kind), i = ids.indexOf(id), j = i + (e.key === "ArrowUp" ? -1 : 1);
    if(i < 0 || j < 0 || j >= ids.length) return;
    ids.splice(j, 0, ids.splice(i, 1)[0]);
    if(applyOrder(kind, ids)){
      renderPanel();
      var again = document.querySelector('#trkPanel .trk-drag[data-drag="' + kind + '"][data-id="' + id + '"]'); if(again) again.focus();
    }
  }
  // Mouse / touch: press the grip and drag the row; it slides past its neighbors as you go and drops where you let go.
  var dragEnded = 0;
  function wireRowDrag(el){
    el.addEventListener("pointerdown", function(e){
      var g = e.target.closest(".trk-drag");
      if(!g || e.button !== 0 || !cur) return;
      e.preventDefault(); e.stopPropagation();
      var kind = g.dataset.drag, row = g.closest("[data-row]"), box = row.parentNode;
      row.classList.add("trk-dragrow"); el.classList.add("trk-sorting");
      function move(ev){
        // The row goes in front of the first other row whose middle is below the pointer (works for fast drags too).
        var others = Array.prototype.filter.call(box.querySelectorAll('[data-row="' + kind + '"]'), function(r){ return r !== row; });
        if(!others.length) return;
        var before = others.filter(function(r){ var b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; })[0];
        var ref = before || others[others.length - 1].nextSibling;
        if(ref !== row && ref !== row.nextSibling) box.insertBefore(row, ref);
      }
      function up(){
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
        row.classList.remove("trk-dragrow"); el.classList.remove("trk-sorting");
        dragEnded = Date.now();   // the click that follows a drag shouldn't pick the row as the brush
        applyOrder(kind, rowIds(box, kind));
        renderPanel();
      }
      // On the window, so the drag keeps working if the pointer leaves the grip or the panel.
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    });
  }
  function lastBackup(){ try{ return localStorage.getItem("mtmatrix.trackBackup"); }catch(e){ return null; } }
  var shownSel = -1;   // how many selected parcels the panel last offered to add (to re-render only on a change)
  function renderPanel(){
    var el = document.getElementById("trkPanel");
    if(!open){ el.hidden = true; return; }
    var c = counts(), h = "", fresh = selNotIn(cur);
    shownSel = fresh.length;
    var closeBtn = '<button class="trk-x" data-k="close" title="Close tracking" aria-label="Close tracking">&times;</button>';
    // The header is the drag handle (see movePanel below).
    var headOpen = '<div class="trk-head" title="Drag to move · double-click to put it back"><span class="trk-grip" aria-hidden="true">⠿</span>';
    if(!cur){
      // List of sets + New set. Nothing is open, so map clicks select parcels as usual.
      var nSel = selRows().length;
      h += headOpen + '<span class="trk-title">Tracking sets</span><span class="trk-grow"></span>' + closeBtn + '</div>';
      if(sets.length){
        h += '<div class="trk-sets">' + sets.map(function(s){
          var n = Object.keys(s.parcels).length, nf = freshKeys(s).length;
          return '<button class="trk-setbtn" data-open="' + esc(s.id) + '"><span class="trk-bl">' + esc(s.name) + '</span>' + (nf ? '<span class="trk-newtag" title="Lots the state just added details for">' + nf + ' new</span>' : '') + '<span class="trk-n">' + n + '</span></button>';
        }).join("") + '</div>';
      } else h += '<p class="trk-muted trk-empty">No tracking sets yet.</p>';
      h += '<div class="trk-row"><button class="btn primary trk-small" data-k="newfromsel">+ New set' + (nSel ? ' from ' + plural(nSel, "selected parcel") : '') + '</button></div>';
      if(!nSel) h += '<div class="trk-muted trk-tip">Select parcels on the map first (click them, or use Box or Polygon).</div>';
    } else {
      h += headOpen + '<button class="trk-link trk-back" data-k="back" title="Back to all sets">‹ Sets</button>'
        + '<span class="trk-setname" title="' + esc(cur.name) + '">' + esc(cur.name) + '</span>' + closeBtn + '</div>';
      h += '<div class="trk-row trk-tools">'
        + '<button class="trk-link" data-k="rename">Rename</button><button class="trk-link" data-k="zoom">Zoom to set</button>'
        + '<button class="trk-link danger" data-k="delset">Delete set</button>'
        + '<span class="trk-muted trk-count">' + plural(c._total, "parcel") + '</span></div>';
      var news = freshKeys(cur);
      if(news.length) h += '<div class="trk-fresh"><div class="trk-fresh-head">New state details · ' + plural(news.length, "lot") + '<button class="trk-link" data-k="clearnew" title="Take the flags off these lots">Clear all</button></div><div class="trk-fresh-list">'
        + news.map(function(k){ var p = cur.parcels[k]; return '<button class="trk-link" data-k="opennew" data-id="' + esc(k) + '" title="Show this lot and open its card">' + esc(p.address || (p.mine && p.mine.address) || p.geocode) + '</button>'; }).join("") + '</div></div>';
      h += '<div class="trk-lbl">Colors · click one, then click parcels</div><div class="trk-brushes">';
      h += '<button class="trk-brush' + (brush === "notes" ? " on" : "") + '" data-brush="notes"><span class="trk-ico">✎</span><span class="trk-bl">Notes — click a parcel to open it</span></button>';
      cur.legend.forEach(function(l){
        h += '<div class="trk-brush' + (brush === l.id ? " on" : "") + '" data-row="color" data-id="' + esc(l.id) + '" data-brush="' + esc(l.id) + '">'
          + grip("color", l.id, l.label)
          + '<input type="color" class="trk-color" data-color="' + esc(l.id) + '" value="' + esc(l.color) + '" title="Change color">'
          + '<input class="trk-label" data-label="' + esc(l.id) + '" value="' + esc(l.label) + '" maxlength="40" readonly title="' + esc(l.label) + ' · double-click to rename">'
          + '<span class="trk-n">' + (c[l.id] || 0) + '</span>'
          + '<button class="trk-x small" data-k="delcolor" data-id="' + esc(l.id) + '" title="Delete this color" aria-label="Delete color">&times;</button></div>';
      });
      h += '<button class="trk-brush' + (brush === "erase" ? " on" : "") + '" data-brush="erase"><span class="trk-ico">⌫</span><span class="trk-bl">Eraser — back to white</span></button>';
      h += '</div><div class="trk-row"><button class="trk-link" data-k="addcolor">+ Add color</button></div>';
      h += '<div class="trk-lbl">Labels</div><div class="trk-brushes">';
      cur.labels.forEach(function(l){
        h += '<div class="trk-brush' + (brush === "lab:" + l.id ? " on" : "") + '" data-row="label" data-id="' + esc(l.id) + '" data-brush="lab:' + esc(l.id) + '">'
          + grip("label", l.id, l.code)
          + '<input class="trk-code" data-labcode="' + esc(l.id) + '" value="' + esc(l.code) + '" maxlength="8" readonly title="Label shown on the map · double-click to change">'
          + '<input class="trk-label" data-labmean="' + esc(l.id) + '" value="' + esc(l.meaning || "") + '" maxlength="80" readonly placeholder="What it means (double-click)" title="' + esc(l.meaning || "What this label means") + ' · double-click to edit">'
          + '<span class="trk-n">' + (c._labels[l.id] || 0) + '</span>'
          + '<button class="trk-x small" data-k="dellabel" data-id="' + esc(l.id) + '" title="Delete this label" aria-label="Delete label">&times;</button></div>';
      });
      h += '</div><div class="trk-row"><button class="trk-link" data-k="addlabel">+ Add label</button></div>';
      h += '<div class="trk-lbl">Parcels</div>';
      if(fresh.length) h += '<div class="trk-row"><button class="btn trk-small" data-k="addsel">Add ' + plural(fresh.length, "selected parcel") + ' to this set</button></div>';
      else h += '<div class="trk-muted trk-tip">To add parcels: go back to Sets, select them on the map, then open this set.</div>';
      el.innerHTML = h; el.hidden = false; placePanel();
      return;
    }
    // Signed in, the account is the backup, so an old backup file is nothing to warn about.
    var lb = lastBackup(), stale = !acct.user && (!lb || (Date.now() - new Date(lb).getTime() > 14 * 864e5));
    h += '<div class="trk-foot">' + acctFoot() + '<button class="btn trk-small" data-k="export">Export backup</button>'
      + '<button class="btn trk-small" data-k="import">Import</button>'
      + '<div class="trk-backup' + (stale && sets.length ? " stale" : "") + '">' + (acct.user ? "Saved in this browser and your account" : "Saved in this browser") + ' · last backup: ' + (lb ? esc(fmtDate(lb)) : "never") + '</div></div>';
    if(!storageOk) h += '<div class="trk-warn">This browser can’t save data — changes will be lost when you close the page. Export a backup.</div>';
    el.innerHTML = h; el.hidden = false; placePanel();
  }

  // ---------- Movable panel + parcel card ----------
  // Drag either one by its header to get it out of the way; it stays inside the map and remembers where it was put
  // (in this browser). Double-click the header to put it back in its usual corner. Dragged low, it shrinks
  // (scrolls) so at least the header (or minShow pixels of it) stays on the map. Returns the function that puts it in place after a render.
  function movable(id, headSel, posKey, minShow){
    var el = document.getElementById(id), wrap = el.parentNode, pos = null;
    try{ pos = JSON.parse(localStorage.getItem(posKey)); }catch(e){}
    if(!pos || !isFinite(pos.x) || !isFinite(pos.y)) pos = null;
    function place(){
      if(el.hidden || !pos){ el.style.left = el.style.right = el.style.top = el.style.bottom = el.style.maxHeight = ""; return; }
      var W = wrap.clientWidth, H = wrap.clientHeight, head = el.querySelector(headSel);
      var keep = (head ? head.offsetHeight : 30) + 24;   // header + a little padding always stay on the map
      if(minShow) keep = Math.max(keep, Math.min(minShow, el.scrollHeight + 14));
      var x = Math.max(0, Math.min(pos.x, W - el.offsetWidth));
      var y = Math.max(0, Math.min(pos.y, H - keep));
      el.style.left = x + "px"; el.style.right = el.style.bottom = "auto"; el.style.top = y + "px";
      el.style.maxHeight = Math.max(keep, H - y - 12) + "px";
    }
    // The geocode is left out so it can still be selected and copied.
    function onHandle(t){ return t.closest(headSel) && !t.closest("button,input,select,textarea,a,.trk-geo"); }
    var onHead = false;   // did the last press land on the header? (captured clicks report el itself as their target)
    el.addEventListener("pointerdown", function(e){
      onHead = e.button === 0 && !!onHandle(e.target);
      if(!onHead) return;
      e.preventDefault(); e.stopPropagation();
      var sx = e.clientX, sy = e.clientY, ox = el.offsetLeft, oy = el.offsetTop;
      el.setPointerCapture(e.pointerId); el.classList.add("dragging");
      function move(ev){ pos = {x: ox + ev.clientX - sx, y: oy + ev.clientY - sy}; place(); }
      function up(){
        el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up);
        el.classList.remove("dragging");
        if(pos && !el.hidden){ pos = {x: el.offsetLeft, y: el.offsetTop}; try{ localStorage.setItem(posKey, JSON.stringify(pos)); }catch(err){} }
      }
      el.addEventListener("pointermove", move); el.addEventListener("pointerup", up); el.addEventListener("pointercancel", up);
    });
    el.addEventListener("dblclick", function(){
      if(!onHead) return;
      pos = null; try{ localStorage.removeItem(posKey); }catch(err){}
      place();
    });
    // Keep it on the map when the map gets smaller (window resize, or dragging the map | Properties divider).
    if(window.ResizeObserver) new ResizeObserver(place).observe(wrap);
    else window.addEventListener("resize", place);
    return place;
  }
  var placePanel = movable("trkPanel", ".trk-head", "mtmatrix.trackPanelPos");
  var placeCard = movable("trkCard", ".trk-card-head", "mtmatrix.trackCardPos", 200);
  // Changed in place (no re-draw), so a double-click on a row still reaches it.
  function setBrush(b){
    brush = b;
    document.querySelectorAll("#trkPanel .trk-brush").forEach(function(x){ x.classList.toggle("on", x.dataset.brush === b); });
    updateHint();
  }
  // Let go of the picked color / label / eraser, so clicking a parcel opens its card again: Esc, a click on an empty
  // spot of the map, or a click on the picked row (see wirePanel).
  function painting(){ return open && !!cur && brush !== "notes"; }
  var pressDrawing = false, escBusy = false;
  map.on("mousedown", function(){ pressDrawing = C.drawing(); });   // the click that ends a Box isn't a click on the map
  map.on("click", function(e){
    var t = e.originalEvent && e.originalEvent.target;
    if(!painting() || pressDrawing || C.drawing() || (t && t.closest && t.closest(".leaflet-interactive"))) return;
    setBrush("notes");
  });
  // Before anything else handles the key: is Esc about to cancel a drawing or close a window instead?
  document.addEventListener("keydown", function(e){
    if(e.key === "Escape") escBusy = C.drawing() || !!cardKey || !!document.querySelector(".modal:not([hidden])");
  }, true);
  function promptName(msg, def){
    var n = prompt(msg, def || "");
    n = n == null ? null : n.replace(/\s+/g, " ").trim();
    return n ? n.slice(0, 80) : null;
  }
  function zoomToSet(){
    var b = null;
    if(cur) Object.keys(cur.parcels).forEach(function(k){
      var p = cur.parcels[k]; if(!p.shape) return;
      try{ var lb = L.geoJSON(p.shape).getBounds(); if(lb.isValid()) b = b ? b.extend(lb) : L.latLngBounds(lb.getSouthWest(), lb.getNorthEast()); }catch(e){}
    });
    if(b) map.fitBounds(b, {maxZoom: 18, padding: [40, 40]}); else toast("This set has no parcels on the map yet");
  }
  (function wirePanel(){
    var el = document.getElementById("trkPanel");
    L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el);
    var wasBrush = brush;   // the brush before this press (pressing on a name box already picks its row, see focusin)
    el.addEventListener("pointerdown", function(){ wasBrush = brush; }, true);
    el.addEventListener("click", function(e){
      var b = e.target.closest("[data-k]");
      if(b){
        var k = b.dataset.k;
        if(k === "close") setOpen(false);
        else if(k === "back") selectSet(null);
        else if(k === "newfromsel") createFromSelection();
        else if(k === "addsel") addSelectionToCur();
        else if(k === "rename" && cur){ var n = promptName("Rename this tracking set:", cur.name); if(n){ cur.name = n; save(cur); renderPanel(); } }
        else if(k === "zoom") zoomToSet();
        else if(k === "clearnew" && cur) clearFresh(freshKeys(cur));
        else if(k === "opennew" && cur && cur.parcels[b.dataset.id]){
          var np = cur.parcels[b.dataset.id];
          if(np.shape) map.fitBounds(L.geoJSON(np.shape).getBounds(), {maxZoom: 18});
          openCard(featureOf(b.dataset.id, np));
        }
        else if(k === "delset" && cur){
          var nP = Object.keys(cur.parcels).length;
          if(!confirm("Delete the tracking set “" + cur.name + "”" + (nP ? " and everything in it (" + plural(nP, "parcel") + ", notes and history)" : "") + "? This can’t be undone unless you have a backup.")) return;
          var id = cur.id; delete dirty[id];
          sets = sets.filter(function(s){ return s.id !== id; });
          if(storageOk) dbDelete(id).catch(function(){});
          queueDelete(id);
          selectSet(sets[0] ? sets[0].id : null);
        }
        else if(k === "addcolor" && cur){
          var used = cur.legend.map(function(l){ return l.color; });
          var col = NEW_COLORS.filter(function(x){ return used.indexOf(x) < 0; })[0] || "#8a94a6";
          var l = {id: uid(), label: "New color", color: col};
          cur.legend.push(l); save(cur); brush = l.id; renderPanel(); updateHint();
          startEdit(el.querySelector('[data-label="' + l.id + '"]'));   // a new color starts out being named
        }
        else if(k === "delcolor" && cur){
          var lg = legendById(b.dataset.id), used2 = counts()[b.dataset.id] || 0;
          if(!lg) return;
          if(!confirm("Delete the color “" + lg.label + "”?" + (used2 ? " " + plural(used2, "parcel") + " go back to white (notes are kept)." : ""))) return;
          Object.keys(cur.parcels).forEach(function(pk){ var p = cur.parcels[pk]; if(p.status === lg.id) setStatus(p, null); });
          cur.legend = cur.legend.filter(function(x){ return x.id !== lg.id; });
          if(brush === lg.id) brush = "notes";
          save(cur); drawAll(); renderPanel(); refreshCard(); updateHint();
        }
        else if(k === "addlabel" && cur){
          var nl = {id: uid(), code: "NEW", meaning: ""};
          cur.labels.push(nl); save(cur); brush = "lab:" + nl.id; renderPanel(); updateHint(); refreshCard();
          startEdit(el.querySelector('[data-labcode="' + nl.id + '"]'));
        }
        else if(k === "dellabel" && cur){
          var lab = labelById(b.dataset.id), usedL = counts()._labels[b.dataset.id] || 0;
          if(!lab) return;
          if(!confirm("Delete the label “" + lab.code + "”?" + (usedL ? " It comes off " + plural(usedL, "parcel") + "." : ""))) return;
          Object.keys(cur.parcels).forEach(function(pk){ setLabel(cur.parcels[pk], lab.id, false); });
          cur.labels = cur.labels.filter(function(x){ return x.id !== lab.id; });
          if(brush === "lab:" + lab.id) brush = "notes";
          save(cur); drawAll(); renderPanel(); refreshCard(); updateHint();
        }
        else if(k === "signin") openSignIn();
        else if(k === "signout") signOut();
        else if(k === "export") exportBackup();
        else if(k === "import") document.getElementById("trkFile").click();
        return;
      }
      var so = e.target.closest("[data-open]");
      if(so){ brush = "notes"; selectSet(so.dataset.open, true); return; }
      var br = e.target.closest("[data-brush]");
      if(!br || e.target.closest("input:not([readonly]), .trk-drag") || Date.now() - dragEnded <= 400) return;
      // Clicking the picked row again lets go of it (not the second click of a double-click, which renames).
      setBrush(wasBrush === br.dataset.brush && e.detail < 2 ? "notes" : br.dataset.brush);
    });
    // Names are plain text until double-clicked (a single click just picks the color / label as the brush).
    // Double-click anywhere on a row edits its name (on a label row: the code, or the meaning if that was clicked).
    el.addEventListener("dblclick", function(e){
      var row = e.target.closest("[data-row]");
      if(!row || e.target.closest(".trk-color, .trk-drag, button")) return;
      var inp = e.target.matches("input[readonly]") ? e.target : row.querySelector("input[readonly]:not(.trk-color)");
      if(inp){ e.preventDefault(); startEdit(inp); }
    });
    // Clicking into a color / label box also picks it as the brush.
    el.addEventListener("focusin", function(e){
      var d = e.target.dataset || {}, id = d.label || d.color || (d.labcode && "lab:" + d.labcode) || (d.labmean && "lab:" + d.labmean);
      if(id && brush !== id){ brush = id; el.querySelectorAll(".trk-brush").forEach(function(x){ x.classList.toggle("on", x.dataset.brush === id); }); updateHint(); }
    });
    el.addEventListener("input", function(e){
      var t = e.target; if(!cur) return;
      if(t.dataset.color){ var l = legendById(t.dataset.color); if(l){ l.color = t.value; save(cur); drawAll(); refreshCard(); } }
    });
    el.addEventListener("change", function(e){
      var t = e.target; if(!cur) return;
      var clean = function(v, max){ return v.replace(/\s+/g, " ").trim().slice(0, max); };
      if(t.dataset.label){
        var l = legendById(t.dataset.label);
        if(l){ l.label = clean(t.value, 40) || l.label; t.value = l.label; save(cur); refreshCard(); updateHint(); }
      }
      // Label edits don't re-render the panel, so Tab moves on from the code to the meaning box.
      if(t.dataset.labcode){
        var lc = labelById(t.dataset.labcode);
        if(lc){ lc.code = clean(t.value, 8) || lc.code; t.value = lc.code; save(cur); drawAll(); refreshCard(); updateHint(); }
      }
      if(t.dataset.labmean){
        var lm = labelById(t.dataset.labmean);
        if(lm){ lm.meaning = clean(t.value, 80); save(cur); refreshCard(); }
      }
    });
    el.addEventListener("keydown", function(e){
      var t = e.target, d = t.dataset || {};
      if(d.drag){ keyReorder(e); return; }
      if(!(d.label || d.labcode || d.labmean) || t.readOnly) return;
      if(e.key === "Enter"){ e.preventDefault(); t.blur(); }
      else if(e.key === "Escape"){ e.preventDefault(); e.stopPropagation(); t.value = t.dataset.was || ""; t.blur(); }   // cancel the edit
      else if(e.key === "Tab" && !e.shiftKey && d.labcode){   // code → meaning, still editing
        e.preventDefault(); t.blur();
        startEdit(el.querySelector('[data-labmean="' + d.labcode + '"]'));
      }
    });
    // Leaving a name box ends the edit (the change handler above has saved it).
    el.addEventListener("focusout", function(e){
      var t = e.target;
      if(t.matches && t.matches(".trk-label, .trk-code") && !t.readOnly){ t.readOnly = true; t.classList.remove("editing"); t.setSelectionRange(0, 0); }
    });
    wireRowDrag(el);
    document.getElementById("trkFile").addEventListener("change", function(){ var f = this.files && this.files[0]; this.value = ""; if(f) importBackup(f); });
  })();

  // ---------- Backup file ----------
  function exportBackup(){
    flush();
    var data = {app: "MTMatrix", kind: "parcel-tracking-backup", version: 2, exported: nowIso(), sets: sets};
    var blob = new Blob([JSON.stringify(data, null, 1)], {type: "application/json"});
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    var d = new Date(), pad = function(n){ return (n < 10 ? "0" : "") + n; };   // local date, not UTC
    a.download = "mtmatrix-tracking-backup-" + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000);
    try{ localStorage.setItem("mtmatrix.trackBackup", nowIso()); }catch(e){}
    renderPanel();
    toast("Backup saved: " + plural(sets.length, "tracking set"));
  }
  function validSet(s){ return s && typeof s.id === "string" && typeof s.name === "string" && Array.isArray(s.legend) && s.parcels && typeof s.parcels === "object"; }
  function importBackup(file){
    var reader = new FileReader();
    reader.onload = function(){
      var data;
      try{ data = JSON.parse(reader.result); }catch(e){ toast("That file isn't a tracking backup"); return; }
      if(!data || data.kind !== "parcel-tracking-backup" || !Array.isArray(data.sets)){ toast("That file isn't an MTMatrix tracking backup"); return; }
      var incoming = data.sets.filter(validSet).map(normSet), added = 0, replaced = 0, firstId = null;
      incoming.forEach(function(s){
        var have = setById(s.id);
        if(have){
          if(!confirm("Your browser already has the set “" + have.name + "”. Replace it with the copy from the backup (" + plural(Object.keys(s.parcels).length, "parcel") + ")?")) return;
          sets[sets.indexOf(have)] = s; replaced++;
        } else { sets.push(s); added++; }
        s.updated = nowIso();   // an import is a fresh change: it should win over the copy in the account
        forgetDeleted(s.id);
        dirty[s.id] = s; if(!firstId) firstId = s.id;
      });
      flush();
      if(firstId) selectSet(firstId, true);
      toast(added || replaced ? ("Imported " + plural(added + replaced, "set") + (replaced ? " (" + replaced + " replaced)" : "")) : "Nothing imported");
    };
    reader.readAsText(file);
  }

  // ---------- Account sync (username + password; server side in sync.js) ----------
  // Signed in, every save also goes to the account, and the account is checked for changes from other devices
  // when the page loads, when it comes back into view, and every couple of minutes. Each set carries its own
  // "updated" time and the newer copy of a set wins. Deleting a set leaves a marker (here until the account has
  // it, and in the account) so the other devices drop it too instead of bringing it back.
  var TOKEN_KEY = "mtmatrix.syncToken", DEL_KEY = "mtmatrix.syncDeleted";
  var acct = {enabled: false, user: null, state: "", since: null};
  var pushQ = {}, pushing = false, retryTimer = null, pulling = null, lastPull = 0;
  function getToken(){ try{ return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY); }catch(e){ return null; } }
  // keep = "Keep me signed in": the sign-in survives closing the browser (otherwise it lasts until the tab is closed).
  function setToken(t, keep){
    try{ localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); if(t) (keep ? localStorage : sessionStorage).setItem(TOKEN_KEY, t); }catch(e){}
  }
  function deletedMarks(){ try{ return JSON.parse(localStorage.getItem(DEL_KEY)) || {}; }catch(e){ return {}; } }
  function markDeleted(id, at){ var m = deletedMarks(); if(at) m[id] = at; else delete m[id]; try{ localStorage.setItem(DEL_KEY, JSON.stringify(m)); }catch(e){} }
  function forgetDeleted(id){ if(deletedMarks()[id]) markDeleted(id, null); }
  function tOf(x){ var t = Date.parse(x); return isNaN(t) ? 0 : t; }
  function sortSets(){ sets.sort(function(a, b){ return String(a.created).localeCompare(String(b.created)); }); }
  function api(method, path, body){
    var t = getToken(), hd = {"Content-Type": "application/json"};
    if(t) hd.Authorization = "Bearer " + t;
    return fetch("/api/account" + path, {method: method, headers: hd, body: body ? JSON.stringify(body) : undefined}).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(j){ return {status: r.status, ok: r.ok, body: j || {}}; });
    }, function(){ return {status: 0, ok: false, body: {}}; });   // offline
  }
  function setState(s){ if(acct.state !== s){ acct.state = s; if(open && !cur) renderPanel(); } }
  function signedOut(msg){
    setToken(null); acct.user = null; acct.since = null; pushQ = {};
    setState(""); renderPanel();
    if(msg) toast(msg);
  }

  // Sets saved here (flush) or deleted here go to the account, one request per set, in the background.
  function queuePush(list){
    if(!acct.user) return;
    list.forEach(function(s){ pushQ[s.id] = "put"; });
    pushSoon();
  }
  function queueDelete(id){
    markDeleted(id, nowIso());   // kept even when signed out: signing in later still removes it from the account
    if(!acct.user) return;
    pushQ[id] = "del"; pushSoon();
  }
  function pushSoon(){ clearTimeout(retryTimer); retryTimer = setTimeout(pushAll, 300); }
  function pushAll(){
    if(pushing || !acct.user) return;
    var ids = Object.keys(pushQ);
    if(!ids.length){ if(acct.state !== "offline") setState("synced"); return; }
    pushing = true; setState("saving");
    var id = ids[0], kind = pushQ[id], s = setById(id), at = deletedMarks()[id];
    delete pushQ[id];
    var req = kind === "del" ? (at ? api("DELETE", "/sets/" + encodeURIComponent(id), {updated: at}) : null)
      : (s ? api("PUT", "/sets/" + encodeURIComponent(id), {updated: s.updated, data: s}) : null);
    if(!req){ pushing = false; pushAll(); return; }
    req.then(function(r){
      pushing = false;
      if(r.status === 401) return signedOut("You were signed out of your account — sign in again to keep syncing");
      if(r.status === 0 || r.status >= 500){
        if(!pushQ[id]) pushQ[id] = kind;   // try again later (a newer save may already be queued)
        setState("offline");
        clearTimeout(retryTimer); retryTimer = setTimeout(pushAll, 30000);
        return;
      }
      if(kind === "del" && (r.ok || r.status === 409)) forgetDeleted(id);
      if(r.status === 409 && r.body.remote){
        var name = (s && s.name) || "";
        if(applyRemote(r.body.remote) && name)
          toast(r.body.remote.deleted ? "“" + name + "” was deleted on another device" : "“" + name + "” was changed on another device — showing that version");
      } else if(!r.ok) toast(r.body.error || "Couldn't save “" + ((s && s.name) || "set") + "” to your account");
      if(acct.state === "offline") acct.state = "";
      pushAll();
    });
  }

  // Take the account's copy of a set (or its deletion) if it is newer than the one here. Returns true if it did.
  function applyRemote(r){
    var have = setById(r.id), ru = tOf(r.updated);
    if(r.deleted){
      if(!have || tOf(have.updated) > ru) return false;
      sets = sets.filter(function(s){ return s !== have; });
      delete dirty[r.id]; delete pushQ[r.id];
      if(storageOk) dbDelete(r.id).catch(function(){});
      if(cur === have) selectSet(null); else if(open) renderPanel();
      C.refreshList();
      return true;
    }
    if(!r.data || (have && tOf(have.updated) >= ru)) return false;
    var s = normSet(r.data);
    if(!validSet(s)) return false;
    s.updated = r.updated;
    if(have) sets[sets.indexOf(have)] = s; else { sets.push(s); sortSets(); }
    delete dirty[r.id]; delete pushQ[r.id];
    if(storageOk) dbPut(s).catch(function(){});
    if(cur === have && have){
      cur = s;
      if(!brushValid()) brush = "notes";
      drawAll(); refreshCard(); updateHint(); fillShapes(); syncRows();
    }
    if(open) renderPanel();
    C.refreshList();
    return true;
  }

  // Get what changed in the account (everything, the first time) and send what is newer here.
  function pull(){
    if(!acct.user) return Promise.resolve();
    if(pulling) return pulling;
    var full = !acct.since;
    lastPull = Date.now();
    pulling = api("GET", "/sets" + (full ? "" : "?since=" + encodeURIComponent(acct.since))).then(function(r){
      pulling = null;
      if(r.status === 401) return signedOut("You were signed out of your account — sign in again to keep syncing");
      if(!r.ok){ setState("offline"); return; }
      var marks = deletedMarks(), seen = {}, toPush = [];
      (r.body.sets || []).forEach(function(x){
        seen[x.id] = true;
        if(x.deleted){ if(marks[x.id]) forgetDeleted(x.id); }
        else if(marks[x.id] && tOf(marks[x.id]) >= tOf(x.updated)){ pushQ[x.id] = "del"; return; }   // deleted here while signed out
        applyRemote(x);
        var have = setById(x.id);
        if(have && tOf(have.updated) > tOf(x.updated)) toPush.push(have);   // newer here (or deleted there but changed here since)
      });
      if(full){
        sets.forEach(function(s){ if(!seen[s.id]) toPush.push(s); });   // only in this browser so far
        Object.keys(marks).forEach(function(id){ if(!seen[id]) forgetDeleted(id); });
      }
      acct.since = r.body.now || null;
      toPush.forEach(function(s){ pushQ[s.id] = "put"; });
      setState("synced");
      pushAll();
    });
    return pulling;
  }
  function acctStart(){
    return api("GET", "/me").then(function(r){
      acct.enabled = !!(r.ok && r.body.enabled);
      if(!acct.enabled) return;
      if(!r.body.username){ if(getToken()) signedOut(); return; }
      acct.user = r.body.username;
      return pull();
    });
  }
  // Check again when the page comes back into view, and every 2 minutes while it is showing.
  function pullIfStale(ms){ if(acct.user && document.visibilityState === "visible" && Date.now() - lastPull > ms) pull(); }
  document.addEventListener("visibilitychange", function(){ pullIfStale(10000); });
  window.addEventListener("focus", function(){ pullIfStale(10000); });
  setInterval(function(){ pullIfStale(110000); }, 30000);

  // Sign-in box (a small dialog over the page; built here so index.html needs nothing new).
  var acctBox = null;
  function openSignIn(){
    if(!acctBox){
      acctBox = document.createElement("div");
      acctBox.className = "modal"; acctBox.id = "acctModal"; acctBox.hidden = true;
      acctBox.innerHTML = '<div class="modal-panel trk-acct" role="dialog" aria-modal="true" aria-labelledby="acctTitle">'
        + '<div class="modal-head"><h2 id="acctTitle">Sign in to sync your tracking sets</h2><div class="ph-spacer trk-grow"></div>'
        + '<button class="trk-x" data-k="acctclose" title="Close" aria-label="Close">&times;</button></div>'
        + '<form class="trk-acct-form" novalidate>'
        + '<p class="trk-muted">Use the same username and password on any device to get your sets there. No email needed.</p>'
        + '<label class="trk-lbl" for="acctUser">Username</label><input id="acctUser" class="trk-date" name="username" autocomplete="username" maxlength="32" spellcheck="false" autocapitalize="off">'
        + '<label class="trk-lbl" for="acctPass">Password</label><input id="acctPass" class="trk-date" name="password" type="password" autocomplete="current-password" maxlength="200">'
        + '<label class="trk-check"><input type="checkbox" id="acctKeep" checked> Keep me signed in on this device</label>'
        + '<div class="trk-warn" id="acctErr" hidden></div>'
        + '<div class="trk-row"><button class="btn primary trk-small" type="submit" data-mode="login">Sign in</button>'
        + '<button class="btn trk-small" type="button" data-mode="signup">Create account</button></div>'
        + '<p class="trk-muted trk-tip">New account: pick any username (3–32 letters or numbers) and a password of 6+ characters. There’s no password reset, so pick one you’ll remember. Sets already in this browser are added to your account.</p>'
        + '</form></div>';
      document.body.appendChild(acctBox);
      var form = acctBox.querySelector("form");
      var submit = function(mode){
        var u = acctBox.querySelector("#acctUser").value.trim(), p = acctBox.querySelector("#acctPass").value;
        var keep = acctBox.querySelector("#acctKeep").checked, err = acctBox.querySelector("#acctErr");
        var showErr = function(m){ err.textContent = m; err.hidden = !m; };
        if(!u || !p){ showErr("Enter a username and password."); return; }
        showErr("");
        acctBox.querySelectorAll("button").forEach(function(b){ b.disabled = true; });
        api("POST", "/" + mode, {username: u, password: p}).then(function(r){
          acctBox.querySelectorAll("button").forEach(function(b){ b.disabled = false; });
          if(!r.ok || !r.body.token){ showErr(r.status === 0 ? "Couldn't reach the server — check your connection." : (r.body.error || "That didn't work — try again.")); return; }
          setToken(r.body.token, keep);
          acct.user = r.body.username; acct.since = null;
          closeSignIn();
          toast(mode === "signup" ? "Account “" + acct.user + "” made — your sets now sync" : "Signed in as “" + acct.user + "”");
          renderPanel();
          pull();
        });
      };
      form.addEventListener("submit", function(e){ e.preventDefault(); submit("login"); });
      acctBox.addEventListener("click", function(e){
        var b = e.target.closest("button");
        if(e.target === acctBox || (b && b.dataset.k === "acctclose")) closeSignIn();
        else if(b && b.dataset.mode === "signup") submit("signup");
      });
      acctBox.addEventListener("keydown", function(e){ if(e.key === "Escape"){ e.stopPropagation(); closeSignIn(); } });
    }
    acctBox.querySelector("#acctPass").value = "";
    acctBox.querySelector("#acctErr").hidden = true;
    acctBox.hidden = false;
    setTimeout(function(){ acctBox.querySelector("#acctUser").focus(); }, 0);
  }
  function closeSignIn(){ if(acctBox) acctBox.hidden = true; }
  function signOut(){
    if(!confirm("Sign out of “" + acct.user + "” on this device?\n\nYour sets stay in your account, and a copy stays in this browser.")) return;
    flush();
    var finish = function(){ api("POST", "/logout"); signedOut("Signed out"); };
    // Let anything still being saved reach the account first (briefly).
    var waited = 0, tick = function(){ if((pushing || Object.keys(pushQ).length) && waited < 5000){ waited += 250; pushAll(); setTimeout(tick, 250); } else finish(); };
    tick();
  }
  function acctFoot(){
    if(!acct.enabled) return "";
    if(!acct.user) return '<div class="trk-acct-line"><button class="trk-link" data-k="signin">Sign in</button> to use your sets on other devices</div>';
    var st = acct.state === "saving" ? "Saving…" : acct.state === "offline" ? '<span class="trk-offline">Offline — will retry</span>' : "Synced";
    return '<div class="trk-acct-line">Account: <b>' + esc(acct.user) + '</b> · ' + st
      + '<button class="trk-link" data-k="signout">Sign out</button></div>';
  }

  // ---------- Open / close tracking mode ----------
  function updateHint(){
    if(!open) return;
    var z = map.getZoom() < C.MINZOOM, l = legendById(brush), lab = brushLabel();
    var msg = !cur ? "Tracking · open a set, or select parcels and make a new one"
      : brush === "notes" ? "Tracking · click a parcel to open its notes"
      : brush === "erase" ? "Tracking · click parcels (or Box / Polygon) to set them back to white · Esc to stop"
      : lab ? "Tracking · click parcels (or Box / Polygon) to add or remove “" + lab.code + "” · right-click for notes · Esc to stop"
      : "Tracking · click parcels (or Box / Polygon) to paint them “" + (l ? l.label : "") + "” · right-click for notes · Esc to stop";
    C.setHint(msg + (z ? " · zoom in to load parcels" : ""));
  }
  map.on("zoomend", updateHint);
  function setOpen(on){
    open = !!on;
    try{ localStorage.setItem("mtmatrix.trackOpen", open ? "1" : ""); }catch(e){}
    document.getElementById("trackBtn").classList.toggle("primary", open);
    if(open){ shapeLayer.addTo(map); selectSet(null); }    // always start at the list of sets
    else { map.removeLayer(shapeLayer); C.trackedChanged(); closeCard(); flush(); syncRows(); C.refreshList(); C.setHint("Click, box, or draw a polygon to add parcels"); }
    layerVisibility(); renderPanel(); updateHint();
  }
  document.getElementById("trackBtn").addEventListener("click", function(){ setOpen(!open); });
  document.addEventListener("keydown", function(e){
    if(e.key !== "Escape") return;
    if(cardKey && !document.querySelector(".modal:not([hidden]):not(.floating)")) closeCard();
    else if(painting() && !escBusy) setBrush("notes");
  });

  // ---------- Hooks for index.html ----------
  window.MTTrack = {
    active: function(){ return open && !!cur; },
    painting: painting,
    // Is this parcel (norm'd geocode) drawn by the open set right now?
    draws: function(k){ return !!(open && cur && cur.parcels[k] && cur.parcels[k].shape); },
    lvOf: function(g){ return lvOf(norm(g)); },
    infoOf: function(g){ return infoOf(norm(g)); },
    parcelClick: parcelClick,
    parcelRightClick: function(feat){ openCard(feat); },
    paintMany: paintMany,
    afterParcelsLoad: function(){
      if(!open) return;
      shapeLayer.eachLayer(function(l){ if(l.bringToFront) l.bringToFront(); });
      updateHint();
    },
    // The selected parcels changed: refresh the "N selected parcels" offer (not while someone is typing in the panel).
    selectionChanged: function(){
      if(!open) return;
      var el = document.getElementById("trkPanel");
      if(selNotIn(cur).length !== shownSel && !el.contains(document.activeElement)) renderPanel();
    }
  };

  // ---------- Start: load saved sets ----------
  function start(list){
    // Clean out any entry saved without a parcel ID (early test builds could store one).
    (list || []).forEach(function(s){ if(s && s.parcels && s.parcels[""]){ delete s.parcels[""]; save(s, true); } });
    sets = (list || []).filter(validSet).map(normSet);
    sortSets();
    // Signed in: catch up with the account first (briefly), so nothing gets edited on a stale copy.
    var ready = function(){
      var was = null; try{ was = localStorage.getItem("mtmatrix.trackOpen"); }catch(e){}
      if(was) setOpen(true); else C.refreshList();   // saved LV dates are loaded now
      checkDetails();
    };
    var done = false, go = function(){ if(!done){ done = true; ready(); } };
    acctStart().then(go, go);
    setTimeout(go, 6000);
  }
  if(storageOk) dbAll().then(start, function(){ storageOk = false; start([]); });
  else start([]);
})();
