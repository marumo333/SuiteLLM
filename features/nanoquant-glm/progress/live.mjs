import { spawn } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const work = 'C:\\Users\\user\\nanoquant-work'
const snapshotRoot = join(
  work,
  'hf-home',
  'hub',
  'models--dealignai--GLM-5.3-Flash-UNCENSORED-FP8',
  'snapshots'
)
const partialPath = join(work, 'parent-benchmark-partial.json')
const officialPath = join(here, '..', 'parent-benchmark.json')

const SHARD_TOTAL = 62
const QUESTION_TOTAL = 57 * 4 + 4 * 4
const WIKI_TOTAL = 62
const CALIB_SHARDS = 16
const CALIB_LAYERS = 45
const CALIB_RECENT = 3
const LINEAR_PROBE = [
  { layer: 0, forward: 4.9, backward: 30.0 },
  { layer: 1, forward: 4.3, backward: 30.0 },
  { layer: 2, forward: 4.2, backward: 30.1 }
]
const MOE_PROBE = { layer: 3, forward: 15.5, backward: 15.4 }

let flags = { at: 0, download: false, benchmark: false }
let pending = null

function findSnapshot() {
  if (!existsSync(snapshotRoot)) return null
  let best = null
  for (const name of readdirSync(snapshotRoot)) {
    const dir = join(snapshotRoot, name)
    let count = 0
    try {
      if (!statSync(dir).isDirectory()) continue
      count = readdirSync(dir).filter((file) => /^model-\d+-of-00062\.safetensors$/.test(file)).length
    } catch {
      continue
    }
    if (!best || count > best.count) best = { dir, count }
  }
  return best?.dir ?? null
}

function shardStats(dir) {
  const stats = {
    shards: 0,
    bytes: 0,
    index: false,
    tokenizer: false,
    newestShardAt: null
  }
  if (!dir || !existsSync(dir)) return stats
  let newest = 0
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (name === 'model.safetensors.index.json') stats.index = true
    if (name === 'tokenizer.json') stats.tokenizer = true
    if (!/^model-\d+-of-00062\.safetensors$/.test(name)) continue
    const info = statSync(path)
    if (info.size <= 0) continue
    stats.shards += 1
    stats.bytes += info.size
    if (info.mtimeMs > newest) newest = info.mtimeMs
  }
  if (newest > 0) stats.newestShardAt = new Date(newest).toISOString()
  return stats
}

// 置き換えられるファイル（status.json など）は、開いたらすぐ読み切って閉じる。開けない・読めない回は null を返して飛ばす。
function readTextOnce(path) {
  let fd = null
  try {
    fd = openSync(path, 'r')
    return readFileSync(fd, 'utf8')
  } catch {
    return null
  } finally {
    if (fd != null) {
      try {
        closeSync(fd)
      } catch {
        // 閉じられなくても次の回へ進む。
      }
    }
  }
}

// status.json は 1 回の open で、中身と更新時刻を一緒に取る（Windows では、置き換えの瞬間に開いているだけで失敗の元になるため、open の数を減らす）。
function readStatusFile(path) {
  let fd = null
  try {
    fd = openSync(path, 'r')
    const info = fstatSync(fd)
    const value = JSON.parse(readFileSync(fd, 'utf8'))
    return { value, mtimeMs: info.mtimeMs }
  } catch {
    return null
  } finally {
    if (fd != null) {
      try {
        closeSync(fd)
      } catch {
        // 閉じられなくても次の回へ進む。
      }
    }
  }
}

