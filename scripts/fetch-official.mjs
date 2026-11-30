#!/usr/bin/env node
// Snapshot pipeline for the official Genshin Impact web map.
// Pulls the public anonymous API used by act.mihoyo.com's interactive map
// and mirrors its data into data/ (layout in the README), so the consumer app
// has zero runtime dependency on miHoYo CDNs.
//
// Failure policy: fail fast and loud. A run with failed downloads must not
// update meta.json, or the holes would go unnoticed until the next run.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = resolve(ROOT, 'data')

// Maps to snapshot, in order: id is the API map_id, slug the directory under
// data/. The first one is the main map - its meta.json is the reference for
// the recorded game version, and the only one with an absolute point floor
// (the standalone maps are far smaller).
const MAPS = [
  { id: 2, slug: 'teyvat', minPoints: 1000 },
  { id: 7, slug: 'enkanomiya' },
  { id: 9, slug: 'chasm-underground' },
  { id: 34, slug: 'sea-of-bygone-eras' },
  { id: 36, slug: 'ancient-sacred-mountain' },
  { id: 37, slug: 'temple-of-space' },
  { id: 40, slug: 'frostmoon' },
]

// Sanity floors: never overwrite a healthy snapshot with a suspicious pull.
const MIN_POINTS_RATIO = 0.9

// Integer from the environment, or the default when unset or empty.
function envInt(name, fallback, min) {
  const value = process.env[name]?.trim() || ''
  if (value && (!/^\d+$/.test(value) || Number(value) < min)) {
    fail(`${name} must be an integer >= ${min}, got: ${value}`)
  }
  return value ? Number(value) : fallback
}

// Tile downloads are latency-bound (about a second per tile from a CI
// runner), so throughput comes from parallel requests. The concurrency
// variables override their defaults for one run without touching the code.
const TILE_CONCURRENCY = envInt('TILE_CONCURRENCY', 12, 1)

// Point details (v1 map/point/info) cost one slow request each (about 1.4s),
// so a run fetches a bounded slice per map: points without a record yet
// (newest first, at most POINT_DETAIL_BUDGET), then points created recently
// (edits cluster after creation) and a rotating share of the rest. A failed
// request leaves the point for the next run instead of failing the snapshot.
const DETAIL_CONCURRENCY = envInt('DETAIL_CONCURRENCY', 12, 1)
const DETAIL_BUDGET = envInt('POINT_DETAIL_BUDGET', 15000, 0)
const DETAIL_RECENT_DAYS = 60
const DETAIL_SLICES = 26

const API = 'https://waf-api-takumi.mihoyo.com/common/map_user/ys_obc'
const HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Referer: 'https://act.mihoyo.com/',
}

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

// Liveness watchdog: if no icon/tile request completes for 10 minutes, the
// run aborts instead of grinding until the CI job timeout (per-request
// AbortSignal.timeout bounds each fetch; this is the backstop).
const WATCHDOG_MS = 10 * 60_000
let lastProgressAt = Date.now()
const watchdog = setInterval(() => {
  if (Date.now() - lastProgressAt > WATCHDOG_MS) {
    fail(`No request completed for ${WATCHDOG_MS / 60_000} minutes - pipeline stalled, aborting`)
  }
}, 30_000)
watchdog.unref()
function markProgress() {
  lastProgressAt = Date.now()
}

async function fetchWithRetry(url, tries = 3, timeoutMs = 30_000) {
  let lastErr
  for (let i = 0; i < tries; i++) {
    try {
      // Hard per-request timeout: a stalled socket to the CDN must fail into
      // the retry path instead of hanging the worker forever.
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res
    } catch (e) {
      lastErr = e
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
    }
  }
  throw lastErr
}

async function getJson(path, mapId, extra = '') {
  const json = await (
    await fetchWithRetry(`${API}/${path}?map_id=${mapId}&app_sn=ys_obc&lang=zh-cn${extra}`)
  ).json()
  if (json.retcode !== 0) throw new Error(`${path} retcode=${json.retcode} ${json.message}`)
  return json.data
}

