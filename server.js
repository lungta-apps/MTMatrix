/**
 * MTMatrix — backend proxy
 * ------------------------
 * Sits between the browser and Montana's public data sources. The browser
 * CANNOT call Montana directly (no CORS headers), so every request goes:
 *
 *   browser  ->  this server  ->  https://svc.mt.gov/msl/cadastralapi   (appraisal detail)
 *                             ->  Montana's ArcGIS parcel layers (shapes, address search; see PARCEL_SOURCES)
 *
 * Routes:
 *   GET /api/tax-years                 the tax years Montana has released, newest first (fills the Tax year menu)
 *   GET /api/slice?geocode=&taxYear=   one property: summary, dwelling + depreciation, unified features[],
 *                                      appraisal history (total value per year), land (Market Land +
 *                                      Ag/Forest), owners
 *   GET /api/owner-search?name=&countyId=&taxYear=
 *                                      parcels whose PRIMARY owner exactly matches the name (case-insensitive)
 *   GET /api/parcel?geocode=           one parcel shape (GeoJSON)
 *   GET /api/parcels?bbox=w,s,e,n      parcel shapes in the map view (simplified)
 *   GET /api/address?q=                address -> matching parcels (ArcGIS; cadastralapi has no address search)
 *   /api/account/...                   username/password accounts that sync tracking sets (sync.js; Postgres)
 * Also serves public/ (the whole frontend).
 *
 * Deployed on Vercel (mt-matrix.vercel.app) as a plain Express app; settings live
 * in the Vercel dashboard, not in this repo. See README.md.
 */

const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const API_BASE = "https://svc.mt.gov/msl/cadastralapi/api";
const USER_AGENT = "MTMatrix/0.1 (property-additions viewer)";
const FETCH_TIMEOUT_MS = 30000;

// --- tiny in-memory cache (keyed by url) so re-searching a parcel is instant ---
const cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// One well-behaved fetch to the cadastral API.
// Custom User-Agent + a hard timeout, exactly like the old GeocodeApp did.
// ---------------------------------------------------------------------------
async function cadastralFetch(endpoint, params) {
  const url = new URL(API_BASE + endpoint);
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  });
  const key = url.toString();

  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`Montana API returned ${res.status} for ${endpoint}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    cache.set(key, { at: Date.now(), data });
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Accept letters, digits + hyphens, 5–25 chars. Montana geocodes are
// alphanumeric — condo/unit parcels include letters (e.g. ...-0D18).
function cleanGeocode(raw) {
  if (typeof raw !== "string") return null;
  const g = raw.trim();
  if (!/^[0-9A-Za-z-]{5,25}$/.test(g)) return null;
  return g;
}

// Coarse property class from Summary value fields — drives the colored chip.
function classifyProperty(summary) {
  if ((summary.dwellingValue || 0) > 0 || (summary.mobileValue || 0) > 0) return "res";
  if ((summary.commercialValue || 0) > 0) return "comm";
  if ((summary.totalAgValue || 0) > 0 || (summary.totalForestValue || 0) > 0) return "ag";
  return "vac";
}

// "3390 CANYON DR   D18 UNIT" -> collapsed, trimmed
function buildAddress(summary) {
  const line = [summary.situsAddressLine1, summary.situsAddressLine2]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return line || "(no situs address on record)";
}

// A depreciation rating, e.g. "Very Good (9)". Prefer the description, fall
// back to the raw code ("VG"); blank / missing -> null.
function rating(desc, code) {
  const v = String(desc || code || "").trim();
  return v || null;
}

// Strip a leading code prefix like "33 - " or "CPA2 - " for display.
function stripCode(s) {
  return String(s || "").replace(/^\s*[A-Za-z0-9]+\s*-\s*/, "").trim();
}

// Fetch an endpoint but never throw — return [] and record a warning instead,
// so one missing/500 endpoint can't sink the whole lookup.
async function safeArray(endpoint, params, label, warnings) {
  try {
    const data = await cadastralFetch(endpoint, params);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    warnings.push(`Couldn't load ${label} (${err.status || err.message}).`);
    return [];
  }
}

