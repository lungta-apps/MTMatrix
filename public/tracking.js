// MTMatrix — Parcel tracking (construction tracking).
//
// The user makes "tracking sets" (e.g. "2027 new construction, Billings West"). Each set has its own legend of
// colors with labels the user chooses (Foundation, Framing, …). Parcels are painted with a legend color, and each
// painted parcel can carry dated notes and keeps a history of its status changes.
//
// Everything is saved in THIS browser only (IndexedDB), so each person who opens the site has their own private
// tracking data; nothing is sent to the server. Export / Import of a backup file moves it between computers.
//
// Hooks into index.html through window.MTCore (map, parcel layer, helpers). index.html calls back into
// window.MTTrack when tracking mode is on: parcel clicks, right-clicks, Box/Polygon areas, parcel loads.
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
  var dirty = {}, saveTimer = null, askedPersist = false;
  function save(set){
    set.updated = new Date().toISOString();
    dirty[set.id] = set;
    clearTimeout(saveTimer); saveTimer = setTimeout(flush, 250);
  }
  function flush(){
    clearTimeout(saveTimer);
    var list = Object.keys(dirty).map(function(k){ return dirty[k]; });
    dirty = {};
    if(!list.length || !storageOk) return Promise.resolve();
    if(!askedPersist){ askedPersist = true; try{ navigator.storage && navigator.storage.persist && navigator.storage.persist(); }catch(e){} }
    return Promise.all(list.map(dbPut)).catch(function(){
      toast("Couldn't save tracking data in this browser");
    });
  }
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function(){ if(document.visibilityState === "hidden") flush(); });

  // ---------- Data ----------
  var DEFAULT_LEGEND = [
    ["Foundation", "#f2c14e"], ["Framing", "#4a9df8"], ["Dried in", "#b085f6"], ["Complete", "#4ed9b0"], ["Revisit", "#f06a6a"]
  ];
  var NEW_COLORS = ["#f2c14e","#4a9df8","#b085f6","#4ed9b0","#f06a6a","#e061c9","#6ae6f7","#ff8f3f","#9be15d","#ffffff"];
  function uid(){ return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function nowIso(){ return new Date().toISOString(); }
  function newSet(name){
    return { id: uid(), name: name, created: nowIso(), updated: nowIso(),
      legend: DEFAULT_LEGEND.map(function(l){ return {id: uid(), label: l[0], color: l[1]}; }),
      parcels: {} };
  }
  var sets = [], cur = null;
  var brush = "notes";               // "notes" (open the card), a legend id (paint), or "erase"
  var open = false, cardKey = null, cardFeature = null;

  function legendById(id){ return cur && cur.legend.filter(function(l){ return l.id === id; })[0] || null; }
  function setById(id){ return sets.filter(function(s){ return s.id === id; })[0] || null; }
  function selectSet(id){
    cur = setById(id) || sets[0] || null;
    if(cur) try{ localStorage.setItem("mtmatrix.trackSet", cur.id); }catch(e){}
    if(brush !== "notes" && brush !== "erase" && !legendById(brush)) brush = "notes";
    closeCard(); drawAll(); renderPanel(); updateHint();
  }

  // ---------- Map layers ----------
  // Painted parcels are drawn on their own clickable layer (so they show and can be clicked at any zoom);
  // below the clickable-parcel zoom a dot marks each one so small parcels stay findable.
  var shapeLayer = L.layerGroup(), dotLayer = L.layerGroup();
  function styleFor(p){
    var l = legendById(p.status);
    if(l) return {color: l.color, weight: 2, opacity: 1, fillColor: l.color, fillOpacity: 0.45};
    // Notes but no status: dashed outline.
    return {color: "#e8f2fb", weight: 1.6, opacity: .9, dashArray: "4 3", fillColor: "#e8f2fb", fillOpacity: 0.06};
  }
  function featureOf(key, p){
    return {type: "Feature", properties: {PARCELID: p.geocode, ADDRESS: p.address, CITYSTATEZIP: p.csz}, geometry: p.shape};
  }
  function drawAll(){
    shapeLayer.clearLayers(); dotLayer.clearLayers();
    if(!cur) return;
    Object.keys(cur.parcels).forEach(function(k){
      var p = cur.parcels[k];
      if(!p.shape) return;
      var feat = featureOf(k, p), gj;
      try{ gj = L.geoJSON(feat, {style: function(){ return styleFor(p); }}); }catch(e){ return; }
      // While Box / Polygon is drawing, let clicks fall through to the map so corners land on painted parcels too.
      gj.on("click", function(e){ if(C.drawing()) return; L.DomEvent.stop(e); parcelClick(feat); });
      gj.on("contextmenu", function(e){ if(e.originalEvent) L.DomEvent.preventDefault(e.originalEvent); if(C.drawing()) return; L.DomEvent.stop(e); openCard(feat); });
      gj.addTo(shapeLayer);
      if(cardKey === k) gj.eachLayer(function(l){ if(l.setStyle) l.setStyle({weight: 3.5}); });
      var l = legendById(p.status), c = gj.getBounds().getCenter();
      L.circleMarker(c, {radius: 5, color: "#03060c", weight: 1.5, fillColor: l ? l.color : "#e8f2fb", fillOpacity: .95, interactive: false}).addTo(dotLayer);
    });
    dotVisibility();
  }
  function dotVisibility(){
    var show = open && map.getZoom() < C.MINZOOM;
    if(show && !map.hasLayer(dotLayer)) dotLayer.addTo(map);
    else if(!show && map.hasLayer(dotLayer)) map.removeLayer(dotLayer);
  }
  map.on("zoomend", dotVisibility);

  // ---------- Painting ----------
  function keyOf(feat){ return norm(feat.properties.PARCELID); }
  function entryFor(feat, create){
    var k = keyOf(feat), p = cur.parcels[k];
    if(!p && create){
      p = cur.parcels[k] = {geocode: feat.properties.PARCELID, address: "", csz: "", status: null, notes: [], history: [], shape: null, added: nowIso()};
    }
    if(p){
      // Keep address + shape current from what the map has loaded.
      var row = findRow(k);
      p.address = feat.properties.ADDRESS || p.address || (row && row.property.address) || "";
      p.csz = feat.properties.CITYSTATEZIP || p.csz || (row && row.property.cityStateZip) || "";
      if(feat.geometry && (!p.shape || create)) p.shape = feat.geometry;
    }
    return p;
  }
  function findRow(k){ return (C.rows() || []).filter(function(r){ return norm(r.property.geocode) === k; })[0] || null; }
  function setStatus(p, status){
    if(p.status === status) return false;
    p.status = status;
    p.history.push({at: nowIso(), status: status});
    return true;
  }
  // An entry with no status and no notes is dropped (keeps the set clean after erasing).
  function prune(k){ var p = cur.parcels[k]; if(p && !p.status && !p.notes.length) delete cur.parcels[k]; }
  function paint(feat){
    if(!keyOf(feat)) return 0;          // a shape with no parcel ID can't be tracked
    if(brush === "erase"){
      var p = entryFor(feat, false);
      if(!p) return 0;
      var changed = setStatus(p, null); prune(keyOf(feat));
      return changed ? 1 : 0;
    }
    var l = legendById(brush);
    if(!l) return 0;
    return setStatus(entryFor(feat, true), l.id) ? 1 : 0;
  }
  function parcelClick(feat){
    if(!cur) return;
    if(!keyOf(feat)){ toast("This shape has no parcel ID on Montana's map, so it can't be tracked"); return; }
    if(brush === "notes"){ openCard(feat); return; }
    var n = paint(feat);
    if(n){ save(cur); drawAll(); renderPanel(); refreshCard(); }
    if(brush === "erase") toast(n ? "Color cleared" : "That parcel has no color");
  }
  function paintMany(features){
    if(!cur) return;
    if(brush === "notes"){ toast("Pick a color (or the eraser) first, then draw the area"); return; }
    var n = 0;
    features.forEach(function(f){ n += paint(f); });
    save(cur); drawAll(); renderPanel(); refreshCard();
    var l = legendById(brush);
    toast(brush === "erase" ? ("Cleared " + n + " parcel" + (n === 1 ? "" : "s")) : ("Painted " + n + " parcel" + (n === 1 ? "" : "s") + " “" + l.label + "”"));
  }

  // ---------- Parcel card (status, history, dated notes) ----------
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
    entryFor(feat, false);        // refresh address on an existing entry
    renderCard(); drawAll();
    setTimeout(function(){ var t = document.getElementById("trkNote"); if(t) t.focus(); }, 0);
  }
  function closeCard(){
    var was = cardKey; cardKey = null; cardFeature = null;
    var el = document.getElementById("trkCard"); if(el) el.hidden = true;
    if(was) drawAll();
  }
  function refreshCard(){ if(cardKey) renderCard(); }
  function renderCard(){
    var el = document.getElementById("trkCard");
    if(!cardKey || !cur){ el.hidden = true; return; }
    var p = cur.parcels[cardKey], f = cardFeature;
    var addr = (p && p.address) || f.properties.ADDRESS || "", csz = (p && p.csz) || f.properties.CITYSTATEZIP || "";
    var geo = (p && p.geocode) || f.properties.PARCELID;
    var status = p ? p.status : null;
    var h = '<div class="trk-card-head"><div class="trk-card-title">'
      + '<div class="trk-addr">' + (addr ? esc(addr) : '<span class="trk-muted">No address on file</span>') + '</div>'
      + (csz ? '<div class="trk-muted">' + esc(csz) + '</div>' : '')
      + '<div class="trk-geo">' + esc(geo) + '</div></div>'
      + '<button class="trk-x" data-k="close" title="Close" aria-label="Close">&times;</button></div>';
    h += '<label class="trk-lbl" for="trkStatus">Status</label><div class="trk-status-row">'
      + '<span class="trk-sw" style="background:' + esc(legendById(status) ? legendById(status).color : "transparent") + '"></span>'
      + '<select id="trkStatus"><option value="">No status</option>'
      + cur.legend.map(function(l){ return '<option value="' + esc(l.id) + '"' + (l.id === status ? " selected" : "") + '>' + esc(l.label) + '</option>'; }).join("")
      + '</select></div>';
    var hist = p ? p.history.slice().reverse() : [];
    if(hist.length){
      h += '<div class="trk-lbl">History</div><ul class="trk-hist">' + hist.slice(0, 6).map(function(x){
        var l = legendById(x.status);
        return '<li><span class="trk-dot" style="background:' + esc(l ? l.color : "transparent") + '"></span>'
          + (l ? esc(l.label) : (x.status ? '<span class="trk-muted">(deleted color)</span>' : '<span class="trk-muted">Cleared</span>'))
          + '<span class="trk-when">' + esc(fmtDate(x.at)) + '</span></li>';
      }).join("") + (hist.length > 6 ? '<li class="trk-muted">… ' + (hist.length - 6) + ' earlier</li>' : '') + '</ul>';
    }
    h += '<label class="trk-lbl" for="trkNote">Notes</label>'
      + '<textarea id="trkNote" rows="2" placeholder="Add a note… (Ctrl+Enter to save)"></textarea>'
      + '<div class="trk-row"><button class="btn primary trk-small" data-k="addnote">Add note</button></div>';
    var notes = p ? p.notes.slice().reverse() : [];
    if(notes.length){
      h += '<ul class="trk-notes">' + notes.map(function(n){
        return '<li><div class="trk-note-meta">' + esc(fmtDate(n.at, true))
          + '<button class="trk-x small" data-k="delnote" data-id="' + esc(n.id) + '" title="Delete note" aria-label="Delete note">&times;</button></div>'
          + '<div class="trk-note-text">' + esc(n.text) + '</div></li>';
      }).join("") + '</ul>';
    }
    if(p) h += '<div class="trk-row end"><button class="trk-link" data-k="untrack">Remove from tracking</button></div>';
    el.innerHTML = h; el.hidden = false;
  }
  function addNote(){
    var t = document.getElementById("trkNote"), text = t ? t.value.trim() : "";
    if(!text){ toast("Type a note first"); return; }
    var p = entryFor(cardFeature, true);
    if(!p.shape){ toast("Can't place this parcel on the map yet — zoom in and try again"); return; }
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
      else if(k === "delnote" && p){
        if(!confirm("Delete this note?")) return;
        p.notes = p.notes.filter(function(n){ return n.id !== b.dataset.id; });
        prune(cardKey); save(cur); drawAll(); renderPanel(); renderCard();
      }
      else if(k === "untrack" && p){
        if((p.notes.length || p.history.length > 1) && !confirm("Remove this parcel from “" + cur.name + "”? Its notes and history will be deleted.")) return;
        delete cur.parcels[cardKey]; save(cur); closeCard(); drawAll(); renderPanel();
      }
    });
    el.addEventListener("change", function(e){
      if(e.target.id !== "trkStatus" || !cur) return;
      var v = e.target.value || null, p = entryFor(cardFeature, !!v);
      if(!p) return;
      if(v && !p.shape){ toast("Can't place this parcel on the map yet — zoom in and try again"); delete cur.parcels[cardKey]; renderCard(); return; }
      setStatus(p, v); prune(cardKey); save(cur); drawAll(); renderPanel(); renderCard();
    });
    el.addEventListener("keydown", function(e){
      if(e.target.id === "trkNote" && e.key === "Enter" && (e.ctrlKey || e.metaKey)){ e.preventDefault(); addNote(); }
    });
  })();

  // ---------- Tracking panel (sets, legend / brushes, backup) ----------
  function counts(){
    var c = {}, total = 0;
    if(cur) Object.keys(cur.parcels).forEach(function(k){ var s = cur.parcels[k].status || ""; c[s] = (c[s] || 0) + 1; total++; });
    c._total = total; return c;
  }
  function lastBackup(){ try{ return localStorage.getItem("mtmatrix.trackBackup"); }catch(e){ return null; } }
  function renderPanel(){
    var el = document.getElementById("trkPanel");
    if(!open){ el.hidden = true; return; }
    var c = counts(), h = "";
    h += '<div class="trk-head"><span class="trk-title">Tracking</span>'
      + '<select id="trkSet" title="Tracking set">' + sets.map(function(s){ return '<option value="' + esc(s.id) + '"' + (cur && s.id === cur.id ? " selected" : "") + '>' + esc(s.name) + '</option>'; }).join("")
      + '<option value="__new">+ New set…</option></select>'
      + '<button class="trk-x" data-k="close" title="Close tracking" aria-label="Close tracking">&times;</button></div>';
    if(cur){
      h += '<div class="trk-row trk-tools">'
        + '<button class="trk-link" data-k="rename">Rename</button><button class="trk-link" data-k="zoom">Zoom to set</button>'
        + '<button class="trk-link danger" data-k="delset">Delete set</button>'
        + '<span class="trk-muted trk-count">' + c._total + ' parcel' + (c._total === 1 ? '' : 's') + '</span></div>';
      h += '<div class="trk-lbl">Click a color, then click parcels to paint them</div><div class="trk-brushes">';
      h += '<button class="trk-brush' + (brush === "notes" ? " on" : "") + '" data-brush="notes"><span class="trk-ico">✎</span><span class="trk-bl">Notes — click a parcel to open it</span></button>';
      cur.legend.forEach(function(l){
        h += '<div class="trk-brush' + (brush === l.id ? " on" : "") + '" data-brush="' + esc(l.id) + '">'
          + '<input type="color" class="trk-color" data-color="' + esc(l.id) + '" value="' + esc(l.color) + '" title="Change color">'
          + '<input class="trk-label" data-label="' + esc(l.id) + '" value="' + esc(l.label) + '" maxlength="40" title="What this color means">'
          + '<span class="trk-n">' + (c[l.id] || 0) + '</span>'
          + '<button class="trk-x small" data-k="delcolor" data-id="' + esc(l.id) + '" title="Delete this color" aria-label="Delete color">&times;</button></div>';
      });
      h += '<button class="trk-brush' + (brush === "erase" ? " on" : "") + '" data-brush="erase"><span class="trk-ico">⌫</span><span class="trk-bl">Eraser — clear a parcel’s color</span>'
        + (c[""] ? '<span class="trk-n" title="Parcels with notes but no color">' + c[""] + '</span>' : '') + '</button>';
      h += '</div><div class="trk-row"><button class="trk-link" data-k="addcolor">+ Add color</button></div>';
    }
    var lb = lastBackup(), stale = !lb || (Date.now() - new Date(lb).getTime() > 14 * 864e5);
    h += '<div class="trk-foot"><button class="btn trk-small" data-k="export">Export backup</button>'
      + '<button class="btn trk-small" data-k="import">Import</button>'
      + '<div class="trk-backup' + (stale && c._total ? " stale" : "") + '">Saved in this browser · last backup: ' + (lb ? esc(fmtDate(lb)) : "never") + '</div></div>';
    if(!storageOk) h += '<div class="trk-warn">This browser can’t save data — changes will be lost when you close the page. Export a backup.</div>';
    el.innerHTML = h; el.hidden = false;
  }
  function setBrush(b){ brush = b; renderPanel(); updateHint(); }
  function promptName(msg, def){
    var n = prompt(msg, def || "");
    n = n == null ? null : n.replace(/\s+/g, " ").trim();
    return n ? n.slice(0, 80) : null;
  }
  function createSet(){
    var n = promptName("Name the new tracking set (e.g. 2027 new construction, Billings West):", "");
    if(!n) { renderPanel(); return; }
    var s = newSet(n); sets.push(s); save(s); selectSet(s.id); setBrush("notes");
  }
  function zoomToSet(){
    var b = null;
    shapeLayer.eachLayer(function(l){ var lb = l.getBounds(); if(lb.isValid()) b = b ? b.extend(lb) : L.latLngBounds(lb.getSouthWest(), lb.getNorthEast()); });
    if(b) map.fitBounds(b, {maxZoom: 18, padding: [40, 40]}); else toast("Nothing painted in this set yet");
  }
  (function wirePanel(){
    var el = document.getElementById("trkPanel");
    L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el);
    el.addEventListener("click", function(e){
      var b = e.target.closest("[data-k]");
      if(b){
        var k = b.dataset.k;
        if(k === "close") setOpen(false);
        else if(k === "rename" && cur){ var n = promptName("Rename this tracking set:", cur.name); if(n){ cur.name = n; save(cur); renderPanel(); } }
        else if(k === "zoom") zoomToSet();
        else if(k === "delset" && cur){
          var nP = Object.keys(cur.parcels).length;
          if(!confirm("Delete the tracking set “" + cur.name + "”" + (nP ? " and everything in it (" + nP + " parcel" + (nP === 1 ? "" : "s") + ", notes and history)" : "") + "? This can’t be undone unless you have a backup.")) return;
          var id = cur.id; delete dirty[id];
          sets = sets.filter(function(s){ return s.id !== id; });
          if(storageOk) dbDelete(id).catch(function(){});
          if(!sets.length){ var s = newSet("My tracking"); sets.push(s); save(s); }
          selectSet(sets[0].id);
        }
        else if(k === "addcolor" && cur){
          var used = cur.legend.map(function(l){ return l.color; });
          var col = NEW_COLORS.filter(function(x){ return used.indexOf(x) < 0; })[0] || "#ffffff";
          var l = {id: uid(), label: "New color", color: col};
          cur.legend.push(l); save(cur); brush = l.id; renderPanel(); updateHint();
          var inp = el.querySelector('[data-label="' + l.id + '"]'); if(inp){ inp.focus(); inp.select(); }
        }
        else if(k === "delcolor" && cur){
          var lg = legendById(b.dataset.id), used2 = counts()[b.dataset.id] || 0;
          if(!lg) return;
          if(!confirm("Delete the color “" + lg.label + "”?" + (used2 ? " " + used2 + " parcel" + (used2 === 1 ? " loses its" : "s lose their") + " color (notes are kept)." : ""))) return;
          Object.keys(cur.parcels).forEach(function(pk){ var p = cur.parcels[pk]; if(p.status === lg.id){ setStatus(p, null); prune(pk); } });
          cur.legend = cur.legend.filter(function(x){ return x.id !== lg.id; });
          if(brush === lg.id) brush = "notes";
          save(cur); drawAll(); renderPanel(); refreshCard(); updateHint();
        }
        else if(k === "export") exportBackup();
        else if(k === "import") document.getElementById("trkFile").click();
        return;
      }
      var br = e.target.closest("[data-brush]");
      if(br && !e.target.closest("input")) setBrush(br.dataset.brush);
    });
    // Clicking into a label / color box also picks that color as the brush.
    el.addEventListener("focusin", function(e){
      var id = e.target.dataset && (e.target.dataset.label || e.target.dataset.color);
      if(id && brush !== id){ brush = id; el.querySelectorAll(".trk-brush").forEach(function(x){ x.classList.toggle("on", x.dataset.brush === id); }); updateHint(); }
    });
    el.addEventListener("input", function(e){
      var t = e.target; if(!cur) return;
      if(t.dataset.color){ var l = legendById(t.dataset.color); if(l){ l.color = t.value; save(cur); drawAll(); refreshCard(); } }
    });
    el.addEventListener("change", function(e){
      var t = e.target; if(!cur) return;
      if(t.id === "trkSet"){ if(t.value === "__new") createSet(); else selectSet(t.value); return; }
      if(t.dataset.label){
        var l = legendById(t.dataset.label);
        if(l){ l.label = t.value.replace(/\s+/g, " ").trim().slice(0, 40) || l.label; save(cur); renderPanel(); refreshCard(); updateHint(); }
      }
    });
    el.addEventListener("keydown", function(e){ if(e.key === "Enter" && e.target.dataset && e.target.dataset.label) e.target.blur(); });
    document.getElementById("trkFile").addEventListener("change", function(){ var f = this.files && this.files[0]; this.value = ""; if(f) importBackup(f); });
  })();

  // ---------- Backup file ----------
  function exportBackup(){
    flush();
    var data = {app: "MTMatrix", kind: "parcel-tracking-backup", version: 1, exported: nowIso(), sets: sets};
    var blob = new Blob([JSON.stringify(data, null, 1)], {type: "application/json"});
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    var d = new Date(), pad = function(n){ return (n < 10 ? "0" : "") + n; };   // local date, not UTC
    a.download = "mtmatrix-tracking-backup-" + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(a.href); }, 2000);
    try{ localStorage.setItem("mtmatrix.trackBackup", nowIso()); }catch(e){}
    renderPanel();
    toast("Backup saved: " + sets.length + " tracking set" + (sets.length === 1 ? "" : "s"));
  }
  function validSet(s){ return s && typeof s.id === "string" && typeof s.name === "string" && Array.isArray(s.legend) && s.parcels && typeof s.parcels === "object"; }
  function importBackup(file){
    var reader = new FileReader();
    reader.onload = function(){
      var data;
      try{ data = JSON.parse(reader.result); }catch(e){ toast("That file isn't a tracking backup"); return; }
      if(!data || data.kind !== "parcel-tracking-backup" || !Array.isArray(data.sets)){ toast("That file isn't an MTMatrix tracking backup"); return; }
      var incoming = data.sets.filter(validSet), added = 0, replaced = 0, firstId = null;
      incoming.forEach(function(s){
        var have = setById(s.id);
        if(have){
          if(!confirm("Your browser already has the set “" + have.name + "”. Replace it with the copy from the backup (" + Object.keys(s.parcels).length + " parcels)?")) return;
          sets[sets.indexOf(have)] = s; replaced++;
        } else { sets.push(s); added++; }
        dirty[s.id] = s; if(!firstId) firstId = s.id;
      });
      // Drop an untouched empty starter set once real data arrives.
      sets = sets.filter(function(s){ var empty = !Object.keys(s.parcels).length && s.name === "My tracking"; if(empty && (added || replaced) && s.id !== firstId){ if(storageOk) dbDelete(s.id).catch(function(){}); return false; } return true; });
      flush();
      if(firstId) selectSet(firstId);
      toast(added || replaced ? ("Imported " + (added + replaced) + " set" + (added + replaced === 1 ? "" : "s") + (replaced ? " (" + replaced + " replaced)" : "")) : "Nothing imported");
    };
    reader.readAsText(file);
  }

  // ---------- Open / close tracking mode ----------
  function updateHint(){
    if(!open) return;
    var l = legendById(brush), z = map.getZoom() < C.MINZOOM;
    var msg = brush === "notes" ? "Tracking · click a parcel to open its notes"
      : brush === "erase" ? "Tracking · click parcels (or Box / Polygon) to clear their color"
      : "Tracking · click parcels (or Box / Polygon) to paint them “" + (l ? l.label : "") + "” · right-click for notes";
    C.setHint(msg + (z ? " · zoom in to load parcels" : ""));
  }
  map.on("zoomend", updateHint);
  function setOpen(on){
    open = !!on;
    try{ localStorage.setItem("mtmatrix.trackOpen", open ? "1" : ""); }catch(e){}
    document.getElementById("trackBtn").classList.toggle("primary", open);
    if(open) shapeLayer.addTo(map);
    else { map.removeLayer(shapeLayer); closeCard(); flush(); C.setHint("Click, box, or draw a polygon to add parcels"); }
    dotVisibility(); renderPanel(); updateHint();
  }
  document.getElementById("trackBtn").addEventListener("click", function(){ setOpen(!open); });
  document.addEventListener("keydown", function(e){ if(e.key === "Escape" && cardKey && !document.querySelector(".modal:not([hidden]):not(.floating)")) closeCard(); });

  // ---------- Hooks for index.html ----------
  window.MTTrack = {
    active: function(){ return open && !!cur; },
    parcelClick: parcelClick,
    parcelRightClick: function(feat){ openCard(feat); },
    paintMany: paintMany,
    afterParcelsLoad: function(){
      if(!open) return;
      shapeLayer.eachLayer(function(l){ if(l.bringToFront) l.bringToFront(); });
      updateHint();
    }
  };

  // ---------- Start: load saved sets ----------
  function start(list){
    // Clean out any entry saved without a parcel ID (early test builds could store one).
    (list || []).forEach(function(s){ if(s && s.parcels && s.parcels[""]){ delete s.parcels[""]; save(s); } });
    sets = (list || []).filter(validSet).sort(function(a, b){ return String(a.created).localeCompare(String(b.created)); });
    if(!sets.length){ var s = newSet("My tracking"); sets.push(s); save(s); }
    var want = null; try{ want = localStorage.getItem("mtmatrix.trackSet"); }catch(e){}
    selectSet(want);
    var was = null; try{ was = localStorage.getItem("mtmatrix.trackOpen"); }catch(e){}
    if(was) setOpen(true);
  }
  if(storageOk) dbAll().then(start, function(){ storageOk = false; start([]); });
  else start([]);
})();