function readJson(path) {
  const text = readTextOnce(path)
  if (text == null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function processFlags() {
  const now = Date.now()
  if (now - flags.at < 10000) return Promise.resolve(flags)
  if (pending) return pending
  const command = [
    "$ps = @(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\")",
    "$dl = @($ps | Where-Object { $_.CommandLine -match 'snapshot_download' }).Count",
    "$bm = @($ps | Where-Object { $_.CommandLine -match 'parent-benchmark.py' }).Count",
    "Write-Output \"$dl $bm\""
  ].join('; ')
  pending = new Promise((resolve) => {
    const child = spawn(
      'powershell',
      ['-NoProfile', '-Command', command],
      { windowsHide: true }
    )
    let out = ''
    const timer = setTimeout(() => {
      child.kill()
    }, 8000)
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.on('close', () => {
      clearTimeout(timer)
      const match = /(\d+)\s+(\d+)/.exec(out)
      flags = {
        at: Date.now(),
        download: match ? Number(match[1]) > 0 : flags.download,
        benchmark: match ? Number(match[2]) > 0 : flags.benchmark
      }
      pending = null
      resolve(flags)
    })
    child.on('error', () => {
      clearTimeout(timer)
      flags = { ...flags, at: Date.now() }
      pending = null
      resolve(flags)
    })
  })
  return pending
}

function benchmarkView(partial, official) {
  const tasks = Array.isArray(partial?.tasks) ? partial.tasks : []
  const done = new Set(tasks.map((item) => item.task))
  const questions = Array.isArray(partial?.exampleSeconds) ? partial.exampleSeconds.length : 0
  const wikiDocs = partial?.wiki && typeof partial.wiki === 'object' ? Object.keys(partial.wiki).length : 0
  const started = tasks.length > 0 || questions > 0 || wikiDocs > 0 || Boolean(partial?.wikitext)
  let current = null
  if (started && !official) {
    current = null
  }
  return {
    running: false,
    questions,
    questionTotal: QUESTION_TOTAL,
    wikiDocs,
    wikiTotal: WIKI_TOTAL,
    current,
    tasks: tasks.map((item) => ({
      task: item.task,
      n: item.n,
      value: item.value,
      elapsedSeconds: item.elapsedSeconds
    })),
    wikitext: partial?.wikitext ?? null,
    wave:
      partial?.wave && Number.isInteger(partial.wave.layer)
        ? {
            layer: partial.wave.layer,
            layerTotal: partial.wave.layerTotal,
            count: partial.wave.count
          }
        : null,
    official: Boolean(official)
  }
}

function phaseOf(state) {
  if (state.benchmark.official) return 'recorded'
  const started = state.benchmark.questions > 0 || state.benchmark.wikiDocs > 0 || state.benchmark.tasks.length > 0
  if (state.benchmark.running) return 'benchmark'
  if (started) return 'paused'
  const complete = state.download.shards >= SHARD_TOTAL && state.download.index && state.download.tokenizer
  if (complete && !state.download.running) return 'ready'
  if (!state.download.running && state.download.shards > 0) return 'stalled'
  return 'download'
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function linearFactor(layer) {
  const row = LINEAR_PROBE.find((item) => item.layer === layer)
  if (row) return row.backward / row.forward
  return mean(LINEAR_PROBE.map((item) => item.backward / item.forward))
}

function factorFor(layer, extendLinear) {
  if (layer <= 2) return linearFactor(layer)
  if (extendLinear && layer % 4 !== 3) return linearFactor(layer)
  return MOE_PROBE.backward / MOE_PROBE.forward
}

function recentSeconds(map) {
  const timed = [...map.entries()].filter(([, seconds]) => Number.isFinite(seconds)).slice(-CALIB_RECENT)
  if (timed.length === 0) return null
  return { seconds: mean(timed.map(([, seconds]) => seconds)), count: timed.length }
}

function layersOf(map) {
  return [...map.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([layer, seconds]) => ({ layer, seconds }))
}

function layerKind(layer) {
  if (layer <= 2) return 'dense'
  if (layer % 4 === 3) return 'dsa'
  return 'linear-moe'
}

function backwardSamples(slots) {
  const samples = []
  for (const slot of slots) {
    for (const [layer, backward] of slot.backward) {
      const forward = slot.forward.get(layer)
      if (!Number.isFinite(backward) || !Number.isFinite(forward) || forward <= 0) continue
      samples.push({
        shard: slot.shard,
        layer,
        kind: layerKind(layer),
        forward,
        backward,
        ratio: backward / forward
      })
    }
  }
  return samples
}

function ratioFor(samples, kind) {
  const latest = new Map()
  for (const row of samples) {
    if (row.kind !== kind) continue
    latest.set(row.shard, row.ratio)
  }
  if (latest.size === 0) return null
  return mean([...latest.values()])
}

function latestPartPace(events, kind) {
  const matched = events.filter((row) => layerKind(row.layer) === kind)
  if (matched.length === 0) return null
  const byLayer = new Map()
  for (const row of matched) {
    const values = byLayer.get(row.layer) ?? []
    values.push(row.seconds)
    byLayer.set(row.layer, values)
  }
  const recent = [...byLayer.entries()].slice(-CALIB_RECENT)
  return mean(recent.map(([, values]) => Math.max(...values)))
}

function passRemaining(map, pace, samples, partTimes) {
  let layers = 0
  let known = true
  let ownSeconds = 0
  let ratioSeconds = 0
  let probeSeconds = 0
  let ownLayers = 0
  let ratioLayers = 0
  let probeLayers = 0
  for (let layer = 0; layer < CALIB_LAYERS; layer += 1) {
    if (map.done.has(layer)) continue
    layers += 1
    const kind = layerKind(layer)
    if (map.pass === 'forward') {
      const live = latestPartPace(partTimes, kind)
      if (live != null) ownSeconds += live
      else if (pace == null) known = false
      else ownSeconds += pace.seconds
      continue
    }
    const live = latestPartPace(partTimes, kind)
    if (live != null) {
      ownSeconds += live
      ownLayers += 1
      continue
    }
    const recentKind = [...map.done.entries()]
      .filter(([index, value]) => Number.isFinite(value) && layerKind(index) === kind)
      .slice(-CALIB_RECENT)
    if (recentKind.length > 0) {
      ownSeconds += mean(recentKind.map(([, value]) => value))
      ownLayers += 1
      continue
    }
    const base = map.forward.get(layer)
    const used = Number.isFinite(base) ? base : pace?.seconds
    if (!Number.isFinite(used)) {
      const logged = [...map.done.entries()].filter(([, value]) => Number.isFinite(value)).slice(-CALIB_RECENT)
      if (logged.length > 0) {
        ownSeconds += mean(logged.map(([, value]) => value))
        ownLayers += 1
        continue
      }
      known = false
      continue
    }
    const ratio = ratioFor(samples, kind)
    if (ratio != null) {
      ratioSeconds += used * ratio
      ratioLayers += 1
      continue
    }
    probeSeconds += used * factorFor(layer, false)
    probeLayers += 1
  }
  return {
    layers,
    seconds: known ? ownSeconds + ratioSeconds + probeSeconds : null,
    ownSeconds,
    ratioSeconds,
    probeSeconds,
    ownLayers,
    ratioLayers,
    probeLayers
  }
}

function applyPart(slot, pass, layer, part, kind, seconds) {
  const book = slot.parts[pass]
  let rec = book.get(layer)
  if (!rec) {
    rec = { done: new Set(), loading: new Set(), seconds: new Map() }
    book.set(layer, rec)
  }
  if (kind === 'load') {
    rec.done.delete(part)
    rec.seconds.delete(part)
    rec.loading.add(part)
  } else {
    rec.loading.delete(part)
    rec.done.add(part)
    if (kind === 'time') {
      rec.seconds.set(part, seconds)
      slot.partTimes[pass].push({ layer, part, seconds })
    }
  }
  if (rec.done.size >= 2) {
    const vals = [...rec.seconds.values()].filter((value) => Number.isFinite(value))
    if (vals.length > 0) slot[pass].set(layer, Math.max(...vals))
    else if (!slot[pass].has(layer)) slot[pass].set(layer, null)
    if (slot.pending?.layer === layer && slot.pending.pass === pass) slot.pending = null
    return
  }
  if (rec.loading.size > 0) slot.pending = { layer, pass }
  else if (slot.pending?.layer === layer && slot.pending.pass === pass) slot.pending = null
}

function partRows(slot) {
  const ids = new Set()
  for (const book of Object.values(slot.parts)) {
    for (const rec of book.values()) {
      for (const part of rec.done) ids.add(part)
      for (const part of rec.loading) ids.add(part)
    }
  }
  if (ids.size === 0) return null
  return [...ids]
    .sort((left, right) => left - right)
    .map((part) => {
      const forwardDone = [...slot.parts.forward.values()].filter((rec) => rec.done.has(part)).length
      const backwardDone = [...slot.parts.backward.values()].filter((rec) => rec.done.has(part)).length
      return {
        part,
        forwardDone,
        backwardDone,
        output: forwardDone === CALIB_LAYERS && backwardDone === 0
      }
    })
}

function currentAttempts(text) {
  const starts = new Map()
  const splitShards = new Set()
  const seqs = new Map()
  const startRe = /shard (\d+)(?: part (\d+))? start seqs=(\d+)/g
  let match
  while ((match = startRe.exec(text))) {
    const shard = Number(match[1])
    if (!Number.isInteger(shard) || shard < 0 || shard >= CALIB_SHARDS) continue
    const part = match[2] == null ? null : Number(match[2])
    starts.set(part == null ? `${shard}:*` : `${shard}:${part}`, match.index)
    seqs.set(shard, Number(match[3]))
    if (part != null) splitShards.add(shard)
  }
  return { starts, splitShards, seqs }
}

export function calibrationFromLog(text, at = new Date().toISOString()) {
  const clean = String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
  const attempts = currentAttempts(clean)
  const shards = Array.from({ length: CALIB_SHARDS }, (_, shard) => ({
    shard,
    forward: new Map(),
    backward: new Map(),
    parts: { forward: new Map(), backward: new Map() },
    partTimes: { forward: [], backward: [] },
    pending: null,
    sequences: attempts.seqs.get(shard) ?? null
  }))
  const eventRe =
    /shard (\d+)(?: part (\d+))? layer (\d+) (forward|backward)(?:-(load|resume)| ([0-9]+(?:\.[0-9]+)?)s)/g
  let match
  let split = attempts.splitShards.size > 0
  let latest = null
  while ((match = eventRe.exec(clean))) {
    const shard = Number(match[1])
    const part = match[2] == null ? null : Number(match[2])
    const layer = Number(match[3])
    const pass = match[4]
    if (!Number.isInteger(shard) || shard < 0 || shard >= CALIB_SHARDS) continue
    if (!Number.isInteger(layer) || layer < 0 || layer >= CALIB_LAYERS) continue
    if (pass !== 'forward' && pass !== 'backward') continue
    if (part == null && attempts.splitShards.has(shard)) continue
    const bound = attempts.starts.get(part == null ? `${shard}:*` : `${shard}:${part}`)
    if (bound == null || match.index <= bound) continue
    const slot = shards[shard]
    const kind = match[5] === 'load' || match[5] === 'resume' ? match[5] : 'time'
    const seconds = kind === 'time' ? Number(match[6]) : null
    if (part != null) {
      split = true
      if (kind === 'time' && !Number.isFinite(seconds)) continue
      latest = { shard, part, layer, pass, seconds: kind === 'time' ? seconds : null }
      applyPart(slot, pass, layer, part, kind, seconds)
      continue
    }
    if (kind === 'load') {
      slot.pending = { layer, pass }
      continue
    }
    if (kind === 'resume') {
      if (!slot[pass].has(layer)) slot[pass].set(layer, null)
      if (slot.pending?.layer === layer && slot.pending.pass === pass) slot.pending = null
      continue
    }
    if (!Number.isFinite(seconds)) continue
    slot[pass].set(layer, seconds)
    latest = { shard, part: null, layer, pass, seconds }
    if (slot.pending?.layer === layer && slot.pending.pass === pass) slot.pending = null
  }

  const samples = backwardSamples(shards)
  const rows = shards.map((slot) => {
    const pace = recentSeconds(slot.forward)
    const forward = passRemaining(
      { done: slot.forward, pass: 'forward', forward: slot.forward },
      pace,
      samples,
      slot.partTimes.forward
    )
    const backward = passRemaining(
      { done: slot.backward, pass: 'backward', forward: slot.forward },
      pace,
      samples,
      slot.partTimes.backward
    )
    const liveBackward = slot.partTimes.backward.at(-1) ?? null
    const forwardSeconds = forward.layers === 0 ? 0 : forward.seconds
    const remainingSeconds =
      forwardSeconds == null || backward.seconds == null ? null : forwardSeconds + backward.seconds
    let backwardFrom = 'measured'
    if (backward.probeLayers > 0 && (backward.ownLayers > 0 || backward.ratioLayers > 0)) backwardFrom = 'mixed'
    else if (backward.probeLayers > 0) backwardFrom = 'probe'
    return {
      shard: slot.shard,
      forwardDone: slot.forward.size,
      backwardDone: slot.backward.size,
      pending: slot.pending,
      recentSeconds: pace?.seconds ?? null,
      recentCount: pace?.count ?? 0,
      liveBackward: liveBackward
        ? { layer: liveBackward.layer, part: liveBackward.part, seconds: liveBackward.seconds }
        : null,
      forwardRemaining: forward.layers,
      forwardRemainingSeconds: forwardSeconds,
      backwardRemaining: backward.layers,
      backwardRemainingSeconds: backward.seconds,
      backwardOwnSeconds: backward.ownSeconds,
      backwardRatioSeconds: backward.ratioSeconds,
      backwardProbeSeconds: backward.probeSeconds,
      backwardFrom,
      remainingSeconds,
      sequences: slot.sequences,
      parts: partRows(slot),
      layers: {
        forward: layersOf(slot.forward),
        backward: layersOf(slot.backward)
      }
    }
  })

  const working = rows.filter((row) => row.forwardRemaining > 0 || row.backwardRemaining > 0)
  const timed = working.filter((row) => row.remainingSeconds != null)
  const byLayers = (best, row) =>
    row.forwardRemaining + row.backwardRemaining > best.forwardRemaining + best.backwardRemaining ? row : best
  const slowest =
    working.length === 0
      ? rows.reduce((best, row) => (row.remainingSeconds > best.remainingSeconds ? row : best), rows[0] ?? null)
      : timed.length === working.length
        ? timed.reduce((best, row) => (row.remainingSeconds > best.remainingSeconds ? row : best))
        : working.reduce(byLayers)
  const forwardDone = rows.reduce((sum, row) => sum + row.forwardDone, 0)
  const backwardDone = rows.reduce((sum, row) => sum + row.backwardDone, 0)
  const stepsTotal = CALIB_SHARDS * CALIB_LAYERS * 2
  const openShards = rows.filter((row) => row.forwardRemaining > 0 || row.backwardRemaining > 0).length
  return {
    at,
    split,
    parallel: split ? openShards * 2 : CALIB_SHARDS,
    openShards,
    latest,
    layers: CALIB_LAYERS,
    shardsTotal: CALIB_SHARDS,
    forwardDone,
    forwardTotal: CALIB_SHARDS * CALIB_LAYERS,
    backwardDone,
    backwardTotal: CALIB_SHARDS * CALIB_LAYERS,
    stepsDone: forwardDone + backwardDone,
    stepsTotal,
    ratio: stepsTotal === 0 ? 0 : (forwardDone + backwardDone) / stepsTotal,
    slowest: slowest
      ? {
          shard: slowest.shard,
          recentSeconds: slowest.recentSeconds,
          recentCount: slowest.recentCount,
          forwardRemaining: slowest.forwardRemaining,
          forwardRemainingSeconds: slowest.forwardRemainingSeconds,
          backwardRemaining: slowest.backwardRemaining,
          backwardRemainingSeconds: slowest.backwardRemainingSeconds,
          backwardOwnSeconds: slowest.backwardOwnSeconds,
          backwardRatioSeconds: slowest.backwardRatioSeconds,
          backwardProbeSeconds: slowest.backwardProbeSeconds,
          backwardFrom: slowest.backwardFrom,
          remainingSeconds: slowest.remainingSeconds,
          sequences: slowest.sequences
        }
      : null,
    sequences: working.find((row) => Number.isInteger(row.sequences))?.sequences ?? null,
    backwardSamples: samples,
    probe: {
      sequences: 1,
      linear: LINEAR_PROBE,
      moe: MOE_PROBE
    },
    shards: rows
  }
}

function clientCalibration(view) {
  if (!view) return null
  return {
    ...view,
    shards: view.shards.map(({ layers, ...row }) => row)
  }
}

function readCalibration() {
  const dir = join(here, '..', 'calib')
  const pointer = join(dir, 'log.path')
  let text = null
  if (existsSync(pointer)) {
    const target = readFileSync(pointer, 'utf8').trim()
    if (target && existsSync(target)) text = readFileSync(target, 'utf8')
  }
  if (text == null) {
    const saved = join(dir, 'shards.json')
    if (!existsSync(saved)) return null
    try {
      return clientCalibration(JSON.parse(readFileSync(saved, 'utf8')))
    } catch {
      return null
    }
  }
  const view = calibrationFromLog(text)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'shards.json'), JSON.stringify(view))
  } catch {
    // 画面へは返す。記録は次の読みで書く。
  }
  return clientCalibration(view)
}