// Like safeArray, but for endpoints that return an object (e.g. /v1/AgForest).
async function safeObject(endpoint, params, label, warnings) {
  try {
    const data = await cadastralFetch(endpoint, params);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch (err) {
    warnings.push(`Couldn't load ${label} (${err.status || err.message}).`);
    return {};
  }
}

const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const txt = (v) => String(v == null ? "" : v).trim();

// ---- Land tab: Market Land items + Ag/Forest items, kept close to the record ----
function marketLandItems(items) {
  return (items || []).map((m) => ({
    method: txt(m.method) || null,       // "Sqft", "Acre", ...
    type: txt(m.type) || null,           // "Primary Site", "Category 5", ...
    width: num(m.width),
    depth: num(m.depth),
    sqFt: num(m.sqFt),
    acres: num(m.acres),
    classCode: txt(m.classCode) || null,
    value: num(m.value),
  }));
}
function agForestItems(obj) {
  const list = Array.isArray(obj && obj.agForestLands) ? obj.agForestLands : [];
  return list.map((a) => ({
    acreType: txt(a.typeDescription) || txt(a.type) || "(acre type not set)", // "NQ - Non Qualified Ag Land"
    acres: num(a.acres),
    classCode: txt(a.classCode) || null,
    perAcreValue: num(a.perAcreValue),
    value: num(a.value),
  }));
}

// ---- Owner tab ----
function ownerItems(items) {
  return (items || [])
    .map((o) => {
      const street = [o.address1, o.address2, o.address3].map(txt).filter(Boolean).join(", ");
      const csz = [txt(o.city), [txt(o.state), txt(o.zip)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      return {
        name: txt(o.fullName) || "(no name)",
        primary: !!o.isPrimaryOwner,
        pct: num(o.percentOwnership),
        interest: txt(o.interestType) || null,
        mailing: street || null,
        cityStateZip: csz || null,
        country: txt(o.country) || null,
      };
    })
    .sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0));
}

// Owner names compare ignoring capitalization, commas/periods and extra spaces
// ("Kraus, Ricinda L" == "KRAUS RICINDA L"). Word order and initials still have to match.
function ownerKey(s) {
  return String(s || "").toUpperCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
}

// ---- feature normalizers: every source becomes the SAME shape ----
// { group, description, area, areaUnit, dims, cost, year }
// `dims` is a fallback measurement string (e.g. "25 × 10 ft") used when a
// line-item has no square footage but does carry width/length/height.

function dwellingAdditionFeatures(dwellings) {
  const feats = [];
  (dwellings || []).forEach((d) => {
    (Array.isArray(d.additions) ? d.additions : []).forEach((a) => {
      feats.push({
        group: "Dwelling Additions",
        description: stripCode(a.firstDescription || a.first) || "(unlabeled)",
        area: a.area ?? null,
        areaUnit: "sf",
        dims: null, // dwelling additions carry only area, no width/length/height
        cost: a.cost ?? null,
        year: a.year || null,
      });
    });
  });
  return feats;
}

function buildingFeatures(items) {
  return (items || []).map((b) => {
    const pct = typeof b.pctGood === "number" ? b.pctGood : null;
    const rcn = typeof b.rcn === "number" ? b.rcn : null;
    // depreciated estimate when we have pctGood; otherwise fall back to RCN
    const cost = rcn == null ? null : pct == null ? rcn : Math.round(rcn * pct);
    let desc = stripCode(b.improvementDescription || b.improvementCode) || "(improvement)";
    if (b.qty && b.qty > 1) desc += ` (×${b.qty})`;
    // Many improvements (fences, some garages/concrete) have no total area but
    // do carry width/length/height (in feet). Fall back to those dimensions.
    const area = b.area || null;
    let dims = null;
    if (area == null) {
      const parts = [b.width, b.length, b.height].map(Number).filter((v) => v > 0);
      if (parts.length) dims = parts.join(" × ") + " ft";
    }
    return {
      group: "Buildings & Improvements",
      description: desc,
      area,
      areaUnit: "sf",
      dims,
      cost,
      year: b.yearBlt || null,
    };
  });
}

function commercialFeatures(items) {
  return (items || []).map((c) => {
    const d = c.buildingDetail || c;
    const desc =
      [d.buildingName, stripCode(d.structureTypeDescription)].filter(Boolean).join(" — ") ||
      "Commercial building";
    return {
      group: "Commercial Buildings",
      description: desc,
      area: d.totalArea || null,
      areaUnit: "sf",
      dims: null,
      cost: d.rcnld ?? null,
      year: d.yearBuilt || null,
    };
  });
}

// Ag/forest land features come straight from the Summary value fields
// (verified present), so no separate endpoint call is needed.
function agForestFeatures(s) {
  const pairs = [
    ["Grazing", s.grazingAcres, s.grazingValue],
    ["Irrigated", s.irrigatedAcres, s.irrigatedValue],
    ["Continuous crop", s.continuousCropAcres, s.continuousCropValue],
    ["Wild hay", s.wildHayAcres, s.wildHayValue],
    ["Fallow", s.fallowAcres, s.fallowValue],
    ["Farm site", s.farmSiteAcres, s.farmSiteValue],
    ["ROW", s.rowAcres, s.rowValue],
    ["Forest", s.totalForestAcres, s.totalForestValue],
  ];
  const feats = [];
  pairs.forEach(([name, acres, value]) => {
    if ((acres || 0) > 0 || (value || 0) > 0) {
      feats.push({
        group: "Ag / Forest Land",
        description: `${name} land`,
        area: acres || null,
        areaUnit: "acres",
        dims: null,
        cost: value ?? null,
        year: null,
      });
    }
  });
  return feats;
}

// Yellowstone County's tax page for a parcel. The county's property ID is the same number as the
// state's (checked 2026-12-28), so no call to the county is needed. Null for other counties (geocode
// not starting with 03) and for new lots the state hasn't given a property ID yet.
function countyTaxUrl(geocode, propertyId) {
  const id = Number(propertyId);
  if (!/^03/.test(String(geocode || "")) || !Number.isInteger(id) || id <= 0) return null;
  return `https://www.yellowstonecountymt.gov/treasurer/PropertySearch/csaprop.asp?propid=${id}`;
}

// ---------------------------------------------------------------------------
// TAX YEARS:  GET /api/tax-years  ->  { years: [2027, 2026, 2025] }
// Montana releases a new tax year every January (no fixed day) and keeps about three. It has no "list
// all years" call, only years per parcel, and single parcels can lack a year. So ask about a few
// long-established parcels in different counties: a year counts as released once most of them have it.
// ---------------------------------------------------------------------------
const YEAR_PROBES = [
  "03-1032-28-3-01-01-0000", // Yellowstone
  "03062806211010000",       // Yellowstone
  "04220020214010000",       // Missoula
  "06139534101010000",       // Gallatin
  "05188728104160000",       // Lewis and Clark
];
// Newest first. Montana's own order varies from parcel to parcel.
function sortYears(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(Number).filter((y) => y > 1900))].sort((a, b) => b - a);
}
async function releasedTaxYears() {
  const quiet = (p) => p.then((v) => v, () => null);
  const answers = (await Promise.all(YEAR_PROBES.map(async (geocode) => {
    const years = sortYears(await quiet(cadastralFetch("/v1/TaxYear", { geocode })));
    return years.length ? { geocode, years } : null;
  }))).filter(Boolean);
  if (answers.length < 2) throw new Error("not enough answers from Montana");
  const most = (n) => n > answers.length / 2;
  const years = sortYears(answers.flatMap((a) => a.years)).filter((y) => most(answers.filter((a) => a.years.includes(y)).length));
  // The newest year becomes the default, so also make sure its property records can really be opened.
  if (years.length > 1) {
    const recs = await Promise.all(answers.map((a) => quiet(cadastralFetch("/v1/Properties/Summary", { geocode: a.geocode, taxYear: years[0] }))));
    if (!most(recs.filter((r) => r && r.geoCode).length)) years.shift();
  }
  if (!years.length) throw new Error("no tax years found");
  return years;
}
app.get("/api/tax-years", async (req, res) => {
  try {
    const years = await releasedTaxYears();
    res.set("Cache-Control", "public, max-age=0, s-maxage=3600"); // Vercel re-checks with Montana hourly
    return res.json({ years });
  } catch (err) {
    return res.status(502).json({ error: `Couldn't get the tax years (${err.message}).` });
  }
});

