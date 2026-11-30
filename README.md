# genshin-map-data

Snapshot of the official Genshin Impact web map, consumed by
[genshin-pix-map](https://github.com/kxxoling/genshin-pix-map) as a git
submodule.

## Contents

Every map has its own directory under `data/`, and `data/maps.json` lists
them (`id`, `slug`, `name`, `icon`); `icon` is relative to `data/`. Inside a
map directory:

- `meta.json` — map metadata (versions, origin, canvas and image size, padding, tile URL template)
- `labels.json` — label tree; a node may carry `aliasName` (search alias) and
  `attrDefs` (definitions for points' `attrs`)
- `points.json` — all points, sorted by id, one record per line. Every record has
  `id`, `labelId`, `x`, `y`, `ctime` (date the point was added, as reported by the
  API in UTC+8) and any of the fields below, each omitted when 0 or empty:
  - `z`: underwater depth level, only set for `iconSign` 2 and 3
  - `iconSign`: official ground marker, 1 underground, 2 underwater, 3 flooded cave
  - `areaId`: region id (see `areas.json`)
  - `groupId`, `floorId`: layered zone and the floor within it (see `floors.json`)
  - `attrs`: attribute id to option id, e.g. chest difficulty or enemy type; the
    enclosing top-level category's `attrDefs` names both ids
- `floors.json` — layered zones, in official order: `{ id, name, groundName,
  entrance: [x, y], floors: [{ id, name, short, entrances?: [pointId, …] }]}`.
  `floors` keeps the official order too (the map UI numbers floors by index);
  `[]` when the map has none. Empty strings and `entrance: [0, 0]` mean the
  official map has no value. `entrances` lists the points that open the floor -
  what the official entrance guide highlights - and is omitted for floors
  without one.
- `locations.json` — named places, as the official map labels them and offers
  them as fly-to targets: a tree of `{ id, name, bounds, children }` in official
  order, roots also carrying `areaId`; the name is drawn at the centre of
  `bounds`, and picking a place flies the official map to `bounds`
- `details.json` — the official per-point notes, one record per fetched point
  and one per line: `{ pointId, content?, img?, video?: { url, cover?, duration? },
  links?: [{ text, url }] }`; `{"pointId":123}` means the point has none. Each
  run fetches details for up to 15000 points that have no record yet, for points
  added in the last 60 days and for a rotating 1/26 of the rest, so a fresh
  checkout fills up over a few runs. Screenshots stay on miHoYo's image host
  (several MB each): append `?x-oss-process=image/resize,w_640/format,webp` to
  an `img` URL for a thumbnail.
- `icons/` — marker icons and the map's own icon (64px webp)
- `tiles/` — base-map tiles, full zoom pyramid (the bulk of the snapshot)

Tables that span every map live at the root of `data/`; their icons are in
`data/icons/` (paths relative to `data/`):

- `areas.json` — the regions behind points' `areaId`, one per line: `{ id, name,
  mapId, bounds, icon, activeIcon, inactiveIcon }`; `bounds` is in the
  coordinates of map `mapId` and is the window the official map opens when the
  region is picked, the icons are the official region switcher's
- `items.json` — characters and weapons from the official "ascension materials"
  picker: `{ avatars: [...], weapons: [...] }`, one item per line as `{ id, name,
  attr, rarity, labels, icon }`; `labels` are the label ids of the item's
  materials. `attr` is an avatar's element (1 火, 2 风, 3 岩, 4 草, 5 雷, 6 水,
  7 冰) or a weapon's type (1 单手剑, 10 法器, 11 双手剑, 12 弓, 13 长柄武器),
  numbered separately in each list. The official picker shows only an icon per
  id; it files 松籁响起之时 and 山王长牙 - a sword and a bow - under 11.

| Directory | Map |
|---|---|
| `data/teyvat/` | 提瓦特大地图 (main map) |
| `data/enkanomiya/` | 渊下宫 |
| `data/chasm-underground/` | 层岩巨渊·地下矿区 |
| `data/sea-of-bygone-eras/` | 旧日之海 |
| `data/ancient-sacred-mountain/` | 远古圣山 |
| `data/temple-of-space/` | 空之神殿 |
| `data/frostmoon/` | 霜月 |

Paths inside a map directory are relative to it; consumers join them with
their own mount base. To add a map, give its id a `slug` in `MAPS` in
`scripts/fetch-official.mjs` - a run fails as soon as upstream publishes a map
`MAPS` does not list.

All JSON is deterministic: a given set of data always serializes to the same
bytes (coordinates rounded to 2 decimals, records sorted by id or kept in
official order), and a file is rewritten only when those bytes change.

Positions and rectangles - points' `x` and `y`, `entrance`, every `bounds` -
are the API's game coordinates as-is: x grows eastward, y grows southward, and
a rectangle is `[left, top, right, bottom]` (the API's `l_x`, `l_y`, `r_x`,
`r_y`). A `bounds` rectangle is the viewport the official map flies to, not an
extent: a region's rectangle can exclude most of its points.

## Releases

One release per game version, plus patch releases for data-only updates.
Every release attaches `full-<tag>.tar.gz` (every map) and, when a previous
release exists, `diff-<prev>-<tag>.tar.gz` (changed files plus a
`DELETED.txt` manifest). Releases up to v7.2.2 call these `teyvat-full` and
`teyvat-diff` and hold the main map only.

## Automation

GitHub Actions checks weekly (Monday 08:00 UTC) and commits only when the
snapshot actually changed; manual runs behave identically and accept
optional `game_version`, `tile_concurrency`, `detail_concurrency` and
`point_detail_budget` overrides. Real changes also notify the consumer repo
via `repository_dispatch` — prerequisites in this repo's Settings:

- Variables → `CONSUMER_REPO` (e.g. `kxxoling/genshin-pix-map`)
- Secrets → `DISPATCH_TOKEN` (fine-grained PAT with Contents: write)

Local run: `node scripts/fetch-official.mjs` (optional `GAME_VERSION=<version>`,
`TILE_CONCURRENCY=<n>`, `DETAIL_CONCURRENCY=<n>` and `POINT_DETAIL_BUDGET=<n>`
overrides; tiles download 12 at a time).

## Credits

Data comes from the public anonymous endpoints used by act.mihoyo.com's
interactive map. Genshin Impact and all related assets are copyrighted by
miHoYo / HoYoverse; this repo collects only factual data (coordinates, names)
for open-source community tools and is not affiliated with miHoYo.

## License

The scripts and this README are MIT-licensed (see `LICENSE`). Nothing under
`data/` is covered by that license (see Credits).