const PACK_BLOCK_TOTAL = 48
const PACK_LAYERS = 45
const ESTIMATE_RECENT = 5
const STALE_SECONDS = 180
const CURRENT_MATCH_MS = 10 * 60 * 1000
const REUSE_MAX_LAYER = 26
const GAP_SECONDS = 120

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// 層 0〜2 が dense、層 3 以降は 4 層ごとに sparse が 1 つ（3、7、…、43）、ほかは linear。
export function layerKindOf(layer) {
  if (layer <= 2) return 'dense'
  return layer % 4 === 3 ? 'sparse' : 'linear'
}

function kindFromFile(kind) {
  if (kind === 'dense') return 'dense'
  if (kind === 'moe-linear') return 'linear'
  if (kind === 'moe-sparse') return 'sparse'
  return null
}

function blockOrder(name) {
  if (name === 'embed') return [0, 0]
  let match = /^layer-(\d+)$/.exec(name)
  if (match) return [1, Number(match[1])]
  match = /^scale-layer-(\d+)$/.exec(name)
  if (match) return [2, Number(match[1])]
  if (name === 'lm_head') return [3, 0]
  if (/^scale-/.test(name)) return [4, 0]
  return [5, 0]
}

// 壊れた行・欠けた項目・書きかけの最後の行があっても落ちない。同じ block が複数あれば後の行を使う。
export function parseQuality(text) {
  const byBlock = new Map()
  const all = []
  const keys = new Set()
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    let row = null
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    Object.keys(row).forEach((key) => keys.add(key))
    const block = typeof row.block === 'string' ? row.block : Number.isInteger(row.layer) ? `layer-${String(row.layer).padStart(2, '0')}` : null
    if (!block) continue
    const stage = row.stage_seconds && typeof row.stage_seconds === 'object' ? row.stage_seconds : null
    const parsed = {
      block,
      layer: Number.isInteger(row.layer) ? row.layer : /^layer-(\d+)$/.test(block) ? Number(/^layer-(\d+)$/.exec(block)[1]) : null,
      kind: typeof row.kind === 'string' ? row.kind : null,
      relMean: num(row.rel_mean),
      relMax: num(row.rel_max),
      cosMean: num(row.cos_mean),
      cosMin: num(row.cos_min),
      diverged: row.diverged === true,
      finished: typeof row.finished === 'string' ? row.finished : null,
      totalSeconds: num(stage?.total) ?? num(stage?.total_since_first_mark),
      version: typeof row.version === 'string' ? row.version : null,
      groupRefine: typeof row.group_refine === 'boolean' ? row.group_refine : null,
      unbind: typeof row.unbind === 'boolean' ? row.unbind : null,
      finishedMs: typeof row.finished === 'string' && Number.isFinite(Date.parse(row.finished)) ? Date.parse(row.finished) : null
    }
    if (block === 'model-eval') {
      parsed.eval = {
        ceOrig: num(row.ce_orig),
        ceComp: num(row.ce_comp),
        pplOrig: num(row.ppl_orig),
        pplComp: num(row.ppl_comp),
        klComp: num(row.kl_comp),
        top1Comp: num(row.top1_comp),
        tokens: num(row.tokens),
        seconds: num(row.seconds),
        finished: typeof row.finished === 'string' ? row.finished : null
      }
    }
    byBlock.set(block, parsed)
    all.push(parsed)
  }
  return { rows: [...byBlock.values()], all, keys: [...keys].slice(0, 30) }
}