// A new lot: on the state's parcel map with a geocode, but with no property record for any year yet.
// Same shape as a normal /api/slice answer with everything empty, so it can be listed and tracked.
// Null if the parcel has records for some other year, or isn't on the map (e.g. a mistyped geocode).
async function newLot(geocode) {
  if (sortYears(await cadastralFetch("/v1/TaxYear", { geocode })).length) return null;
  if (!(await findParcel(geocode)).length) return null;
  return {
    property: {
      geocode, noDetails: true, taxYear: null, propertyType: "No details yet", cls: "vac",
      address: "No state details yet", cityStateZip: "", category: null, subCategory: null,
      landType: null, countyTaxUrl: null,
    },
    dwelling: null, appraisals: [], features: [],
    land: { market: [], ag: [], agTotalAcres: null },
    owners: [], warnings: [],
  };
}

// ---------------------------------------------------------------------------
// THE endpoint:  GET /api/slice?geocode=...&taxYear=...
// Returns a normalized shape so the frontend never sees Montana's raw payload.
// &fallback=1: if the parcel has no record for that year, use its newest earlier year instead
// (property.taxYear says which year came back; the page labels it).
// ---------------------------------------------------------------------------
app.get("/api/slice", async (req, res) => {
  const geocode = cleanGeocode(req.query.geocode);
  if (!geocode) {
    return res.status(400).json({
      error: "Invalid geocode. Expected 5–25 characters: letters, digits, and hyphens.",
    });
  }

  const warnings = [];

  try {
    // 1) Resolve tax year (REQUIRED by the detail endpoints — no 'latest' default).
    let taxYear = req.query.taxYear;
    if (!taxYear) {
      const years = sortYears(await cadastralFetch("/v1/TaxYear", { geocode }));
      if (years.length === 0) {
        const bare = await newLot(geocode);
        if (bare) return res.json(bare);
        return res.status(404).json({ error: "No tax years found for that geocode. Check the number." });
      }
      taxYear = years[0];
    }

    // 2) Summary — property type, address, and which detail endpoints have data.
    let summary = await cadastralFetch("/v1/Properties/Summary", { geocode, taxYear });
    if ((!summary || !summary.geoCode) && req.query.fallback === "1") {
      const earlier = sortYears(await cadastralFetch("/v1/TaxYear", { geocode })).filter((y) => y < Number(taxYear));
      if (earlier.length) {
        taxYear = earlier[0];
        summary = await cadastralFetch("/v1/Properties/Summary", { geocode, taxYear });
      }
    }
    if (!summary || !summary.geoCode) {
      const bare = await newLot(geocode);
      if (bare) return res.json(bare);
      return res.status(404).json({ error: "No property details found for that geocode and tax year. If the parcel was split recently, the state may not have added its details yet." });
    }

    const property = {
      geocode,
      taxYear: Number(taxYear),
      propertyType: summary.propertyType || summary.subCategoryDescription || "Unknown",
      cls: classifyProperty(summary),
      address: buildAddress(summary),
      cityStateZip: (summary.situsCityStateZip || "").trim(),
      category: summary.category || null,
      subCategory: summary.subCategoryDescription || summary.subCategory || null,
      // Land tab "Type": category + subcategory, e.g. "RP, Residential Property".
      landType:
        [txt(summary.category), txt(summary.subCategoryDescription) || txt(summary.subCategory)]
          .filter(Boolean)
          .join(", ") || null,
      countyTaxUrl: countyTaxUrl(summary.geoCode, summary.propertyId),
    };

    // 3) Decide which detail endpoints to call from the Summary value fields,
    //    then fetch them in parallel. Each call is failure-tolerant.
    const wantDwelling = (summary.dwellingValue || 0) > 0;
    const wantCommercial = (summary.commercialValue || 0) > 0;

    const [dwellings, buildings, commercial, history, marketLand, agForest, owners] = await Promise.all([
      wantDwelling
        ? safeArray("/Dwelling", { geocode, taxYear }, "dwelling", warnings)
        : Promise.resolve([]),
      // Always check Buildings — detached improvements (paving, sheds, fences)
      // show up on residential, commercial, and even "vacant" parcels.
      safeArray("/v1/Buildings", { geocode, taxYear }, "buildings", warnings),
      wantCommercial
        ? safeArray("/CommercialBuilding", { geocode, taxYear }, "commercial buildings", warnings)
        : Promise.resolve([]),
      // Appraisal history: every published year at once (no taxYear param).
      safeArray("/v1/Appraisal/History", { geocode }, "appraisal history", warnings),
      // Land + Owner tabs. Cheap calls; empty results are normal (e.g. condos have no Market Land).
      safeArray("/MarketLand", { geocode, taxYear }, "market land", warnings),
      safeObject("/v1/AgForest", { geocode, taxYear }, "ag/forest land", warnings),
      safeArray("/v1/Properties/Owner", { geocode, taxYear }, "owners", warnings),
    ]);

    const ag = agForestItems(agForest);
    const land = {
      market: marketLandItems(marketLand),
      ag,
      agTotalAcres: ag.length ? Math.round(ag.reduce((s, a) => s + (a.acres || 0), 0) * 1000) / 1000 : null,
    };

    // Total appraised value per tax year, oldest first (e.g. 2024, 2025, 2026).
    // Land/building splits are deliberately left out.
    const seenYears = new Set();
    const appraisals = history
      .map((h) => ({ year: Number(h.taxYear) || null, total: typeof h.finalTotalValue === "number" ? h.finalTotalValue : null }))
      .filter((a) => a.year && !seenYears.has(a.year) && seenYears.add(a.year))
      .sort((a, b) => a.year - b.year);

    // 4) Residential dwelling detail (for the header card), when present.
    let dwelling = null;
    if (dwellings.length > 0) {
      const d = dwellings[0];
      const det = Array.isArray(d.details) && d.details[0] ? d.details[0] : d;
      dwelling = {
        yearBuilt: det.yearBuilt ?? null,
        age: det.age ?? null,
        sfla: det.sfla ?? null,
        grade: det.grade ?? null,
        rcnld: det.rcnld ?? null,
        pctGood: det.pctGood ?? null,
        // Depreciation ratings (the "Desirability" block on the property record).
        // The overall CDU is usually blank ("n/a"), so it isn't surfaced.
        condition: rating(det.physicalConditionDescription, det.physicalCondition),
        propertyDesirability: rating(det.propertyDesirabilityDescription, det.propertyDesirability),
        locationDesirability: rating(det.locationDesirabilityDescription, det.locationDesirability),
      };
    }

    // 5) Everything becomes ONE unified feature list, behind the same contract.
    const features = [
      ...dwellingAdditionFeatures(dwellings),
      ...buildingFeatures(buildings),
      ...commercialFeatures(commercial),
      ...agForestFeatures(summary),
    ];

    if (features.length === 0) {
      warnings.push("No features or improvements on record for this parcel.");
    }

    return res.json({ property, dwelling, appraisals, features, land, owners: ownerItems(owners), warnings });
  } catch (err) {
    const status = err.name === "AbortError" ? 504 : err.status || 502;
    const msg =
      status === 504
        ? "Montana's server took too long to respond. Try again."
        : `Couldn't reach Montana's cadastral API (${err.message}).`;
    return res.status(status).json({ error: msg });
  }
});

