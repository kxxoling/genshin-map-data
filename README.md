# genshin-map-data

Snapshot of the official Genshin Impact web map, consumed by
[genshin-pix-map](https://github.com/kxxoling/genshin-pix-map) as a git
submodule.

## Contents

Every map has its own directory under `data/`, and `data/maps.json` lists
them (`id`, `slug`, `name`). Inside a map directory:

- `meta.json` — map metadata (versions, origin, canvas size, tile URL template)
- `labels.json` — label tree
- `points.json` — all points, sorted by id, one record per line
- `icons/` — marker icons (64px webp)
- `tiles/` — base-map tiles, full zoom pyramid (the bulk of the snapshot)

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
`scripts/fetch-official.mjs`.

## Releases

One release per game version, plus patch releases for data-only updates.
Every release attaches `full-<tag>.tar.gz` (every map) and, when a previous
release exists, `diff-<prev>-<tag>.tar.gz` (changed files plus a
`DELETED.txt` manifest). Releases up to v7.2.2 call these `teyvat-full` and
`teyvat-diff` and hold the main map only.

## Automation

GitHub Actions checks weekly (Monday 08:00 UTC) and commits only when the
snapshot actually changed; manual runs behave identically and accept
optional `game_version` and `tile_concurrency` overrides. Real changes also
notify the consumer repo via `repository_dispatch` — prerequisites in this
repo's Settings:

- Variables → `CONSUMER_REPO` (e.g. `kxxoling/genshin-pix-map`)
- Secrets → `DISPATCH_TOKEN` (fine-grained PAT with Contents: write)

Local run: `node scripts/fetch-official.mjs` (optional `GAME_VERSION=<version>`
and `TILE_CONCURRENCY=<n>` overrides; tiles download 12 at a time).

## Credits

Data comes from the public anonymous endpoints used by act.mihoyo.com's
interactive map. Genshin Impact and all related assets are copyrighted by
miHoYo / HoYoverse; this repo collects only factual data (coordinates, names)
for open-source community tools and is not affiliated with miHoYo.

## License

The scripts and this README are MIT-licensed (see `LICENSE`). Nothing under
`data/` is covered by that license (see Credits).