function readQuality(path) {
  if (!existsSync(path)) return { exists: false, rows: [], keys: [] }
  try {
    const text = readTextOnce(path)
    if (text == null) return { exists: true, rows: [], keys: [] }
    return { exists: true, ...parseQuality(text) }
  } catch {
    return { exists: false, rows: [], keys: [] }
  }
}

// 読む pack を選ぶ: 環境変数 NQ_PROGRESS_PACK があればそれ。無ければ、pack-e1408 と pack のうち、pack のフォルダの更新が新しいほう（status.json を開かずに、フォルダの更新時刻で選ぶ）。
// もう一方は「古い回」の比べに使う。
let packChoice = null
function choosePack() {
  if (packChoice && Date.now() - packChoice.at < 30000) return packChoice.value
  const root = join(here, '..')
  const names = ['pack-e1408', 'pack']
  const found = []
  for (const name of names) {
    const dir = join(root, name)
    try {
      if (statSync(dir).isDirectory()) found.push({ name, dir, mtimeMs: statSync(dir).mtimeMs })
    } catch {
      // 無ければ飛ばす。
    }
  }
  const forced = process.env.NQ_PROGRESS_PACK
  let active = forced ? found.find((item) => item.name === forced) : null
  // 古い pack のフォルダの中身が消されても（フォルダの更新時刻が変わっても）、新しい pack（pack-e1408）があればそれを読む。
  if (!active) active = found.find((item) => item.name === 'pack-e1408') ?? null
  if (!active) active = [...found].sort((left, right) => right.mtimeMs - left.mtimeMs)[0] ?? { name: 'pack', dir: join(root, 'pack'), mtimeMs: 0 }
  const other = found.find((item) => item.name !== active.name) ?? null
  const value = { name: active.name, dir: active.dir, otherDir: other?.dir ?? null, otherName: other?.name ?? null }
  packChoice = { at: Date.now(), value }
  return value
}