// ===========================================================================
// OWNER SEARCH:  GET /api/owner-search?name=&countyId=&taxYear=
// cadastralapi /v1/Properties/Search is loose (partial matches, and matches any
// owner on the parcel, not just the primary one), so we filter its results here:
// keep only parcels whose PRIMARY owner equals the name, ignoring capitalization,
// commas/periods and extra spaces. countyId = the geocode's 2-digit county prefix
// (03 = Yellowstone, 56 = Lincoln). One county per search. &fallback=1: no match in that tax year ->
// look in the year before (a newly released year can still be filling in).
// ===========================================================================
app.get("/api/owner-search", async (req, res) => {
  const name = String(req.query.name || "").replace(/\s+/g, " ").trim();
  if (name.length < 3) return res.status(400).json({ error: "Enter at least 3 characters of an owner name." });
  if (name.length > 120) return res.status(400).json({ error: "Owner name is too long." });
  const cid = String(req.query.countyId || "").trim();
  if (!/^\d{1,2}$/.test(cid) || +cid < 1 || +cid > 56) return res.status(400).json({ error: "Choose a county." });
  const countyId = cid.padStart(2, "0");
  const taxYear = /^\d{4}$/.test(String(req.query.taxYear || "")) ? req.query.taxYear : undefined;

  const want = ownerKey(name);
  const exact = (list) => {
    const seen = new Set();
    return (Array.isArray(list) ? list : [])
      .filter((r) => r && r.geoCode && ownerKey(r.primaryOwnername) === want)
      .filter((r) => !seen.has(r.geoCode) && seen.add(r.geoCode))
      .map((r) => ({
        geocode: r.geoCode,
        owner: txt(r.primaryOwnername),
        address: [r.addressLine1, r.addressLine2].map(txt).filter(Boolean).join(" "),
        cityStateZip: txt(r.cityStateZip),
      }));
  };

  const search = async (taxYear) => {
    // 1) Ask Montana for the name as typed.
    let matches = exact(await cadastralFetch("/v1/Properties/Search", { countyId, taxYear, ownerName: name }));
    // 2) Punctuation is stored inconsistently ("KRAUS, RICINDA L" in one county, "KRAUS KENNETH" in
    //    another), so if nothing matched, ask again with just the first word and filter exactly.
    if (!matches.length) {
      const first = want.split(" ")[0];
      if (first && first.length >= 2 && first !== want) {
        try {
          matches = exact(await cadastralFetch("/v1/Properties/Search", { countyId, taxYear, ownerName: first }));
        } catch (e) {
          /* a very common first word can be too broad for Montana's search — treat as no match */
        }
      }
    }
    return matches;
  };

  try {
    let matches = await search(taxYear);
    if (!matches.length && taxYear && req.query.fallback === "1") matches = await search(String(taxYear - 1));
    matches.sort((a, b) => (a.address || "~").localeCompare(b.address || "~") || a.geocode.localeCompare(b.geocode));
    return res.json({ matches, count: matches.length, countyId });
  } catch (err) {
    const status = err.name === "AbortError" ? 504 : 502;
    return res.status(status).json({
      error:
        status === 504
          ? "Montana's owner search took too long. Try again."
          : `Owner search failed (${err.message}).`,
    });
  }
});