async function getBuffer(url) {
  return Buffer.from(await (await fetchWithRetry(url)).arrayBuffer())
}

// Guard against CDN error pages being saved as .webp
function isWebp(buf) {
  return (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  )
}

// Best-effort current game version ("X.Y.Z") from the public HoYoPlay
// launcher API - the map API itself carries no version semantics, only the
// map_version hash. Reads getGameBranches' live branch tag (getGamePackages'
// main.major.version can lag behind the live version). Returns null on any
// failure; the pipeline continues without version-aware behavior then.
async function probeGameVersion() {
  try {
    const json = await (
      await fetchWithRetry(
        'https://hyp-api.mihoyo.com/hyp/hyp-connect/api/getGameBranches?launcher_id=jGHBHlcOq1&game_id=1Z8W5NHUQb&language=zh-cn',
      )
    ).json()
    if (json.retcode !== 0) throw new Error(`retcode=${json.retcode}`)
    // The response may contain branches for several games - filter by biz.
    const branch = json.data.game_branches.find((b) => b.game?.biz === 'hk4e_cn')
    const v = branch?.main?.tag
    if (!/^\d+\.\d+\.\d+$/.test(v ?? '')) throw new Error(`unexpected version format: ${v}`)
    return v
  } catch (e) {
    console.warn(`Game version probe failed (continuing without it): ${e.message}`)
    return null
  }
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

// Write an artifact only when its content actually changed.
function writeIfChanged(path, content) {
  const prev = existsSync(path) ? readFileSync(path, 'utf8') : null
  if (prev === content) return false
  writeFileSync(path, content)
  return true
}

// Every coordinate is rounded to 2 decimals. That keeps output canonical -
// equal data always serializes to equal bytes - whatever float noise the API
// sends.
const round2 = (n) => Math.round(Number(n) * 100) / 100

// --- Probes --------------------------------------------------------------------
// Every run probes the game version and every endpoint behind the README's
// layout, then refreshes the data. Refreshes are cheap by design - icons are
// reused when their URL-derived file exists, tiles are skipped entirely unless
// map_version changed, point details come in a bounded slice - and every
// artifact (including meta.json and its fetchedAt) is only written when its
// content actually changed, so a no-change run leaves the repo byte-identical.
// GAME_VERSION overrides the probed game version for when the launcher API
// lags behind the live version; an empty string counts as unset
// (workflow_dispatch passes '' for omitted inputs).
const envOverride = process.env.GAME_VERSION?.trim() || null
if (envOverride && !/^\d+\.\d+\.\d+$/.test(envOverride)) {
  fail(`GAME_VERSION must be full semver (X.Y.Z), got: ${envOverride}`)
}
function isLowerVersion(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false
  return pa[0] !== pb[0] ? pa[0] < pb[0] : pa[1] !== pb[1] ? pa[1] < pb[1] : pa[2] < pb[2]
}
const prevMainMeta = readJson(resolve(DATA_DIR, MAPS[0].slug, 'meta.json'))
const probed = envOverride ?? (await probeGameVersion())
// Effective version: explicit override > probe > previously recorded. A probe
// lower than the recorded version is launcher-API lag and gets ignored, so a
// lagging API can never roll the recorded version back or fire a bogus
// version-change release.
let gameVersion = probed ?? prevMainMeta?.gameVersion ?? null
if (
  gameVersion != null &&
  prevMainMeta?.gameVersion &&
  isLowerVersion(gameVersion, prevMainMeta.gameVersion)
) {
  console.warn(
    `Probed game version ${gameVersion} is lower than the recorded ${prevMainMeta.gameVersion} - launcher API lagging? Keeping ${prevMainMeta.gameVersion}.`,
  )
  gameVersion = prevMainMeta.gameVersion
}
if (prevMainMeta && gameVersion !== prevMainMeta.gameVersion) {
  console.log(`Game version changed: ${prevMainMeta.gameVersion ?? 'unknown'} -> ${gameVersion}`)
}

// Icon files seen this run, by snapshot filename: every map shares the same
// label tree, so a later map copies an icon an earlier one already has.
const iconSources = new Map()

async function snapshotMap(map, gameVersion) {
  const dir = resolve(DATA_DIR, map.slug)
  const metaPath = resolve(dir, 'meta.json')
  const pointsPath = resolve(dir, 'points.json')
  const prevMeta = readJson(metaPath)

  const info = (await getJson('v3/map/info', map.id)).info
  const v2 = info.detail_v2
  if (!v2?.map_version) {
    fail(`[${map.slug}] map/info is missing detail_v2.map_version - API shape changed?`)
  }
  if (prevMeta && prevMeta.mapVersion !== v2.map_version) {
    console.log(`[${map.slug}] map_version changed: ${prevMeta.mapVersion} -> ${v2.map_version}`)
  }

  const tree = (await getJson('v2/map/label/tree', map.id)).tree
  const points = (await getJson('v3/map/point/list', map.id)).point_list
  const groups = (await getJson('v2/map/point_group', map.id))?.list
  const locations = (await getJson('v1/map/map_anchor/list', map.id))?.list

  // --- Sanity checks ------------------------------------------------------------
  if (!tree?.length) fail(`[${map.slug}] label/tree returned an empty tree - aborting`)
  if (!Array.isArray(groups)) fail(`[${map.slug}] point_group returned no list - aborting`)
  if (!Array.isArray(locations)) fail(`[${map.slug}] map_anchor/list returned no list - API shape changed?`)
  const minPoints = map.minPoints ?? 1
  if (points.length < minPoints) {
    fail(`[${map.slug}] point/list returned only ${points.length} points (< ${minPoints}) - aborting`)
  }
  let prevPointsCount = null
  if (existsSync(pointsPath)) {
    prevPointsCount = JSON.parse(readFileSync(pointsPath, 'utf8')).length
    // The ratio floor is main-map only: the standalone maps are small enough
    // that ordinary edits move their count by more than this.
    if (map.minPoints && points.length < prevPointsCount * MIN_POINTS_RATIO) {
      fail(`[${map.slug}] point count dropped sharply: ${prevPointsCount} -> ${points.length} - aborting`)
    }
  }

  mkdirSync(dir, { recursive: true })

  // --- Icon snapshot ------------------------------------------------------------
  function collectIcons(nodes, out = []) {
    for (const n of nodes) {
      if (n.icon) out.push(n.icon)
      if (n.children) collectIcons(n.children, out)
    }
    return out
  }

  // The map's own icon (the official switcher uses it) goes through the same
  // pipeline; maps.json points at it.
  const iconUrls = [...new Set([...collectIcons(tree), ...(info.icon ? [info.icon] : [])])]
  const { localByIcon, iconsDownloaded, iconsCopied } = await snapshotIcons(
    map.slug,
    resolve(dir, 'icons'),
    iconUrls,
  )

  // --- Tile snapshot ------------------------------------------------------------
  // Download the full zoom pyramid. Tiles are stored by grid position and
  // content-hashed: a tile identical to the local copy is not rewritten, so a
  // version update only records the tiles that actually changed (each map
  // version touches a small part of the canvas).
  const TILES_DIR = resolve(dir, 'tiles')
  mkdirSync(TILES_DIR, { recursive: true })
  const tileJobs = []
  for (let z = v2.min_zoom; z <= v2.max_zoom; z++) {
    // total_size is a multiple of 256; Math.floor would silently drop edge
    // tiles otherwise.
    const cols = Math.floor((v2.total_size[0] * 2 ** z) / 256)
    const rows = Math.floor((v2.total_size[1] * 2 ** z) / 256)
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        tileJobs.push({ x, y, z, suffix: `${z < 0 ? 'N' : 'P'}${Math.abs(z)}` })
      }
    }
  }
  // Tiles only change together with map_version (the version hash covers the
  // whole tile set and is embedded in every tile URL). Same-version refreshes
  // skip the full tile download entirely - after checking the local set is
  // complete, so a damaged checkout still repairs itself with a full pass.
  const localTileCount = existsSync(TILES_DIR) ? readdirSync(TILES_DIR).length : 0
  const tilesNeeded =
    !prevMeta || prevMeta.mapVersion !== v2.map_version || localTileCount !== tileJobs.length
  let tileDone = 0
  let tileKept = 0
  let tileWritten = 0
  let tileBytes = 0
  let tileFailed = 0
  if (!tilesNeeded) {
    console.log(
      `[${map.slug}] tiles: map_version unchanged and set complete (${localTileCount} files) - skipping refresh`,
    )
    tileKept = localTileCount
  } else {
    console.log(`[${map.slug}] tiles: ${tileJobs.length} queued`)
    const tileCdnBase = `https://act-webstatic.mihoyo.com/ys-map-op/map/${info.id}/${v2.map_version}`
    let tileIdx = 0
    async function tileWorker() {
      for (;;) {
        const job = tileJobs[tileIdx++]
        if (!job) return
        const name = `${job.x}_${job.y}_${job.suffix}.webp`
        const localPath = resolve(TILES_DIR, name)
        try {
          const buf = await getBuffer(`${tileCdnBase}/${name}`)
          if (!isWebp(buf)) throw new Error('response is not webp')
          const hash = createHash('sha256').update(buf).digest('hex')
          if (existsSync(localPath)) {
            const localHash = createHash('sha256').update(readFileSync(localPath)).digest('hex')
            if (localHash === hash) {
              tileKept++
              markProgress()
              continue
            }
          }
          writeFileSync(localPath, buf)
          tileWritten++
          tileBytes += buf.length
        } catch (e) {
          tileFailed++
          console.error(`[${map.slug}] tile failed ${name}: ${e.message}`)
        }
        tileDone++
        markProgress()
        if (tileDone % 2000 === 0) console.log(`[${map.slug}] tiles: ${tileDone}/${tileJobs.length}`)
      }
    }
    await Promise.all(Array.from({ length: TILE_CONCURRENCY }, tileWorker))
    console.log(
      `[${map.slug}] tiles: ${tileKept} unchanged / ${tileWritten} updated (${(tileBytes / 1048576).toFixed(1)}MB written) / ${tileFailed} failed`,
    )
    if (tileFailed > 0) {
      fail(`[${map.slug}] ${tileFailed} tiles failed to download - aborting without refreshing meta.json`)
    }
  }

  // --- JSON artifacts -----------------------------------------------------------
  // Label tree: keep id/name/icon (pointing at the local snapshot)/children,
  // plus search aliases and the attribute definitions points' `attrs` refer to.
  function slimLabel(node) {
    const out = { id: node.id, name: node.name, icon: localByIcon.get(node.icon) ?? node.icon }
    if (node.alias_name) out.aliasName = node.alias_name
    // Attributes without a named option are unused placeholders upstream.
    const attrDefs = (node.ext_attr_list ?? [])
      .map((a) => ({
        id: a.id,
        name: a.name,
        options: (a.children ?? []).filter((c) => c.name).map((c) => ({ id: c.id, name: c.name })),
      }))
      .filter((a) => a.options.length)
    if (attrDefs.length) out.attrDefs = attrDefs
    if (node.children?.length) out.children = node.children.map(slimLabel)
    return out
  }
  const labelsChanged = writeIfChanged(
    resolve(dir, 'labels.json'),
    `${JSON.stringify(tree.map(slimLabel), null, 2)}\n`,
  )

  // Points: slim fields, coordinates rounded to 2 decimals. Sorted by id so git
  // diffs and delta compression stay stable regardless of API ordering.
  const slimPoints = points
    .map((p) => {
      const out = {
        id: p.id,
        labelId: p.label_id,
        x: round2(p.x_pos),
        y: round2(p.y_pos),
        // The API reports creation time as a UTC+8 date-time; the date is what matters.
        ctime: p.ctime.slice(0, 10),
      }
      if (p.z_level) out.z = p.z_level
      if (p.icon_sign) out.iconSign = p.icon_sign
      if (p.area_id) out.areaId = p.area_id
      if (p.point_group) {
        out.groupId = p.point_group.group_id
        out.floorId = p.point_group.floor_id
      }
      if (Object.keys(p.ext_attrs_map ?? {}).length) out.attrs = p.ext_attrs_map
      return out
    })
    .sort((a, b) => a.id - b.id)
  const pointsChanged = writeIfChanged(
    pointsPath,
    `[\n${slimPoints.map((p) => JSON.stringify(p)).join(',\n')}\n]\n`,
  )

  // Layered zones: what points' groupId/floorId refer to. Zone and floor order
  // are the API's - the official UI numbers floors by array index. One floor
  // per line, like points. `entrances` are the points that open the floor, as
  // the official entrance guide lists them.
  const floorLine = (f) => {
    const entrances = f.entrance_ids?.length ? `, "entrances": [${f.entrance_ids.join(', ')}]` : ''
    return `      { "id": ${f.id}, "name": ${JSON.stringify(f.floor_name)}, "short": ${JSON.stringify(f.floor_name_short)}${entrances} }`
  }
  const groupJson = (g) =>
    [
      '  {',
      `    "id": ${g.id},`,
      `    "name": ${JSON.stringify(g.name)},`,
      `    "groundName": ${JSON.stringify(g.g_floor_name)},`,
      `    "entrance": [${round2(g.underground_entrance_x_pos)}, ${round2(g.underground_entrance_y_pos)}],`,
      '    "floors": [',
      (g.floors ?? []).map(floorLine).join(',\n'),
      '    ]',
      '  }',
    ].join('\n')
  const floorsChanged = writeIfChanged(
    resolve(dir, 'floors.json'),
    groups.length ? `[\n${groups.map(groupJson).join(',\n')}\n]\n` : '[]\n',
  )

  // Named places: the official map draws them as labels and offers them as
  // fly-to targets. API order again; ids come back as strings.
  function slimLocation(n) {
    const out = { id: Number(n.id), name: n.name, bounds: [n.l_x, n.l_y, n.r_x, n.r_y].map(round2) }
    if (n.area_id) out.areaId = n.area_id
    if (n.children?.length) out.children = n.children.map(slimLocation)
    return out
  }
  const locationsChanged = writeIfChanged(
    resolve(dir, 'locations.json'),
    `${JSON.stringify(locations.map(slimLocation), null, 2)}\n`,
  )

  // Point details: one record per fetched point, empty when the point has
  // none, so "has a record" is exactly "was fetched". Records of points that
  // disappeared upstream are dropped.
  const detailsPath = resolve(dir, 'details.json')
  const details = new Map(
    (existsSync(detailsPath) ? JSON.parse(readFileSync(detailsPath, 'utf8')) : []).map((d) => [
      d.pointId,
      d,
    ]),
  )
  const liveIds = new Set(slimPoints.map((p) => p.id))
  for (const id of details.keys()) {
    if (!liveIds.has(id)) details.delete(id)
  }
  // Newest first, so a backlog fills in from the freshest content.
  const unfetched = slimPoints.filter((p) => !details.has(p.id)).reverse()
  const detailsDeferred = Math.max(0, unfetched.length - DETAIL_BUDGET)
  // No refreshes while a backlog is left: the unfetched points already cover
  // the recent ones.
  const week = Math.floor(Date.now() / (7 * 86_400_000))
  const refresh = detailsDeferred
    ? []
    : slimPoints.filter((p) => {
        if (!details.has(p.id)) return false
        const ageDays = (Date.now() - Date.parse(`${p.ctime}T00:00:00+08:00`)) / 86_400_000
        return ageDays <= DETAIL_RECENT_DAYS || p.id % DETAIL_SLICES === week % DETAIL_SLICES
      })
  const detailQueue = [...unfetched.slice(0, DETAIL_BUDGET), ...refresh]
  let detailsFetched = 0
  let detailsFailed = 0
  async function detailWorker() {
    for (;;) {
      const p = detailQueue.shift()
      if (!p) return
      try {
        const info = (await getJson('v1/map/point/info', map.id, `&point_id=${p.id}`))?.info
        if (!info) throw new Error('no info')
        const out = { pointId: p.id }
        if (info.content) out.content = info.content
        if (info.img) out.img = info.img
        const videoUrl = info.video?.detail?.urls?.[0]?.url
        if (videoUrl || info.video?.cover_url || info.video?.duration) {
          out.video = {
            url: videoUrl,
            ...(info.video.cover_url ? { cover: info.video.cover_url } : {}),
            ...(info.video.duration ? { duration: info.video.duration } : {}),
          }
        }
        if (info.url_list?.length) out.links = info.url_list.map(({ text, url }) => ({ text, url }))
        details.set(p.id, out)
        detailsFetched++
      } catch {
        detailsFailed++
      }
      markProgress()
    }
  }
  await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, detailWorker))
  const detailLines = [...details.values()]
    .sort((a, b) => a.pointId - b.pointId)
    .map((d) => JSON.stringify(d))
  const detailsChanged = writeIfChanged(
    detailsPath,
    detailLines.length ? `[\n${detailLines.join(',\n')}\n]\n` : '[]\n',
  )
  console.log(
    `[${map.slug}] details: ${detailsFetched} fetched, ${detailsFailed} failed, ${detailsDeferred} deferred to the next run (${details.size} records)`,
  )

  // Meta is written last and only when something actually changed, with
  // fetchedAt excluded from the comparison so a timestamp alone never produces
  // a commit. Paths inside the snapshot are relative to the snapshot root;
  // consumers join them with their own mount base (see README).
  const meta = {
    mapId: info.id,
    mapVersion: v2.map_version,
    // Current game version per the HoYoPlay launcher; omitted when the probe
    // failed - the next successful run fills it in.
    ...(gameVersion ? { gameVersion } : {}),
    origin: v2.origin,
    totalSize: v2.total_size,
    originalMapSize: v2.original_map_size,
    padding: v2.padding,
    minZoom: v2.min_zoom,
    maxZoom: v2.max_zoom,
    tileUrlTemplate: 'tiles/{x}_{y}_{suffix}.webp',
    cdnTileUrlTemplate:
      'https://act-webstatic.mihoyo.com/ys-map-op/map/{mapId}/{mapVersion}/{x}_{y}_{suffix}.webp',
    fetchedAt: new Date().toISOString(),
  }
  const stripTimestamp = (m) => {
    const { fetchedAt, ...rest } = m ?? {}
    return rest
  }
  const metaChanged = JSON.stringify(stripTimestamp(meta)) !== JSON.stringify(stripTimestamp(prevMeta))
  const dataChanged =
    iconsDownloaded > 0 ||
    iconsCopied > 0 ||
    tileWritten > 0 ||
    labelsChanged ||
    pointsChanged ||
    floorsChanged ||
    locationsChanged ||
    detailsChanged
  if (dataChanged || metaChanged) {
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
  } else {
    console.log(`[${map.slug}] no changes - snapshot and meta.json left untouched`)
  }

  return {
    id: map.id,
    slug: map.slug,
    name: info.name,
    icon: info.icon ? `${map.slug}/${localByIcon.get(info.icon)}` : undefined,
    changed: dataChanged || metaChanged,
    mapVersion: meta.mapVersion,
    prevMapVersion: prevMeta?.mapVersion ?? null,
    points: slimPoints.length,
    prevPoints: prevPointsCount,
    topLevelLabels: tree.length,
    tilesQueued: tileJobs.length,
    tilesWritten: tileWritten,
    tilesKept: tileKept,
    tilesFailed: tileFailed,
    icons: localByIcon.size,
    detailsFetched,
    detailsFailed,
    detailsDeferred,
  }
}