function readKeptLayers(dir) {
  const text = readTextOnce(join(dir, 'kept-tensors.jsonl'))
  const layers = new Set()
  if (text == null) return layers
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (Number.isInteger(row?.layer)) layers.add(row.layer)
    } catch {
      // 書きかけの行は読み飛ばす。
    }
  }
  return layers
}

function readPackRun(status, statusMtimeMs) {
  const packInfo = choosePack()
  const dir = packInfo.dir
  const statusPath = join(dir, 'status.json')
  const ageSeconds = Number.isFinite(statusMtimeMs) ? (Date.now() - statusMtimeMs) / 1000 : null
  const alive = pidAlive(status?.pid)
  const fresh = ageSeconds != null && ageSeconds < STALE_SECONDS
  const runningNow = status?.running === true && alive && fresh
  const gap = status?.running === false && status?.stage === '層の区切り'
  const gapActive = gap && ageSeconds != null && ageSeconds <= GAP_SECONDS
  let label = '状態ファイルがありません'
  let reason = null
  if (status) {
    if (runningNow) label = '走っている'
    else if (gapActive) label = '層の区切り（次を起動中）'
    else if (status.running === true) label = '止まっている（状態ファイルは走行中のまま）'
    else {
      label = '止まっている'
      if (status.stage === '停止' && status.line) reason = status.line
    }
  }
  const done = []
  const doneDir = join(dir, 'done')
  if (existsSync(doneDir)) {
    try {
      for (const name of readdirSync(doneDir)) {
        if (!name.endsWith('.json')) continue
        const info = statSync(join(doneDir, name))
        const base = name.slice(0, -5)
        const match = /^layer-(\d+)$/.exec(base)
        done.push({ name: base, layer: match ? Number(match[1]) : null, mtimeMs: info.mtimeMs })
      }
    } catch {
      // 読めた分だけ返す。
    }
  }
  done.sort((left, right) => left.mtimeMs - right.mtimeMs)
  const diffSeconds = new Map()
  for (let index = 1; index < done.length; index += 1) {
    const row = done[index]
    const prev = done[index - 1]
    if (row.layer == null || prev.layer == null) continue
    const seconds = (row.mtimeMs - prev.mtimeMs) / 1000
    if (seconds > 0) diffSeconds.set(row.name, seconds)
  }
  const quality = readQuality(join(dir, 'quality.jsonl'))
  const evalRow = [...(quality.all ?? [])].reverse().find((row) => row.block === 'model-eval' && row.eval) ?? null
  const modelEval = evalRow
    ? {
        ...evalRow.eval,
        pplRatio: evalRow.eval.pplOrig > 0 && evalRow.eval.pplComp != null ? evalRow.eval.pplComp / evalRow.eval.pplOrig : null
      }
    : null
  const doneNames = new Set(done.map((row) => row.name))
  const allLayersMarked = Array.from({ length: PACK_LAYERS }, (_, layer) => doneNames.has(`layer-${String(layer).padStart(2, '0')}`)).every(Boolean)
  const complete = (doneNames.has('lm_head') && allLayersMarked) || modelEval != null
  const doneByName = new Map(done.map((row) => [row.name, row]))
  // quality.jsonl に古い回と新しい回の行が混ざるとき: 完了印の時刻（10 分以内）に合う、いちばん後の行を「いまの回」の行にする。
  // 完了印が無い block の行や、時刻が合わない行は「古い回」の行として、横に並べて見せるだけにする。
  const allQ = quality.all ?? quality.rows
  const listByBlock = new Map()
  for (const row of allQ) {
    const list = listByBlock.get(row.block) ?? []
    list.push(row)
    listByBlock.set(row.block, list)
  }
  const currentQ = new Map()
  const previousQ = new Map()
  for (const [block, list] of listByBlock) {
    const mark = doneByName.get(block)
    let current = null
    if (mark) {
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const row = list[index]
        if (row.finishedMs == null || Math.abs(row.finishedMs - mark.mtimeMs) <= CURRENT_MATCH_MS) {
          current = row
          break
        }
      }
    }
    if (current) {
      currentQ.set(block, current)
      const prev = [...list].reverse().find((row) => row !== current)
      if (prev) previousQ.set(block, prev)
    } else {
      previousQ.set(block, list[list.length - 1])
    }
  }
  // 別の pack（古い回）の quality.jsonl の行も、同じ block の「古い回」の値として並べる。
  let otherLast = new Map()
  if (packInfo.otherDir) {
    const otherQ = readQuality(join(packInfo.otherDir, 'quality.jsonl'))
    for (const row of otherQ.rows) otherLast.set(row.block, row)
  }
  for (const [block, row] of otherLast) {
    if (!previousQ.has(block)) previousQ.set(block, row)
  }
  const keptLayers = readKeptLayers(dir)
  const names = new Set([...doneByName.keys(), ...currentQ.keys()])
  const rows = [...names]
    .sort((left, right) => {
      const a = blockOrder(left)
      const b = blockOrder(right)
      return a[0] - b[0] || a[1] - b[1] || left.localeCompare(right)
    })
    .map((name) => {
      const mark = doneByName.get(name)
      const q = currentQ.get(name)
      const p = previousQ.get(name)
      const layer = mark?.layer ?? q?.layer ?? null
      const measured = q?.totalSeconds ?? null
      return {
        name,
        layer: /^layer-\d+$/.test(name) ? layer : null,
        kind: q?.kind ?? null,
        at: mark ? new Date(mark.mtimeMs).toISOString() : (q?.finished ?? null),
        marked: Boolean(mark),
        seconds: measured ?? diffSeconds.get(name) ?? null,
        secondsFrom: measured != null ? 'measured' : diffSeconds.has(name) ? 'stamp' : null,
        relMean: q?.relMean ?? null,
        cosMean: q?.cosMean ?? null,
        diverged: q?.diverged === true,
        groupRefine: q?.groupRefine ?? null,
        hasQuality: Boolean(q),
        kept: name === 'embed' ? keptLayers.has(-1) : (layer != null && keptLayers.has(layer)),
        prevRelMean: p?.relMean ?? null,
        prevCosMean: p?.cosMean ?? null,
        prevSeconds: p?.totalSeconds ?? null
      }
    })
  const markedLayers = new Set(done.filter((row) => row.layer != null).map((row) => row.layer))
  const layersDone = markedLayers.size
  const layersLeft = Math.max(0, PACK_LAYERS - layersDone)

  // 残りの見込み: 使い回す層（層 3〜REUSE_MAX_LAYER。エキスパートの .nq を使い回すので短い）と、それ以降の層を分けて、
  // 「いまの回」の実測（stage_seconds の total）を種類ごとに平均して、残りの層の数に掛ける。
  // 使い回さない層で、いまの回の実測がまだ無い種類は、古い回の実測（組の洗練を省いた層と dense）で見積もり、そう明記する。
  const isLayerRow = (row) => /^layer-\d+$/.test(row.block) && row.totalSeconds != null && Number.isInteger(row.layer)
  const curMeasured = [...currentQ.values()].filter(isLayerRow)
  const prevMeasured = [...previousQ.values()].filter(isLayerRow)
  const reuseMax = packInfo.name === 'pack-e1408' ? 2 : REUSE_MAX_LAYER
  const groupOf = (layer) => (layer >= 3 && layer <= reuseMax ? 'reuse' : 'fresh')
  const groups = { reuse: {}, fresh: {} }
  const left = { dense: 0, linear: 0, sparse: 0 }
  const unmeasured = []
  const prevBasis = []
  let seconds = 0
  let any = false
  const counts = { reuse: { dense: 0, linear: 0, sparse: 0 }, fresh: { dense: 0, linear: 0, sparse: 0 } }
  for (let layer = 0; layer < PACK_LAYERS; layer += 1) {
    if (markedLayers.has(layer)) continue
    counts[groupOf(layer)][layerKindOf(layer)] += 1
    left[layerKindOf(layer)] += 1
  }
  for (const group of ['reuse', 'fresh']) {
    for (const kind of ['dense', 'linear', 'sparse']) {
      const count = counts[group][kind]
      if (count === 0) continue
      let samples = curMeasured.filter((row) => groupOf(row.layer) === group && layerKindOf(row.layer) === kind)
      let from = 'current'
      if (samples.length === 0 && group === 'fresh') {
        samples = prevMeasured.filter((row) => layerKindOf(row.layer) === kind && (kind === 'dense' || row.groupRefine === false))
        from = 'previous'
        if (samples.length === 0) {
          // 古い回の行が無いとき: いまの回の、同じ種類の実測（使い回した層の実測が混ざると短めに出る）。
          samples = curMeasured.filter((row) => layerKindOf(row.layer) === kind && (kind === 'dense' || row.groupRefine === false))
          from = 'sameRun'
        }
      }
      if (samples.length === 0) {
        unmeasured.push({ group, kind, count })
        continue
      }
      const mean = samples.reduce((sum, row) => sum + row.totalSeconds, 0) / samples.length
      seconds += mean * count
      any = true
      groups[group][kind] = { count, mean, measured: samples.length, from }
      if (from !== 'current') prevBasis.push({ group, kind, from })
    }
  }
  let estimate = null
  if (complete) {
    estimate = null
  } else if (layersLeft > 0 && any) {
    estimate = { source: 'quality', seconds, layersLeft, left, groups, unmeasured, prevBasis, reuseMax }
  } else if (layersLeft > 0) {
    const recent = [...diffSeconds.entries()]
      .filter(([name]) => /^layer-\d+$/.test(name))
      .slice(-ESTIMATE_RECENT)
      .map(([, value]) => value)
    const typical = median(recent)
    if (typical != null) {
      estimate = { source: 'stamp', seconds: typical * layersLeft, layersLeft, basis: recent.length, typical, unmeasured: [], prevBasis: [] }
    }
  }
  return {
    exists: Boolean(status),
    status,
    alive,
    runningNow: complete ? false : runningNow,
    complete,
    completedAt: complete ? (modelEval?.finished ?? status?.at ?? null) : null,
    modelEval,
    scaleSkipped: complete && !doneNames.has('scale') && ![...doneNames].some((name) => /^scale-/.test(name)),
    gap: complete ? false : gapActive,
    ageSeconds,
    label: complete ? '完了' : label,
    reason: complete ? null : reason,
    blockTotal: status?.blockTotal ?? PACK_BLOCK_TOTAL,
    doneCount: done.length,
    rows,
    layersDone,
    layersLeft,
    estimate,
    quality: { exists: quality.exists, count: quality.rows.length, keys: quality.keys },
    lmHead: currentQ.has('lm_head') ? 'measured' : 'unmeasured',
    scaleRows: [...currentQ.keys()].filter((block) => /^scale-/.test(block)).length,
    previousRows: previousQ.size,
    packName: packInfo.name,
    otherPackName: packInfo.otherName,
    readAt: new Date().toISOString()
  }
}