// ===========================================================================
// MAP: parcel geometry from Montana's public ArcGIS parcel layers (cadastralapi has NO geometry).
// The state publishes two copies with the same fields:
//   1. the one the official cadastral website draws (svc.mt.gov/msl/cadastral). Updated sooner, so recent
//      splits show up; this is the one we use.
//   2. msdi_cadastral_map_v1, which can lag behind it. Only used when the first one fails.
// ===========================================================================
const PARCEL_SOURCES = [
  { name: "cadastral website layer", timeoutMs: 10000,
    url: "https://services.arcgis.com/qnjIrwR8z5Izc0ij/arcgis/rest/services/Cadastral_Application_Support/FeatureServer/5/query" },
  { name: "msdi_cadastral_map_v1", timeoutMs: FETCH_TIMEOUT_MS,
    url: "https://gisservice.mt.gov/arcgis/rest/services/msdi_cadastral_map_v1/MapServer/1/query" },
];
const SOURCE_PAUSE_MS = 60 * 1000;   // after the main source fails, go straight to the backup for a minute
let mainPausedUntil = 0;

async function arcgisFetch(params) {
  const [main, backup] = PARCEL_SOURCES;
  if (Date.now() >= mainPausedUntil) {
    try {
      return await queryParcels(main, params);
    } catch (err) {
      mainPausedUntil = Date.now() + SOURCE_PAUSE_MS;
      console.warn(`Parcel source "${main.name}" failed (${err.message}); using "${backup.name}".`);
    }
  }
  return queryParcels(backup, params);
}