function iconFilename(url) {
  return `${new URL(url).pathname.replaceAll('/', '_').slice(-60)}.webp`
}

// Snapshot every icon URL into iconDir (always named "icons") as 64px webp;
// returns url -> path relative to iconDir's parent. Icons are mirrored because
// their host has no CORS and because pinning them leaves the consumer app with
// zero runtime image dependencies. Concurrency is limited to stay polite to the
// CDN.
async function snapshotIcons(slug, iconDir, iconUrls) {
  mkdirSync(iconDir, { recursive: true })
  // Filenames derive from the URL tail; surface the (theoretical) collision
  // instead of silently overwriting one icon with another.
  const fileOwner = new Map()
  for (const url of iconUrls) {
    const file = iconFilename(url)
    if (fileOwner.has(file) && fileOwner.get(file) !== url) {
      fail(`[${slug}] icon filename collision on ${file} - aborting`)
    }
    fileOwner.set(file, url)
  }

  const localByIcon = new Map()
  let iconDone = 0
  let iconsDownloaded = 0
  let iconsCopied = 0
  const iconQueue = [...iconUrls]
  async function iconWorker() {
    for (;;) {
      const url = iconQueue.shift()
      if (!url) return
      // Snapshot filenames derive from the URL and committed files were
      // webp-validated on write - reuse an existing file instead of
      // re-downloading it (same-version refreshes cost zero image requests).
      const file = iconFilename(url)
      const localPath = resolve(iconDir, file)
      if (!existsSync(localPath) && iconSources.has(file)) {
        copyFileSync(iconSources.get(file), localPath)
        iconsCopied++
      }
      if (!existsSync(localPath)) {
        // OSS image processing params: 64px webp (originals can be hundreds of KB).
        // searchParams.set() keeps the URL valid even if it already carries a query.
        const u = new URL(url)
        u.searchParams.set('x-oss-process', 'image/resize,w_64/quality,Q_90/format,webp')
        const buf = await getBuffer(u)
        if (!isWebp(buf)) fail(`[${slug}] icon response is not webp: ${url}`)
        writeFileSync(localPath, buf)
        iconsDownloaded++
      }
      iconSources.set(file, localPath)
      localByIcon.set(url, `icons/${file}`)
      iconDone++
      markProgress()
      if (iconsDownloaded > 0 && iconDone % 100 === 0) {
        console.log(`[${slug}] icons: ${iconDone}/${iconUrls.length}`)
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: 6 }, iconWorker))
  } catch (e) {
    // No remote-URL fallback here on purpose: the host has no CORS, so a remote
    // reference would be broken in the browser anyway. Fail and retry next run.
    fail(`[${slug}] icon download failed after retries: ${e.message} - aborting`)
  }
  console.log(
    `[${slug}] icons: ${localByIcon.size}/${iconUrls.length} present (${iconsDownloaded} downloaded, ${iconsCopied} copied)`,
  )
  return { localByIcon, iconsDownloaded, iconsCopied }
}