const afterPath = join(work, 'llamacpp-conv', 'progress.json')
const AFTER_STATUS = new Set(['pending', 'running', 'done', 'failed', 'skipped'])

// パックのあとの段。ファイルが無い・読めない・壊れているときも落ちず、理由を返す。
export function readAfterPack(path = afterPath) {
  if (!existsSync(path)) return { exists: false, error: null, updatedAt: null, stages: [] }
  const text = readTextOnce(path)
  if (text == null) return { exists: true, error: '読めませんでした', updatedAt: null, stages: [] }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    return { exists: true, error: 'JSON が壊れています', updatedAt: null, stages: [] }
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.stages)) {
    return { exists: true, error: '形式が合いません', updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null, stages: [] }
  }
  const str = (value) => (typeof value === 'string' && value ? value : null)
  const stages = data.stages
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => {
      const startedAt = str(item.startedAt)
      const finishedAt = str(item.finishedAt)
      const start = startedAt ? Date.parse(startedAt) : NaN
      const end = finishedAt ? Date.parse(finishedAt) : NaN
      return {
        id: str(item.id),
        title: str(item.title) ?? str(item.id) ?? '—',
        status: AFTER_STATUS.has(item.status) ? item.status : 'pending',
        startedAt,
        finishedAt,
        seconds: Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null,
        note: str(item.note),
        values: Array.isArray(item.values)
          ? item.values
              .filter((entry) => entry && typeof entry === 'object')
              .map((entry) => ({ label: String(entry.label ?? ''), value: String(entry.value ?? '') }))
          : []
      }
    })
  return { exists: true, error: null, updatedAt: str(data.updatedAt), stages }
}