async function queryParcels(source, params) {
  const url = new URL(source.url);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const key = url.toString();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  // Montana's ArcGIS service intermittently answers "Error performing query operation";
  // one short retry clears most of those.
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), source.timeoutMs);
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: controller.signal });
      if (!res.ok) { const e = new Error(`ArcGIS returned ${res.status}`); e.status = res.status; e.retry = res.status >= 500; throw e; }
      const data = await res.json();
      if (data && data.error) { const e = new Error(data.error.message || "ArcGIS query error"); e.status = 502; e.retry = true; throw e; }
      cache.set(key, { at: Date.now(), data });
      return data;
    } catch (err) {
      if (attempt >= 2 || !err.retry) throw err;
      await new Promise((r) => setTimeout(r, 400));
    } finally { clearTimeout(timer); }
  }
}

// ArcGIS polygon rings -> GeoJSON FeatureCollection (Leaflet reads this directly).
function arcgisToGeoJSON(features) {
  return {
    type: "FeatureCollection",
    features: (features || [])
      .filter((f) => f.geometry && Array.isArray(f.geometry.rings))
      .map((f) => {
        const a = f.attributes || {};
        const props = { PARCELID: a.PARCELID || a.parcelid };
        // Street address rides along when the query asked for it (/api/parcels does, for parcel tracking).
        if (a.AddressLine1) props.ADDRESS = String(a.AddressLine1).trim();
        if (a.CityStateZip) props.CITYSTATEZIP = String(a.CityStateZip).trim();
        // No tax year = the state has no details on it yet (only known when the query asked for TaxYear).
        if ("TaxYear" in a && !a.TaxYear) props.NODETAILS = true;
        const taxUrl = countyTaxUrl(props.PARCELID, a.PropertyID);
        if (taxUrl) props.TAXURL = taxUrl;
        return { type: "Feature", properties: props, geometry: { type: "Polygon", coordinates: f.geometry.rings } };
      }),
  };
}