// A map published upstream but missing from MAPS would silently stay
// unsnapshotted, so fail loudly instead. node_type 2 marks a real map.
const published = (await getJson('v1/map/list', MAPS[0].id))?.all_map_list
if (!Array.isArray(published)) fail('[maps] v1/map/list returned no all_map_list - API shape changed?')
for (const m of published) {
  if (m.node_type === 2 && !MAPS.some((known) => known.id === m.id)) {
    fail(`[maps] upstream published map ${m.id} (${m.name}) but MAPS does not list it - add it`)
  }
}

const results = []
for (const map of MAPS) {
  results.push(await snapshotMap(map, gameVersion))
}
const main = results[0]

// Map index for consumers: which maps exist and where each one lives.
writeIfChanged(
  resolve(DATA_DIR, 'maps.json'),
  `${JSON.stringify(results.map(({ id, slug, name, icon }) => ({ id, slug, name, icon })), null, 2)}\n`,
)

// --- Tables that span every map ------------------------------------------------
// Their icons sit next to them in data/icons/.
const TABLE_ICON_DIR = resolve(DATA_DIR, 'icons')

// Regions: what points' areaId refers to. One list serves every map; each
// entry carries the region's extent on its own map.
const areas = (await getJson('v1/map/get_area_pageLabel', main.id))?.list
if (!Array.isArray(areas)) fail('[areas] get_area_pageLabel returned no list - API shape changed?')
const { localByIcon: areaIconBy } = await snapshotIcons(
  'areas',
  TABLE_ICON_DIR,
  areas.flatMap((a) => [a.pc_icon_url, a.pc_icon_url2, a.pc_icon_url3]),
)
writeIfChanged(
  resolve(DATA_DIR, 'areas.json'),
  `[\n${areas
    .map((a) =>
      JSON.stringify({
        id: a.id,
        name: a.name,
        mapId: a.map_id,
        bounds: [a.l_x, a.l_y, a.r_x, a.r_y].map(round2),
        icon: areaIconBy.get(a.pc_icon_url),
        activeIcon: areaIconBy.get(a.pc_icon_url2),
        inactiveIcon: areaIconBy.get(a.pc_icon_url3),
      }),
    )
    .join(',\n')}\n]\n`,
)