const toolDryPath = join(work, 'llamacpp-conv', 'runs', 'tool-dry-modal.json')

// 試し A（書式を縛る）の出力を、読み取りだけで数える。コマンドの全文は返さない。
export function readToolDry(path = toolDryPath) {
  if (!existsSync(path)) return { exists: false, error: null, settings: [], updatedAt: null }
  const text = readTextOnce(path)
  if (text == null) return { exists: true, error: '読めませんでした', settings: [], updatedAt: null }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    return { exists: true, error: '書き込み中か JSON が壊れています', settings: [], updatedAt: null }
  }
  if (!data || !Array.isArray(data.runs)) return { exists: true, error: '形式が合いません', settings: [], updatedAt: null }
  const order = Array.isArray(data.settings) ? data.settings.map(String) : []
  const by = new Map(order.map((name) => [name, { setting: name, steps: 0, valid: 0, runs: 0 }]))
  for (const run of data.runs) {
    if (!run || typeof run !== 'object') continue
    const key = String(run.setting ?? '—')
    if (!by.has(key)) by.set(key, { setting: key, steps: 0, valid: 0, runs: 0 })
    const row = by.get(key)
    row.runs += 1
    for (const step of Array.isArray(run.steps) ? run.steps : []) {
      row.steps += 1
      if (step?.valid === true) row.valid += 1
    }
  }
  let updatedAt = null
  try {
    updatedAt = new Date(statSync(path).mtimeMs).toISOString()
  } catch {
    updatedAt = null
  }
  return { exists: true, error: null, settings: [...by.values()], updatedAt }
}