// One parcel by geocode — tries PARCELID formatting variants (formatting is
// inconsistent in the layer, so we try as-is, hyphen-stripped, and upper-case).
async function findParcel(geocode) {
  // The layer stores PARCELID without hyphens, so try that form first. One variant
  // erroring (ArcGIS sometimes errors on a particular form) doesn't stop the others.
  const variants = [...new Set([
    geocode.replace(/-/g, "").toUpperCase(),
    geocode.replace(/-/g, ""),
    geocode,
    geocode.toUpperCase(),
  ])];
  let lastErr = null;
  for (const v of variants) {
    try {
      const data = await arcgisFetch({
        where: `PARCELID='${v}'`,
        outFields: "PARCELID,PropertyID",
        returnGeometry: "true",
        outSR: "4326",
        f: "json",
      });
      if (Array.isArray(data.features) && data.features.length > 0) {
        return data.features;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return [];
}
app.get("/api/parcel", async (req, res) => {
  const geocode = cleanGeocode(req.query.geocode);
  if (!geocode) return res.status(400).json({ error: "Invalid geocode." });
  try {
    return res.json(arcgisToGeoJSON(await findParcel(geocode)));
  } catch (err) {
    return res.status(err.status || 502).json({ error: `Parcel geometry lookup failed (${err.message}).` });
  }
});

// Which of these parcels have state details yet?  GET /api/has-details?geocodes=a,b,c  (up to 100)
// -> { parcels: { "<geocode>": { details: true|false, address, cityStateZip } } }; parcels not on the map are left out.
// New lots sit on the parcel map with no tax year until the state adds their records. Only the main source is
// asked: the backup lags behind it, so it could call a finished parcel blank.
app.get("/api/has-details", async (req, res) => {
  const list = [...new Set(String(req.query.geocodes || "").split(",").map(cleanGeocode).filter(Boolean)
    .map((g) => g.replace(/-/g, "").toUpperCase()))].slice(0, 100);
  if (!list.length) return res.status(400).json({ error: "No valid geocodes." });
  try {
    const data = await queryParcels(PARCEL_SOURCES[0], {
      where: `PARCELID IN (${list.map((g) => `'${g}'`).join(",")})`,
      outFields: "PARCELID,TaxYear,AddressLine1,CityStateZip",
      returnGeometry: "false",
      f: "json",
    });
    const parcels = {};
    (data.features || []).forEach(({ attributes: a }) => {
      const was = parcels[a.PARCELID];
      if (was && was.details) return;   // a parcel drawn in several pieces: any piece with details counts
      parcels[a.PARCELID] = { details: !!a.TaxYear, address: txt(a.AddressLine1) || "", cityStateZip: txt(a.CityStateZip) || "" };
    });
    return res.json({ parcels });
  } catch (err) {
    return res.status(err.status || 502).json({ error: `Details check failed (${err.message}).` });
  }
});

// All parcels intersecting a map view. bbox = west,south,east,north (lng/lat).
app.get("/api/parcels", async (req, res) => {
  const bbox = String(req.query.bbox || "").split(",").map(Number);
  if (bbox.length !== 4 || bbox.some((x) => !isFinite(x))) {
    return res.status(400).json({ error: "bbox must be 'west,south,east,north'." });
  }
  const [w, s, e, n] = bbox;
  // &blank=1: only the lots with no state details yet (few enough to show for a whole town at once).
  const blankOnly = req.query.blank === "1";
  // Simplify geometry proportional to the view width so payloads stay small and fast
  // regardless of zoom (outlines look identical at map zoom; avoids the 30s timeout on
  // heavy full-geometry responses when ArcGIS is slow).
  const maxOffset = Math.abs(e - w) / 4000;
  try {
    const data = await arcgisFetch({
      ...(blankOnly ? { where: "TaxYear IS NULL" } : {}),
      geometry: `${w},${s},${e},${n}`,
      geometryType: "esriGeometryEnvelope",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: "PARCELID,PropertyID,AddressLine1,CityStateZip,TaxYear",
      returnGeometry: "true",
      outSR: "4326",
      maxAllowableOffset: String(maxOffset),
      geometryPrecision: "6",
      resultRecordCount: "1000",
      f: "json",
    });
    const fc = arcgisToGeoJSON(data.features);
    fc.exceededTransferLimit = !!data.exceededTransferLimit;
    return res.json(fc);
  } catch (err) {
    return res.status(err.status || 502).json({ error: `Parcel map lookup failed (${err.message}).` });
  }
});

// ADDRESS SEARCH: find parcels by street address via the ArcGIS parcels layer.
// cadastralapi has NO address search (its Swagger Search takes countyId/ownerName/
// geocode/etc., not an address), but ArcGIS layer 1 carries AddressLine1 /
// AddressLine2 / CityStateZip attributes we can LIKE-match.
app.get("/api/address", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 3) {
    return res.status(400).json({ error: "Enter at least 3 characters of an address." });
  }
  // Tokenize; strip anything unsafe in a LIKE (this also removes % and _ wildcards).
  const tokens = q
    .toUpperCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^0-9A-Z#/\-]/g, ""))
    .filter(Boolean)
    .slice(0, 8);
  if (!tokens.length) {
    return res.status(400).json({ error: "Enter an address to search." });
  }
  const esc = (s) => s.replace(/'/g, "''");
  const where = tokens
    .map((t) => `(UPPER(AddressLine1) LIKE '%${esc(t)}%' OR UPPER(CityStateZip) LIKE '%${esc(t)}%')`)
    .join(" AND ");
  try {
    const data = await arcgisFetch({
      where,
      outFields: "PARCELID,AddressLine1,AddressLine2,CityStateZip",
      returnGeometry: "false",
      resultRecordCount: "25",
      orderByFields: "AddressLine1",
      f: "json",
    });
    const seen = new Set();
    const matches = (data.features || [])
      .map((f) => f.attributes || {})
      .filter((a) => a.PARCELID && !seen.has(a.PARCELID) && seen.add(a.PARCELID))
      .map((a) => ({
        geocode: a.PARCELID,
        address: [a.AddressLine1, a.AddressLine2].map((s) => (s || "").trim()).filter(Boolean).join(" "),
        cityStateZip: (a.CityStateZip || "").trim(),
      }));
    return res.json({
      matches,
      count: matches.length,
      exceededTransferLimit: !!data.exceededTransferLimit,
    });
  } catch (err) {
    return res.status(err.status || 502).json({ error: `Address lookup failed (${err.message}).` });
  }
});

// Accounts + tracking-set sync (username/password; needs DATABASE_URL — see sync.js)
app.use("/api/account", require("./sync"));

// Serve the frontend
app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => {
  console.log(`\n  MTMatrix running:  http://localhost:${PORT}\n`);
});
