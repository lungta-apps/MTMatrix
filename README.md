# MTMatrix

Compare property features side by side using real appraisal data from the Montana Cadastral API.

Pick parcels on a map (or search by geocode or address) and MTMatrix pulls each one's dwelling additions, buildings and improvements, commercial buildings, ag/forest land, depreciation ratings, and appraised values into one **Feature Matrix**: one row per property, one column per feature type. It flags properties that don't match the rest, so inconsistencies across a condo or townhome series stand out.

Built for Montana DOR appraisers, not the general public.

| | |
|---|---|
| **Live app** | https://mt-matrix.vercel.app |
| **GitHub** | https://github.com/lungta-apps/MTMatrix (branch `main`) |
| **Hosting** | Vercel, auto-deploys every push to `main` (see [Deployment](#deployment)) |
| **Stack** | Node.js + Express proxy, one static HTML page (vanilla JS, Leaflet, MapLibre, SheetJS) |
| **Data** | Montana `cadastralapi` (appraisal detail) + Montana ArcGIS parcels layer (shapes, address search) |
| **Last updated** | 2026-11-23 |

---

## Features

**Finding properties**
- **Search by geocode or address.** One box does both. Geocodes work with or without hyphens. An address with one match loads right away; several matches open a picker.
- **Search by primary owner.** Type an owner name, pick a county (one at a time), and every parcel whose *primary* owner matches loads into the list (up to 50) and is highlighted on the map. Matching is exact except for capitalization, commas/periods and extra spaces, so `kraus ricinda l` finds `KRAUS, RICINDA L`, but `KRAUS RICINDA` does not.
- **Tabs: Features · Owner · Land** (a Summary tab is marked "soon"). Every tab shows the same listed parcels. Owner = all owners (primary marked), ownership %, interest type, mailing address. Land = category/subcategory (e.g. `RP, Residential Property`), Market Land (method, type, sq ft or acres) and Ag/Forest land (acres per acre type + total). On the Land tab, **land type chips** filter the list (click to hide/show a type, Shift-click to show only that type) and **Totals** sums the listed properties' land: Market Land square feet and acres (each item counted under its method), Ag/Forest acres per acre type, and an all-land acre total. The sidebar, tables, exports and totals all follow the map view and the land type filter (footer shows shown/total, e.g. `3/15`). The **Table** button opens the matrix for whichever tab is showing (Feature, Owner or Land Matrix) and stays on it until it's closed; exports follow that table.
- **Parcel map.** Search flies the map to the parcel. At zoom 16+ parcel outlines load and can be clicked. Below zoom 16, listed parcels are still drawn (outline + dot), so county-wide owner search results stay visible zoomed out.
- **Lots with no state details are pink.** Lots on the parcel map that the state has no current details for (mostly new subdivisions) are shaded pink, from zoom 12 in, so they stand out across town. Selected and tracked lots keep their usual colors.
- **Map selection tools.** Click a parcel to add it, right-click a listed parcel to remove it, or select an area with **Box** or **Polygon** (up to 50 parcels per area selection).
- **Resizable layout.** Drag the divider between the map and Properties to give either side more room (arrow keys work when it's focused; double-click resets). Remembered on this browser.
- **Basemap picker.** OpenFreeMap Dark (vector, default, sharp to zoom 20), Esri Dark Gray, or Esri World Imagery. Your choice is remembered; `?basemap=ofm|esri|imagery` in the URL overrides it.

**The Feature Matrix (table)**
- Rows are properties. Columns are Address, Geocode, Type, the three depreciation ratings (**Condition**, **Desirability**, **Location**), the total appraised value for each published tax year (e.g. **2024 Value**, **2025 Value**, **2026 Value**; years follow the appraisal history automatically), then one column per feature type (for example "Deck, Wood"), with a colored dot showing its group.
- Each cell lists the actual items: area in sq ft (or acres), or `W × L × H ft` when only dimensions exist, or ✓ when the feature is present with no size. Multiple items show as `×N`.
- **Owner Matrix and Land Matrix.** Opening the table from the Owner or Land tab gives a table of that tab's data instead (Owner: primary/other owners, ownership %, interest type, mailing address; Land: land type, Method, Type, **Sq ft** and **Acres** as separate numeric columns, one acres column per ag/forest acre type, total ag acres). They support hiding columns and all exports; change detection is Feature Matrix only.
- **Change detection.** With 3 or more properties, a red **"N differ"** pill appears on any column where some properties don't match the rest. Click a pill to highlight those cells, or **Check all** for every column. Appraised-value columns are left out (values naturally differ). Rule of thumb: if 50%+ of properties have a feature, flag the ones missing it or with a different size than the most common one; if under 50% have it, flag the ones that do.
- **Table ↔ map link.** The locate pin on a row (or clicking a property in the side panel or on the map) flies the map to that parcel and highlights it in amber on the map and in every open table.
- **Bookmarks.** Click a row to mark it in cyan as a place-keeper.
- **Hide columns.** Header **×** or the **Columns** picker (show/hide by group). Remembered between visits.
- **Floating or pop-out window.** The table opens as a draggable, resizable panel, or **Pop out** into its own browser window for a second monitor. The pop-out stays in sync with the map page and has a **Dock** button.
- **Export.** Copy (paste into Excel), CSV, or Excel `.xlsx`. Exports follow the visible columns; geocodes stay text.

**Side panel**
- Properties list with per-property measurements, a line of total appraised values by year, and an estimated-value total (a rough sum of feature costs, not an appraisal).
- **Hide the panel:** the arrow on the divider between the map and the panel slides it off the screen and gives the map the room; the arrow at the right edge brings it back at the size it was. Remembered in the browser.
- **Full-screen map:** the ⤢ button at the end of the map toolbar fills the screen with the map (toolbar, tracking panel and parcel card come along; the Properties sidebar is hidden). Esc or the button again comes back.
- **Address numbers on the map:** zoomed in close (zoom 18+), each parcel shows its house number. A parcel with no address shows the short form of its geocode instead (`3-08-11` from `03-1032-29-3-08-11-0000`; the last four are added when they aren't `0000`).

**Parcel tracking (construction tracking)**
- The **Track** button on the map always opens the list of your **tracking sets** and a **+ New set** button. While the list is showing, map clicks select parcels as usual.
- **Make a set:** select parcels (click them, or use **Box** / **Polygon**), click Track, then **+ New set from N selected parcels** and name it (e.g. "2027 new construction, Billings West"). Those parcels — and only those — make up the set; each starts **white**.
- **Open a set** from the list (it zooms to its parcels and loads them into the Properties side panel, up to 50); **‹ Sets** goes back and takes them out of the list again (parcels you selected yourself stay). To grow a set: go back to the list, select more parcels, open the set and click **Add N selected parcels to this set** (or right-click a parcel → *Add it to this set*).
- **Colors:** each set has its own legend of colors with meanings you choose (it starts with Foundation, Framing, Dried in, Complete, Revisit). Pick a color, then click parcels, or use Box / Polygon to paint the set's parcels in an area. The **Eraser** turns a parcel back to white. To let go of a color, label or the eraser (so clicking a parcel opens its card again), press **Esc**, click it again, or click an empty spot on the map.
- **Labels:** short codes with a meaning you write (e.g. **NQ** = Non-qual). Pick a label, then click parcels to add or remove it; a parcel can have several. Codes show on the parcel when zoomed in.
- **Reorder** colors and labels by dragging the ⠿ grip on the left of a row (or focus the grip and use ↑ / ↓); the card and the label codes on the map follow that order.
- **Rename:** double-click a color or label to edit its name (Enter saves, Esc cancels; on a label, Tab goes from the code to its meaning). A single click just picks it.
- **Movable panel and parcel card:** drag the tracking panel or the parcel card by its header to get it out of the way (remembered in this browser); double-click the header to put it back.
- **Parcel card:** with **Notes** picked (or right-click a parcel), a card shows the address, geocode, color, an **LV date** (last visited; **Today** fills it in, also shown in the Properties side panel), labels, a dated **history** of color changes and **dated notes** (Ctrl+Enter adds one). A parcel with notes gets a small amber dot in a corner on the map.
- **Your info:** the parcel card has boxes for an address, lot and block, and builder, for lots the state has nothing on yet (on a parcel with a state address, click **+ Add your own info**). What you type is saved with the set, shown in amber and marked as yours, and never mixed with or replaced by state data. While the state has no address, your house number shows on the lot in place of the short geocode. It isn't included in the Matrix tables or exports.
- **New state details:** a tracked lot the state had nothing on yet (a new subdivision, say) is flagged once its details arrive: a message, an **N new** tag in the list of sets, a list at the top of the open set, and a green dot on the lot. Opening the lot's card takes its flag off, or use **Clear all**. MTMatrix checks when it loads and when you open Tracking or a set (at most every 5 minutes).
- A set's parcels show at every zoom (with a dot when zoomed out). **Zoom to set** fits the map to them.
- **Saved in your browser** (IndexedDB) and kept between visits. Each person who opens the site has their own tracking. Clearing browser data erases it, so use **Export backup** (a `.json` file) and **Import** to restore it or move it to another computer. Localhost and the live site keep separate data.
- **Sign in to sync (optional):** **Sign in** at the bottom of the Tracking sets list. Pick any username and password (no email); **Create account** the first time. Your sets are then also kept in your account, and the same username and password on another device brings them there. Sets already in a browser are added to the account when you sign in. Changes from another device show up when the page loads, when you come back to the tab, and every couple of minutes. If the same set was changed on two devices, the most recent change wins. **Keep me signed in** (on by default) stays signed in after the browser closes. There's no password reset. The sign-in line only appears when the server has a database (`DATABASE_URL`, see Deployment).
- **History entries** on the parcel card have an **×** to remove one (e.g. an accidental color). The parcel's current color doesn't change.

---

## Data freshness (read this before trusting a number)

The public Cadastral API shows the **currently published tax year** and refreshes **nightly**.

- **January to about June/July:** matches what DOR is working on.
- **About July to December:** DOR is working the *next* year, which stays invisible here until the January roll. Only corrections and appeals to the published year show up.

In fall 2026, DOR is on 2027 and MTMatrix shows 2026.

**The new year appears by itself.** The Tax year menu lists the years Montana has released (`/api/tax-years`, re-checked hourly), with the newest as the default. There is no fixed release day, and Montana keeps about three years, so the oldest one drops off. While the newest year is selected, a parcel that has no record in it yet loads its latest earlier year, tagged e.g. "2026 data". Parcel shapes follow the slower monthly MSDI cadastral update.

---

## How it works

The browser can't call Montana directly (the API sends no CORS headers), so every request goes through the Express server:

```
browser (public/index.html)
   │
   ▼
MTMatrix server (server.js, Express)
   ├──► https://svc.mt.gov/msl/cadastralapi/api          appraisal detail
   ├──► https://services.arcgis.com/qnjIrwR8z5Izc0ij/arcgis/rest/services/
   │        Cadastral_Application_Support/FeatureServer/5  parcel shapes + address search
   └──► https://gisservice.mt.gov/arcgis/rest/services/
            msdi_cadastral_map_v1/MapServer/1             backup for the one above
```

The server reshapes Montana's responses into one stable format, so if Montana's (unofficial, undocumented) API changes, only `server.js` needs fixing.

### Project layout

```
MTMatrixRepo/
├─ server.js           Express proxy: Montana API routes + serves public/
├─ sync.js             Accounts (username/password) + tracking-set sync, stored in Postgres (/api/account/*)
├─ public/
│  ├─ index.html       The frontend: map, side panel, Feature Matrix, pop-out (HTML + CSS + JS in one file)
│  ├─ tracking.js      Parcel tracking: sets from selected parcels, colors, labels, notes card, IndexedDB storage, backup files, account sync
│  └─ tracking.css     Styles for the tracking panel, parcel card and sign-in dialog
├─ package.json        Dependencies: express, pg
├─ package-lock.json
├─ .gitignore
└─ README.md
```

There is no build step. Client libraries load from CDNs, pinned:
Leaflet 1.9.4 and SheetJS 0.18.5 (cdnjs); MapLibre GL 5.24.0 and @maplibre/maplibre-gl-leaflet 0.1.4 (jsDelivr).

### Server API

| Route | What it does | Source |
|---|---|---|
| `GET /api/slice?geocode=&taxYear=` | One property: summary, dwelling details + depreciation ratings, appraisal history (total value per year), the unified feature list, `land` (Market Land + Ag/Forest items, `/MarketLand` + `/v1/AgForest`) and `owners` (`/v1/Properties/Owner`). `taxYear` is optional (defaults to the parcel's newest year). A new lot that is on the parcel map but has no records for any year comes back with its geocode, `property.noDetails: true` and everything else empty. | cadastralapi |
| `GET /api/tax-years` | Tax years Montana has released, newest first. Checks five sample parcels (`YEAR_PROBES`); a year counts once most of them have it | cadastralapi |
| `GET /api/parcel?geocode=` | One parcel's shape as GeoJSON | ArcGIS |
| `GET /api/parcels?bbox=w,s,e,n` | All parcel shapes in the map view (simplified), with `ADDRESS` / `CITYSTATEZIP` when on file and `NODETAILS: true` on lots the state has no details for. `&blank=1` returns only those lots | ArcGIS |
| `GET /api/address?q=` | Address → matching parcels (up to 25) | ArcGIS |
| `GET /api/owner-search?name=&countyId=&taxYear=` | Parcels whose primary owner matches `name` exactly (ignoring case, commas/periods, extra spaces). `countyId` = 2-digit geocode county prefix (03 = Yellowstone). Filters Montana's loose `/v1/Properties/Search` results. | cadastralapi |
| `GET /api/has-details?geocodes=a,b` | For up to 100 geocodes: whether the state has details yet (`details`), plus the address. Used to flag tracked lots. | ArcGIS |
| `/api/account/…` | Sign-up / sign-in / sign-out and saving tracking sets to an account: `GET me`, `POST signup`, `POST login`, `POST logout`, `GET sets?since=`, `PUT sets/:id`, `DELETE sets/:id`. Details in the header of `sync.js`. Passwords are hashed with scrypt; sessions are random tokens (stored hashed) that expire after a year unused; 10 wrong passwords lock an account for 15 minutes. A set is only saved if it's newer than the stored copy. | Postgres |

`/api/slice` returns:

```jsonc
{
  "property": { "geocode", "taxYear", "propertyType", "cls", "address", "cityStateZip", "category", "subCategory",
                "landType" },   // landType = category + subcategory, e.g. "RP, Residential Property"
  "dwelling": { "yearBuilt", "age", "sfla", "grade", "rcnld", "pctGood",
                "condition", "propertyDesirability", "locationDesirability" },   // null if no dwelling
  "appraisals": [ { "year", "total" } ],   // from /v1/Appraisal/History, oldest first; land/building omitted
  "features": [ { "group", "description", "area", "areaUnit", "dims", "cost", "year" } ],
  "land": {
    "market": [ { "method", "type", "width", "depth", "sqFt", "acres", "classCode", "value" } ],   // [] for condos
    "ag": [ { "acreType", "acres", "classCode", "perAcreValue", "value" } ],
    "agTotalAcres": 0                     // null when there is no ag/forest land
  },
  "owners": [ { "name", "primary", "pct", "interest", "mailing", "cityStateZip", "country" } ],   // primary first
  "warnings": [ "…" ]
}
```

`group` is `Dwelling Additions`, `Buildings & Improvements`, `Commercial Buildings`, or `Ag / Forest Land`. `dims` (like `"25 × 10 ft"`) is only set when there's no area.

Server behavior: 5-minute in-memory cache, custom User-Agent, 30-second timeout on every call to Montana. ArcGIS calls retry once on an error (its "Error performing query operation" is intermittent), and `/api/parcel` tries the hyphen-less geocode first, since some parcels only match that form. `taxYear` is always sent to the detail endpoints because Montana returns HTTP 400 without it.

---

## Run it locally

Needs Node.js 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. Server changes need a restart (Ctrl+C, `npm start`); `index.html` changes only need a hard refresh.

### Quick check

Search **`03-0926-11-4-09-28-0D18`**. You should see 3390 Canyon Dr D18 Unit, Billings, a Condominium, with **Deck, Wood** (220 sf, $6,288) and **Porch, Frame, Open** (15 sf, $890), and Condition/Desirability/Location all **Good (8)** for tax year 2026.

Other useful test parcels:
- `03-1032-34-1-08-10-0000`: improved/commercial parcel (paving + Apple Creek Apartments commercial buildings)
- `01-1095-16-3-11-06-0000`: vacant land that still has one improvement

---

## Deployment

- **Where:** Vercel, project URL https://mt-matrix.vercel.app.
- **How:** the GitHub repo was imported through the Vercel dashboard. Every push to `main` redeploys automatically.
- **Config lives on Vercel, not in this repo.** There is no `vercel.json`, `.vercel/` folder, or `api/` serverless folder. Vercel runs `server.js` as a plain Express app with its zero-config Express support. Build, runtime, and domain settings are in the Vercel dashboard for the project.
- **Environment variables:** `DATABASE_URL` (or `POSTGRES_URL`): a Postgres connection string (Neon via the Vercel dashboard's Storage tab, or Supabase) for accounts + sync. The tables (`mt_users`, `mt_sessions`, `mt_sets`) are created on first use. Without it the site works as before and the sign-in line is hidden. Nothing else: Montana's APIs and the basemaps are keyless.
- **Running locally with sync:** set `DATABASE_URL` before `npm start` (for example `$env:DATABASE_URL="postgres://…"` in PowerShell).
- **To deploy:** commit and push to `main`. Check the Vercel dashboard if a deploy fails.

---

## Things to know

- **Not an official API.** `cadastralapi` backs the state's own web page and can change without notice. The code tolerates missing fields and empty lists; keep it that way.
- **Be a good citizen.** Results are cached for 5 minutes and area selections are capped at 50 parcels.
- **Geocode formats are mixed.** Parcels added from the map or address search use the ArcGIS hyphen-less form (`03103332101220000`); typed geocodes keep hyphens.
- **County tax link.** Yellowstone parcels (geocode starting 03) link to the county's tax page, `csaprop.asp?propid=`. The county's ID is the same number as the state's property ID, so the server builds the address itself (`countyTaxUrl`) and never calls the county. New lots without a property ID get no link.
- **Two copies of the parcel map.** The state publishes the parcel layer twice. MTMatrix uses the copy the official cadastral website draws, because recent splits show up there sooner; if it fails, the server uses `msdi_cadastral_map_v1` for a minute, then tries the main one again (`PARCEL_SOURCES` in `server.js`). A newly split lot can be on the map before the state has any details for it.
- **Address search is ArcGIS only.** `cadastralapi` has no address search.
- **Map building footprints** on the OpenFreeMap basemap come from OpenStreetMap and can be missing in places; switch basemaps if so.
- **Multi-part condo parcels** are matched by the center of their drawn shape, which is occasionally off.
- **Dark Reader** and similar browser extensions can hide the faint table grid lines; turn them off for this site.
- **"fetch failed" locally but the live site works?** Montana's servers block some VPN locations. Switch VPN location and retry.

## Ideas / backlog

- **Summary tab** (shown as "soon").
- Owner search across **all counties** (left off on purpose: it would take 56 searches; would need a result cap).
- Change detection on the Owner and Land Matrix.
- Normalize geocode display to the hyphenated `2-4-2-1-2-2-4` form.
- Pin the Geocode column beside Address when scrolling sideways.
- More one-value-per-property columns from data already fetched: utility rating, year built, SFLA, beds/baths, style, grade, basement, garage, heating/cooling, RCNLD, % good; Summary legal description, S/T/R.
- "Load more" past the 50-parcel area cap and the 50-parcel owner search cap.
- Commit the Vercel run config to the repo so deployment is documented in code.
- **Values on the map** is in progress on branch `feature/values-on-map` (not merged): Google satellite basemap, value labels, a property card with Street View, value colors on the dark basemaps.

## History

| Date | Commit | Change |
|---|---|---|
| 2026-09 | `7350b38` | Data engine: all property types |
| | `0b4e926` | Table view, grid lines, CSV export |
| | `704befb` | Area → dimensions → ✓ fallback |
| | `90b35f1` | Search by address |
| | `2d22d1f` | Per-item cells; exports list each item |
| | `98b9cf5` | Row bookmark |
| | `27b2b86` | Credits line, floating table window |
| 2026-10-20 | `cd94100`, `51f3ca7` | Pop-out window; hide/show columns |
| 2026-10-25 | `c8e3dd4` | Depreciation columns (condition, desirability, location) |
| | `39f3d31`, `7622b84` | OpenFreeMap dark basemap; basemap picker |
| 2026-10-27 | `25139ed` | Table ↔ map link: locate pin, amber highlight |
| | `6823b90` | Change detection: red "differ" pills |
| 2026-11-01 | `8029a40` | README rewrite |
| 2026-11-03 | `0f62afa` | Appraised values by year in side panel and table |
| 2026-11-06 | `e16f7e5` | Owner search by county; Owner and Land tabs and matrices; land type filter and totals; sidebar and tables follow the map view |