let lastStatus = null
let memo = null

export async function loadLive() {
  // 画面が複数開いていても、読み込みは 3 秒に 1 回までにする。
  if (memo && Date.now() - memo.at < 3000) return memo.value
  const value = await loadLiveOnce()
  memo = { at: Date.now(), value }
  return value
}

async function loadLiveOnce() {
  const snap = shardStats(findSnapshot())
  const running = await processFlags()
  let freeBytes = null
  try {
    const space = statfsSync('C:\\')
    freeBytes = Number(space.bavail) * Number(space.bsize)
  } catch {
    freeBytes = null
  }
  const partial = readJson(partialPath)
  const official = readJson(officialPath)
  const view = benchmarkView(partial, official)
  view.running = running.benchmark
  if (official) view.current = null
  const state = {
    at: new Date().toISOString(),
    phase: 'download',
    download: {
      running: running.download,
      shards: snap.shards,
      shardTotal: SHARD_TOTAL,
      bytes: snap.bytes,
      freeBytes,
      index: snap.index,
      tokenizer: snap.tokenizer,
      newestShardAt: snap.newestShardAt
    },
    benchmark: view
  }
  state.phase = phaseOf(state)
  state.calibration = readCalibration()
  // status.json は 1 回の読み込みで済ませる。読めなかった回は、30 秒以内の直前の値を使う。
  const fresh = readStatusFile(join(choosePack().dir, 'status.json'))
  if (fresh) lastStatus = { at: Date.now(), ...fresh }
  const use = fresh ?? (lastStatus && Date.now() - lastStatus.at < 30000 ? lastStatus : null)
  state.pack = use?.value ?? null
  state.packRun = readPackRun(state.pack, use?.mtimeMs)
  try {
    state.toolDry = readToolDry()
  } catch {
    state.toolDry = { exists: true, error: '読めませんでした', settings: [], updatedAt: null }
  }
  try {
    state.after = readAfterPack()
  } catch {
    state.after = { exists: true, error: '読めませんでした', updatedAt: null, stages: [] }
  }
  return state
}