// Characters and weapons with the labels of their ascension materials (the
// official "cultivation materials" picker).
const gameItems = await getJson('v1/map/game_item', main.id)
const itemLists = ['avatar', 'weapon'].map((kind) => {
  const list = gameItems?.[kind]?.list
  if (!Array.isArray(list)) fail(`[items] game_item has no ${kind}.list - API shape changed?`)
  return list
})
const { localByIcon: itemIconBy } = await snapshotIcons(
  'items',
  TABLE_ICON_DIR,
  [...new Set(itemLists.flat().map((i) => i.icon))],
)
const itemLine = (i) =>
  JSON.stringify({
    id: i.item_id,
    name: i.name,
    attr: i.attr,
    rarity: i.level,
    labels: i.labels,
    icon: itemIconBy.get(i.icon),
  })
const section = (list) => `[\n${list.map((i) => `    ${itemLine(i)}`).join(',\n')}\n  ]`
writeIfChanged(
  resolve(DATA_DIR, 'items.json'),
  `{\n  "avatars": ${section(itemLists[0])},\n  "weapons": ${section(itemLists[1])}\n}\n`,
)

// Run summary for the release workflow (scripts/cut-release.sh): tag decision
// inputs and changelog numbers. Written at the repo root on success only;
// deliberately outside data/ so it is never committed. The top-level numbers
// describe the main map; `maps` has one entry per map. detailsHealthy is what
// update.yml turns into a red run: sporadic detail failures are fine, a mass
// failure means the endpoint broke.
const summary = {
  timestamp: new Date().toISOString(),
  gameVersion,
  prevGameVersion: prevMainMeta?.gameVersion ?? null,
  mapVersion: main.mapVersion,
  prevMapVersion: main.prevMapVersion,
  points: main.points,
  prevPoints: main.prevPoints,
  topLevelLabels: main.topLevelLabels,
  tilesQueued: main.tilesQueued,
  tilesWritten: main.tilesWritten,
  tilesKept: main.tilesKept,
  tilesFailed: main.tilesFailed,
  icons: main.icons,
  detailsHealthy: results.every((r) => r.detailsFailed * 10 <= r.detailsFetched + r.detailsFailed),
  maps: results,
}

writeFileSync(resolve(ROOT, 'snapshot-summary.json'), `${JSON.stringify(summary, null, 2)}\n`)

clearInterval(watchdog)
console.log(
  `snapshot complete: game_version=${gameVersion ?? 'unknown'} map_version=${main.mapVersion} points=${main.points} top-level labels=${main.topLevelLabels} changes=${results.some((r) => r.changed) ? 'yes' : 'none'}`,
)
