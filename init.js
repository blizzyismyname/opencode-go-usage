const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const LIMITS_PATH = "/api/experimental/usage/limits"
const USAGE_API_URL = "https://opencode.ai/zen/go/v1/usage"
const CONSOLE_API_URL = "https://opencode.ai/console/api"
const REFRESH_MS = 60000
const TICK_MS = 30000
const KEY_TTL_MS = 300000
const CHART_H = 140
const CHART_W = 804
const DAY_MS = 86400000

const WINDOWS = [
  {
    key: "rolling",
    short: "5h",
    card: "5-hour",
    title: "5-hour window",
    share: "Rolling 5-hour limit - 20% of the monthly allowance",
  },
  {
    key: "weekly",
    short: "Week",
    card: "Weekly",
    title: "Weekly window",
    share: "Weekly limit - resets Monday 00:00 UTC, 50% of the monthly allowance",
  },
  {
    key: "monthly",
    short: "Month",
    card: "Monthly",
    title: "Monthly window",
    share: "Monthly billing-cycle allowance",
  },
]

const RANGES = [
  { key: "today", label: "Today", days: 1 },
  { key: "7d", label: "7d", days: 7 },
  { key: "30d", label: "30d", days: 30 },
  { key: "all", label: "All", days: null },
  { key: "custom", label: "Custom", days: null, custom: true },
]

const CUSTOM_PREFIX = "custom:"
const CUSTOM_DEFAULT_DAYS = 7

const TABS = [
  { key: "limits", label: "Limits" },
  { key: "tokens", label: "Tokens" },
]

// Five token types reported by the OpenCode Console usage API.
// No red or duplicate blue: Input stays neutral strong; Output/Cache write 5m are green/warning; Cache read is accent.
const TOKEN_TYPES = [
  { key: "input", label: "Input", color: "text-strong" },
  { key: "output", label: "Output", color: "status-success" },
  { key: "cacheRead", label: "Cache read", color: "accent" },
  { key: "cacheWrite5m", label: "Cache write 5m", color: "status-warning" },
  { key: "cacheWrite1h", label: "Cache write 1h", color: "text-faint" },
]

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

function clampPercent(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(100, Math.max(0, n))
}

function percentText(meter) {
  return Math.round(meter.percent) + "%"
}

function remainingPercent(meter) {
  return Math.max(0, Math.round((100 - meter.percent) * 10) / 10)
}

function remainingText(resetsAt, now) {
  if (!resetsAt) return "soon"
  const minutes = Math.ceil((resetsAt - now) / 60000)
  if (minutes <= 0) return "now"
  if (minutes < 60) return minutes + "m"
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest ? hours + "h " + rest + "m" : hours + "h"
  }
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return rest ? days + "d " + rest + "h" : days + "d"
}

function pad2(n) {
  return n < 10 ? "0" + n : "" + n
}

function resetDate(resetsAt) {
  if (!resetsAt) return "unknown"
  const d = new Date(resetsAt)
  if (!d || !Number.isFinite(d.getTime())) return "unknown"
  return MONTHS[d.getMonth()] + " " + d.getDate() + ", " + pad2(d.getHours()) + ":" + pad2(d.getMinutes())
}

function compactNumber(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return "0"
  if (n >= 1000000000) return (n / 1000000000).toFixed(2) + "B"
  if (n >= 1000000) return (n / 1000000).toFixed(2) + "M"
  if (n >= 1000) return (n / 1000).toFixed(1) + "K"
  return String(Math.round(n))
}

function formatInt(value) {
  const n = Math.round(Number(value) || 0)
  const s = String(Math.abs(n))
  let out = ""
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ","
    out += s[i]
  }
  return (n < 0 ? "-" : "") + out
}

function costText(microCents) {
  const usd = num(microCents) / 100000000
  if (usd <= 0) return "$0.00"
  if (usd < 0.01) return "$" + usd.toFixed(4)
  return "$" + usd.toFixed(2)
}

function limitPercentText(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return "0%"
  if (n < 0.05) return "<0.1%"
  if (n > 99.95) return "100%"
  return n.toFixed(1) + "%"
}

function shareText(part, whole) {
  const p = Number(part) || 0
  const w = Number(whole) || 0
  if (p <= 0 || w <= 0) return "0%"
  const v = (p / w) * 100
  if (v < 0.05) return "<0.1%"
  if (v > 99.95) return "100%"
  return v.toFixed(1) + "%"
}

function limitStatus(meter) {
  if (meter.limited) return "Limit reached"
  if (meter.percent >= 90) return "Almost at limit"
  if (meter.percent >= 70) return "Approaching limit"
  return "Active"
}

function parseServerInfo(res) {
  if (!res || !res.json || typeof res.json !== "object") return null
  const payload = res.json.data && typeof res.json.data === "object" ? res.json.data : res.json
  const go = payload.go
  if (!go || typeof go !== "object") return null
  const meters = {}
  for (let i = 0; i < WINDOWS.length; i++) {
    const raw = go[WINDOWS[i].key]
    if (!raw || typeof raw !== "object" || typeof raw.percent !== "number" || !Number.isFinite(raw.percent)) return null
    meters[WINDOWS[i].key] = {
      percent: clampPercent(raw.percent),
      limited: raw.limited === true || raw.status === "rate-limited",
      resetsAt: typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt) ? raw.resetsAt : 0,
    }
  }
  const ws = payload.workspace && typeof payload.workspace === "object" ? payload.workspace : {}
  return {
    meters,
    workspace: typeof ws.name === "string" ? ws.name : "",
    usageUrl: typeof ws.usageURL === "string" ? ws.usageURL : "",
  }
}

function parseGoPayload(json) {
  if (!json || typeof json !== "object") return null
  const usage = json.usage && typeof json.usage === "object" ? json.usage : json
  const meters = {}
  for (let i = 0; i < WINDOWS.length; i++) {
    const raw = usage[WINDOWS[i].key]
    if (!raw || typeof raw !== "object" || typeof raw.percent !== "number" || !Number.isFinite(raw.percent)) return null
    let resetsAt = 0
    if (typeof raw.resetsAt === "number") resetsAt = raw.resetsAt
    else if (typeof raw.resetsAt === "string") resetsAt = Date.parse(raw.resetsAt)
    if (!Number.isFinite(resetsAt)) resetsAt = 0
    meters[WINDOWS[i].key] = {
      percent: clampPercent(raw.percent),
      limited: raw.status === "rate-limited" || raw.status === "limited" || raw.limited === true,
      resetsAt,
    }
  }
  return { meters }
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function zeroTypes() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, total: 0 }
}

function finalizeTypes(types) {
  types.total = types.input + types.output + types.cacheRead + types.cacheWrite5m + types.cacheWrite1h
  return types
}

function parseSummary(json) {
  if (!json || typeof json !== "object") return null
  if (!("totalInputTokens" in json) && !("totalOutputTokens" in json) && !("totalRequests" in json)) return null
  const types = zeroTypes()
  types.input = num(json.totalInputTokens)
  types.output = num(json.totalOutputTokens)
  types.cacheRead = num(json.totalCacheReadTokens)
  types.cacheWrite5m = num(json.totalCacheWrite5mTokens)
  types.cacheWrite1h = num(json.totalCacheWrite1hTokens)
  finalizeTypes(types)
  const costMicroCents = num(json.totalCostMicroCents)
  return {
    totalTokens: types.total,
    types: types,
    requests: num(json.totalRequests),
    cost: costMicroCents / 100000000,
    costMicroCents: costMicroCents,
  }
}

function parseGoLimit(json) {
  if (!json || typeof json !== "object") return null
  const access = json.access && typeof json.access === "object" ? json.access : null
  const meters = access && access.meters && typeof access.meters === "object" ? access.meters : null
  const month = meters && meters.month && typeof meters.month === "object" ? meters.month : null
  if (!month) return null
  const limitMicroCents = num(month.limitMicroCents)
  const usedMicroCents = num(month.usedMicroCents)
  if (limitMicroCents <= 0) return null
  const resetsMs = Date.parse(String(month.resetsAt || ""))
  let cycleStartIdx = null
  let cycleEndIdx = null
  if (Number.isFinite(resetsMs)) {
    const d = new Date(resetsMs)
    const months = Math.max(1, Math.round(num(json.billingMonths) || 1))
    const start = new Date(
      Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth() - months,
        d.getUTCDate(),
        d.getUTCHours(),
        d.getUTCMinutes(),
        d.getUTCSeconds(),
        d.getUTCMilliseconds(),
      ),
    )
    cycleStartIdx = Math.floor(start.getTime() / DAY_MS)
    cycleEndIdx = Math.floor(resetsMs / DAY_MS)
  }
  return {
    limitMicroCents: limitMicroCents,
    usedMicroCents: usedMicroCents,
    usedPct: (usedMicroCents / limitMicroCents) * 100,
    cycleStartIdx: cycleStartIdx,
    cycleEndIdx: cycleEndIdx,
  }
}

function parseUsageCsv(text) {
  if (typeof text !== "string" || !text.trim()) return null
  const lines = text.split(/\r?\n/)
  function parseLine(line) {
    const out = []
    let field = ""
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line.charAt(i)
      if (inQuotes) {
        if (ch === '"') {
          if (line.charAt(i + 1) === '"') {
            field += '"'
            i += 1
          } else {
            inQuotes = false
          }
        } else {
          field += ch
        }
      } else if (ch === '"') {
        inQuotes = true
      } else if (ch === ",") {
        out.push(field)
        field = ""
      } else {
        field += ch
      }
    }
    out.push(field)
    return out
  }
  let header = null
  const rows = {}
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    if (!line.trim()) continue
    const cols = parseLine(line)
    if (!header) {
      header = {}
      for (let ci = 0; ci < cols.length; ci++) header[cols[ci].replace(/^\uFEFF/, "").trim()] = ci
      continue
    }
    const day = cols[header.day] || ""
    const idx = dayIndexFromYmd(day)
    if (idx == null) continue
    let rec = rows[idx]
    if (!rec) {
      rec = { types: zeroTypes(), total: 0, requests: 0, costMicroCents: 0 }
      rows[idx] = rec
    }
    rec.types.input += num(cols[header.input_tokens])
    rec.types.output += num(cols[header.output_tokens])
    rec.types.cacheRead += num(cols[header.cache_read_tokens])
    rec.types.cacheWrite5m += num(cols[header.cache_write_5m_tokens])
    rec.types.cacheWrite1h += num(cols[header.cache_write_1h_tokens])
    rec.requests += num(cols[header.requests])
    rec.costMicroCents += num(cols[header.cost_micro_cents])
  }
  if (
    !header ||
    header.day == null ||
    header.input_tokens == null ||
    header.output_tokens == null ||
    header.cache_read_tokens == null ||
    header.cache_write_5m_tokens == null ||
    header.cache_write_1h_tokens == null
  ) {
    return null
  }
  const keys = Object.keys(rows)
  for (let i = 0; i < keys.length; i++) {
    const rec = rows[keys[i]]
    finalizeTypes(rec.types)
    rec.total = rec.types.total
  }
  return rows
}

function buildLimitContext(goJson, exportByDay) {
  const info = parseGoLimit(goJson)
  if (!info) return null
  let cycleCostMicroCents = 0
  if (exportByDay) {
    const keys = Object.keys(exportByDay)
    for (let i = 0; i < keys.length; i++) {
      const idx = Number(keys[i])
      if (info.cycleStartIdx != null && idx < info.cycleStartIdx) continue
      if (info.cycleEndIdx != null && idx > info.cycleEndIdx) continue
      cycleCostMicroCents += num(exportByDay[keys[i]].costMicroCents)
    }
  }
  return {
    limitMicroCents: info.limitMicroCents,
    usedPct: info.usedPct,
    cycleStartIdx: info.cycleStartIdx,
    cycleEndIdx: info.cycleEndIdx,
    cycleCostMicroCents: cycleCostMicroCents,
  }
}

function inLimitCycle(limit, dayIdx) {
  if (!limit || dayIdx == null) return false
  if (limit.cycleStartIdx != null && dayIdx < limit.cycleStartIdx) return false
  if (limit.cycleEndIdx != null && dayIdx > limit.cycleEndIdx) return false
  return true
}

function limitPctForCycleCost(limit, cycleCostMicroCents) {
  if (!limit || !(cycleCostMicroCents > 0) || !(limit.cycleCostMicroCents > 0)) return null
  return (cycleCostMicroCents / limit.cycleCostMicroCents) * limit.usedPct
}

function rangeByKey(key) {
  if (isCustomSig(key)) {
    const parts = key.slice(CUSTOM_PREFIX.length).split(":")
    const fromDay = parseDayInput(parts[0])
    const toDay = parseDayInput(parts[1])
    if (fromDay != null && toDay != null && fromDay <= toDay) {
      return {
        key: key,
        custom: true,
        label: spanTitle(fromDay, toDay),
        word: "custom range",
        days: Math.round((toDay - fromDay) / DAY_MS) + 1,
        fromDay: fromDay,
        toDay: toDay,
      }
    }
  }
  for (let i = 0; i < RANGES.length; i++) {
    if (RANGES[i].key === key && !RANGES[i].custom) {
      const r = RANGES[i]
      let word = "all time"
      if (r.key === "today") word = "today"
      else if (r.key === "7d") word = "7d"
      else if (r.key === "30d") word = "30d"
      return { key: r.key, custom: false, label: r.label, word: word, days: r.days, fromDay: null, toDay: null }
    }
  }
  return { key: "7d", custom: false, label: "7d", word: "7d", days: 7, fromDay: null, toDay: null }
}

function rangeLabel(key) {
  return rangeByKey(key).label
}

function rangeWord(key) {
  return rangeByKey(key).word
}

function shortError(e) {
  const msg = e && e.message ? String(e.message) : String(e)
  return msg.length > 150 ? msg.slice(0, 147) + "..." : msg
}

function startOfDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(dayStart, delta) {
  const d = new Date(dayStart)
  d.setDate(d.getDate() + delta)
  return d.getTime()
}

function utcDateForIndex(idx) {
  return new Date(idx * DAY_MS)
}

function utcDayAxis(idx) {
  const d = utcDateForIndex(idx)
  return MONTHS[d.getUTCMonth()] + " " + d.getUTCDate()
}

function utcDayTitle(idx) {
  const d = utcDateForIndex(idx)
  return WEEKDAYS[d.getUTCDay()] + ", " + MONTHS[d.getUTCMonth()] + " " + d.getUTCDate()
}

function utcSpanTitle(fromIdx, toIdx) {
  const a = utcDateForIndex(fromIdx)
  const b = utcDateForIndex(toIdx)
  if (fromIdx === toIdx) return MONTHS[a.getUTCMonth()] + " " + a.getUTCDate()
  if (a.getUTCFullYear() === b.getUTCFullYear()) {
    if (a.getUTCMonth() === b.getUTCMonth()) return MONTHS[a.getUTCMonth()] + " " + a.getUTCDate() + "-" + b.getUTCDate()
    return MONTHS[a.getUTCMonth()] + " " + a.getUTCDate() + " - " + MONTHS[b.getUTCMonth()] + " " + b.getUTCDate()
  }
  return (
    MONTHS[a.getUTCMonth()] + " " + a.getUTCDate() + ", " + a.getUTCFullYear() +
    " - " + MONTHS[b.getUTCMonth()] + " " + b.getUTCDate() + ", " + b.getUTCFullYear()
  )
}

function dayIndexFromYmd(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || "").trim())
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isFinite(ms) ? Math.floor(ms / DAY_MS) : null
}

function isCustomSig(key) {
  return typeof key === "string" && key.indexOf(CUSTOM_PREFIX) === 0
}

function customSigFor(fromDay, toDay) {
  return CUSTOM_PREFIX + formatDayInput(fromDay) + ":" + formatDayInput(toDay)
}

function parseDayInput(text) {
  if (typeof text !== "string") return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const dt = new Date(y, mo - 1, d, 0, 0, 0, 0)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt.getTime()
}

function formatDayInput(ms) {
  const d = new Date(ms)
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
}

function spanTitle(fromMs, toMs) {
  const a = new Date(fromMs)
  const b = new Date(toMs)
  if (a.getTime() === b.getTime()) return MONTHS[a.getMonth()] + " " + a.getDate()
  if (a.getMonth() === b.getMonth()) return MONTHS[a.getMonth()] + " " + a.getDate() + "-" + b.getDate()
  return MONTHS[a.getMonth()] + " " + a.getDate() + " - " + MONTHS[b.getMonth()] + " " + b.getDate()
}

function fallbackSeries(parsed, requestedRange) {
  const range = rangeByKey(requestedRange)
  const label = range.custom ? range.label : requestedRange === "today" ? "Today" : range.label
  return {
    kind: "total",
    total: parsed.totalTokens,
    requests: parsed.requests,
    costMicroCents: parsed.costMicroCents,
    note: null,
    buckets: [
      {
        key: "total",
        axis: label,
        title: requestedRange === "all" ? "All time" : label,
        total: parsed.totalTokens,
        requests: parsed.requests,
        costMicroCents: parsed.costMicroCents,
        types: parsed.types,
        hasTypes: true,
        limitPct: null,
      },
    ],
  }
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const Dialog = ctx.GetService("Dialog")
  const System = ctx.GetService("System")
  let App = null
  let Http = null
  let Process = null
  let Composer = null
  try {
    App = ctx.GetService("App")
  } catch (e) {
    App = null
  }
  try {
    Http = ctx.GetService("Http")
  } catch (e) {
    Http = null
  }
  try {
    Process = ctx.GetService("Process")
  } catch (e) {
    Process = null
  }
  try {
    Composer = ctx.GetService("Composer")
  } catch (e) {
    Composer = null
  }

  const changed = ctx.CreateSignal()
  const tick = ctx.CreateSignal()
  const selected = Store.Value("selected-window", "rolling")
  const statsRange = Store.Value("stats-range", "7d")
  const activeTab = Store.Value("active-tab", "limits")
  const customFromStore = Store.Value("stats-custom-from", formatDayInput(addDays(startOfDay(Date.now()), -(CUSTOM_DEFAULT_DAYS - 1))))
  const customToStore = Store.Value("stats-custom-to", formatDayInput(startOfDay(Date.now())))

  let apiInfo = null
  let apiStatus = "loading"
  let apiError = null
  let loading = false
  let disposed = false
  let cachedKey = null
  let cachedKeyAt = 0
  let lastAttempt = 0

  let tokenInfo = null
  let tokenStatus = "idle"
  let tokenError = null
  let tokenLoading = false
  let tokenQueued = false
  let tokenLastAttempt = 0
  let customError = null

  function customSpec() {
    const todayStart = startOfDay(Date.now())
    let fromDay = parseDayInput(String(customFromStore.Get() || ""))
    let toDay = parseDayInput(String(customToStore.Get() || ""))
    if (toDay == null) toDay = todayStart
    if (fromDay == null) fromDay = addDays(todayStart, -(CUSTOM_DEFAULT_DAYS - 1))
    if (toDay > todayStart) toDay = todayStart
    if (fromDay > toDay) fromDay = addDays(toDay, -(CUSTOM_DEFAULT_DAYS - 1))
    return { fromDay: startOfDay(fromDay), toDay: startOfDay(toDay) }
  }

  function currentCustomSig() {
    const c = customSpec()
    return customSigFor(c.fromDay, c.toDay)
  }

  function validateCustomDates(fromText, toText) {
    const fromDay = parseDayInput(fromText)
    const toDay = parseDayInput(toText)
    if (fromDay == null || toDay == null) return { ok: false, error: "Enter both dates as YYYY-MM-DD." }
    if (fromDay > toDay) return { ok: false, error: "The start date must be on or before the end date." }
    if (toDay > startOfDay(Date.now())) return { ok: false, error: "The end date cannot be in the future." }
    return { ok: true, fromDay: fromDay, toDay: toDay }
  }

  const customFromEditor = ctx.CreateEditor(formatDayInput(customSpec().fromDay))
  const customToEditor = ctx.CreateEditor(formatDayInput(customSpec().toDay))

  function setCustomEditorText(editor, text) {
    try {
      if (editor.Text() !== text) editor.SetText(text)
    } catch (e) {}
  }

  setCustomEditorText(customFromEditor, formatDayInput(customSpec().fromDay))
  setCustomEditorText(customToEditor, formatDayInput(customSpec().toDay))

  function limitsPath() {
    let path = LIMITS_PATH
    try {
      if (Composer && typeof Composer.Directory === "function") {
        const directory = Composer.Directory()
        if (directory) path += "?location%5Bdirectory%5D=" + Server.EncodeUri(String(directory))
      }
    } catch (e) {}
    return path
  }

  function selectedKey() {
    let key = "rolling"
    try {
      key = String(selected.Get() || "rolling")
    } catch (e) {}
    for (let i = 0; i < WINDOWS.length; i++) if (WINDOWS[i].key === key) return key
    return "rolling"
  }

  function rangeKey() {
    let key = "7d"
    try {
      key = String(statsRange.Get() || "7d")
    } catch (e) {}
    if (key === "custom") return currentCustomSig()
    for (let i = 0; i < RANGES.length; i++) {
      if (!RANGES[i].custom && RANGES[i].key === key) return key
    }
    return "7d"
  }

  function tabKey() {
    let key = "limits"
    try {
      key = String(activeTab.Get() || "limits")
    } catch (e) {}
    return key === "tokens" ? "tokens" : "limits"
  }

  function dialogIdFor(tab) {
    return tab === "tokens" ? "tokens" : "limits"
  }

  function selectWindow(key) {
    try {
      selected.Set(key)
    } catch (e) {}
    changed.Fire()
  }

  function setTab(key) {
    const next = key === "tokens" ? "tokens" : "limits"
    const prev = tabKey()
    try {
      activeTab.Set(next)
    } catch (e) {}
    changed.Fire()
    if (next !== prev) {
      try {
        Dialog.Open(dialogIdFor(next))
      } catch (e) {}
    }
    if (next === "tokens" && !tokenLoading) {
      if (!tokenInfo || tokenInfo.rangeKey !== rangeKey() || Date.now() - tokenLastAttempt > 15000) requestTokenStats()
    }
  }

  async function readKey(force) {
    const now = Date.now()
    if (!force && cachedKey && now - cachedKeyAt < KEY_TTL_MS) return cachedKey
    if (!App || !Process) return null
    let cli = null
    try {
      cli = App.CliCommand()
    } catch (e) {
      cli = null
    }
    if (!cli || !cli.program) return null
    const args = Array.isArray(cli.args) ? cli.args.slice() : []
    args.push("auth", "export")
    let out = null
    try {
      out = await Process.RunAsync({ program: cli.program, args, timeout: 15 })
    } catch (e) {
      out = null
    }
    if (!out || !out.ok || !out.stdout) return null
    let list = null
    try {
      list = JSON.parse(out.stdout)
    } catch (e) {
      list = null
    }
    if (!Array.isArray(list)) return null
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if (!item || item.integrationID !== "opencode-go" || item.active === false) continue
      let val = item.value
      if (typeof val === "string") {
        try {
          val = JSON.parse(val)
        } catch (e) {}
      }
      let key = null
      if (val && typeof val === "object") {
        const cand = val.key || val.access || val.token
        if (typeof cand === "string" && cand) key = cand
      } else if (typeof val === "string" && val) {
        key = val
      }
      if (key) {
        cachedKey = key
        cachedKeyAt = Date.now()
        return key
      }
    }
    return null
  }

  async function loadUsage() {
    if (loading || disposed) return
    loading = true
    lastAttempt = Date.now()
    if (!apiInfo) apiStatus = "loading"
    changed.Fire()

    let key = null
    try {
      key = await readKey(false)
    } catch (e) {
      key = null
    }
    if (disposed) {
      loading = false
      return
    }
    if (!key) {
      loading = false
      apiInfo = null
      apiStatus = "no-key"
      apiError = 'No OpenCode Go credential found. Sign in to OpenCode Go or run "opencode auth login", then press Refresh.'
      changed.Fire()
      return
    }
    if (!Http) {
      loading = false
      apiStatus = "error"
      apiError = "The network service is unavailable in this app build"
      changed.Fire()
      return
    }
    let res = null
    try {
      res = await Http.FetchAsync({
        url: USAGE_API_URL,
        method: "GET",
        headers: { Authorization: "Bearer " + key, Accept: "application/json" },
        timeout: 20,
      })
    } catch (e) {
      res = null
    }
    if (disposed) {
      loading = false
      return
    }
    if (res && res.ok) {
      const info = parseGoPayload(res.json)
      if (info) {
        apiInfo = info
        apiStatus = "ready"
        apiError = null
        loading = false
        changed.Fire()
        return
      }
      apiStatus = "error"
      apiError = "Unexpected response from the OpenCode Go usage endpoint"
    } else {
      if (res && (res.status === 401 || res.status === 403)) {
        cachedKey = null
        cachedKeyAt = 0
      }
      apiStatus = "error"
      const msg = res && res.error ? res.error : res ? "HTTP " + res.status : "No response"
      apiError = "Could not load OpenCode Go usage (" + msg + ")"
    }
    loading = false
    changed.Fire()
  }

  function consoleQueryPlan(requestedRange, now) {
    const range = rangeByKey(requestedRange)
    const utcTodayIdx = Math.floor(now / DAY_MS)
    if (range.custom) {
      const from = formatDayInput(range.fromDay)
      const to = formatDayInput(range.toDay)
      const q = "range=all&from=" + from + "&to=" + to
      return {
        range: range,
        mode: "day",
        summary: q,
        series: q + "&bucket=day",
        startIdx: dayIndexFromYmd(from),
        endIdx: dayIndexFromYmd(to),
        utcTodayIdx: utcTodayIdx,
      }
    }
    if (range.key === "today") {
      const since = encodeURIComponent(new Date(startOfDay(now)).toISOString())
      const q = "range=24h&since=" + since
      return {
        range: range,
        mode: "hour",
        summary: q,
        series: q + "&bucket=hour",
        startIdx: null,
        endIdx: utcTodayIdx,
        utcTodayIdx: utcTodayIdx,
      }
    }
    if (range.key === "7d") {
      return {
        range: range,
        mode: "day",
        summary: "range=7d",
        series: "range=7d&bucket=day",
        startIdx: utcTodayIdx - 6,
        endIdx: utcTodayIdx,
        utcTodayIdx: utcTodayIdx,
      }
    }
    if (range.key === "30d") {
      return {
        range: range,
        mode: "day",
        summary: "range=30d",
        series: "range=30d&bucket=day",
        startIdx: utcTodayIdx - 29,
        endIdx: utcTodayIdx,
        utcTodayIdx: utcTodayIdx,
      }
    }
    return {
      range: range,
      mode: "day",
      summary: "range=all",
      series: "range=all&bucket=day",
      startIdx: null,
      endIdx: utcTodayIdx,
      utcTodayIdx: utcTodayIdx,
    }
  }

  async function fetchConsole(path, key, accept) {
    if (!Http) throw new Error("The network service is unavailable in this app build")
    let res = null
    try {
      res = await Http.FetchAsync({
        url: CONSOLE_API_URL + path,
        method: "GET",
        headers: { Authorization: "Bearer " + key, Accept: accept },
        timeout: 20,
      })
    } catch (e) {
      res = null
    }
    if (!res) throw new Error("No response from the OpenCode Console API")
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        cachedKey = null
        cachedKeyAt = 0
      }
      const msg = res.error ? String(res.error) : "HTTP " + res.status
      throw new Error("OpenCode Console API error (" + msg + ")")
    }
    return res
  }

  async function fetchConsoleJson(path, key) {
    const res = await fetchConsole(path, key, "application/json")
    let json = res.json
    if ((!json || typeof json !== "object") && typeof res.text === "string") {
      try {
        json = JSON.parse(res.text)
      } catch (e) {
        json = null
      }
    }
    if (!json || typeof json !== "object") throw new Error("Unexpected response from the OpenCode Console API")
    return json
  }

  async function fetchConsoleText(path, key, accept) {
    const res = await fetchConsole(path, key, accept || "text/plain")
    if (typeof res.text !== "string") throw new Error("Empty response from the OpenCode Console API")
    return res.text
  }

  function extractCostRecords(json) {
    let list = json
    if (json && !Array.isArray(json) && typeof json === "object") {
      if (Array.isArray(json.data)) list = json.data
      else if (Array.isArray(json.items)) list = json.items
      else if (Array.isArray(json.buckets)) list = json.buckets
    }
    if (!Array.isArray(list)) return null
    const out = []
    for (let i = 0; i < list.length; i++) {
      const raw = list[i]
      if (!raw || typeof raw !== "object" || typeof raw.date !== "string") continue
      const ms = Date.parse(raw.date)
      if (!Number.isFinite(ms)) continue
      out.push({
        ms: ms,
        idx: Math.floor(ms / DAY_MS),
        total: num(raw.totalTokens),
        requests: num(raw.totalRequests),
        costMicroCents: num(raw.totalCostMicroCents),
      })
    }
    return out
  }

  function buildHourlySeries(records, limit, dayIdx) {
    const buckets = []
    for (let h = 0; h < 24; h++) {
      buckets.push({
        key: "h-" + h,
        axis: pad2(h),
        title: pad2(h) + ":00-" + pad2((h + 1) % 24) + ":00",
        total: 0,
        requests: 0,
        costMicroCents: 0,
        types: null,
        hasTypes: false,
        limitPct: null,
      })
    }
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      const hour = new Date(rec.ms).getHours()
      if (hour < 0 || hour > 23) continue
      const b = buckets[hour]
      b.total += rec.total
      b.requests += rec.requests
      b.costMicroCents += rec.costMicroCents
    }
    let total = 0
    let requests = 0
    let costMicroCents = 0
    for (let i = 0; i < buckets.length; i++) {
      total += buckets[i].total
      requests += buckets[i].requests
      costMicroCents += buckets[i].costMicroCents
      buckets[i].limitPct = inLimitCycle(limit, dayIdx)
        ? limitPctForCycleCost(limit, buckets[i].costMicroCents)
        : null
    }
    return {
      kind: "hour",
      buckets: buckets,
      total: total,
      requests: requests,
      costMicroCents: costMicroCents,
      note: null,
    }
  }

  function buildDailySeries(plan, records, exportByDay, limit) {
    const byDay = {}
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      let acc = byDay[rec.idx]
      if (!acc) {
        acc = { total: 0, requests: 0, costMicroCents: 0 }
        byDay[rec.idx] = acc
      }
      acc.total += rec.total
      acc.requests += rec.requests
      acc.costMicroCents += rec.costMicroCents
    }
    const endIdx = plan.endIdx
    let startIdx = plan.startIdx
    if (startIdx == null) {
      const keys = Object.keys(byDay)
        .map(Number)
        .sort(function (a, b) {
          return a - b
        })
      startIdx = keys.length ? keys[0] : endIdx
    }
    if (startIdx > endIdx) startIdx = endIdx
    const totalDays = endIdx - startIdx + 1
    let step = 1
    if (totalDays > 60) step = 7
    if (totalDays > 180) step = 30
    if (totalDays > 1800) step = Math.ceil(totalDays / 60)
    const spans = []
    for (let s = 0; s < totalDays; s += step) spans.push({ s: s, e: Math.min(totalDays, s + step) })
    const buckets = []
    for (let i = spans.length - 1; i >= 0; i--) {
      const span = spans[i]
      const latestIdx = endIdx - span.s
      const earliestIdx = endIdx - (span.e - 1)
      let total = 0
      let requests = 0
      let costMicroCents = 0
      let cycleCostMicroCents = 0
      const types = zeroTypes()
      let typed = false
      for (let d = earliestIdx; d <= latestIdx; d++) {
        const acc = byDay[d]
        if (acc) {
          total += acc.total
          requests += acc.requests
          costMicroCents += acc.costMicroCents
          if (inLimitCycle(limit, d)) cycleCostMicroCents += acc.costMicroCents
        }
        const exp = exportByDay ? exportByDay[d] : null
        if (exp) {
          typed = true
          for (let ti = 0; ti < TOKEN_TYPES.length; ti++) {
            const tk = TOKEN_TYPES[ti].key
            types[tk] += num(exp.types[tk])
          }
        }
      }
      if (!typed && total <= 0 && costMicroCents <= 0) typed = true
      if (typed) finalizeTypes(types)
      let axis = ""
      let title = ""
      if (step === 1) {
        axis = utcDayAxis(latestIdx)
        title = utcDayTitle(latestIdx)
      } else {
        axis = utcDayAxis(earliestIdx)
        title = utcSpanTitle(earliestIdx, latestIdx)
      }
      buckets.push({
        key: "d-" + earliestIdx,
        axis: axis,
        title: title,
        total: total,
        requests: requests,
        costMicroCents: costMicroCents,
        types: typed ? types : null,
        hasTypes: typed,
        limitPct: limitPctForCycleCost(limit, cycleCostMicroCents),
      })
    }
    let total = 0
    let requests = 0
    let costMicroCents = 0
    for (let i = 0; i < buckets.length; i++) {
      total += buckets[i].total
      requests += buckets[i].requests
      costMicroCents += buckets[i].costMicroCents
    }
    return {
      kind: step === 1 ? "day" : step === 7 ? "week" : "month",
      buckets: buckets,
      total: total,
      requests: requests,
      costMicroCents: costMicroCents,
      note: null,
    }
  }

  function buildSeries(plan, records, exportByDay, limit) {
    if (!records) return null
    if (plan.mode === "hour") return buildHourlySeries(records, limit, plan.utcTodayIdx)
    return buildDailySeries(plan, records, exportByDay, limit)
  }

  async function loadTokenStats() {
    if (tokenLoading || disposed) return
    tokenLoading = true
    tokenQueued = false
    tokenLastAttempt = Date.now()
    const requestedRange = rangeKey()
    const now = Date.now()
    if (!tokenInfo || tokenInfo.rangeKey !== requestedRange) tokenStatus = "loading"
    changed.Fire()

    let parsed = null
    let series = null
    let errorMsg = null
    try {
      const key = await readKey(false)
      if (!key) {
        throw new Error(
          'No OpenCode Go credential found. Sign in to OpenCode Go or run "opencode auth login", then press Refresh.',
        )
      }
      const plan = consoleQueryPlan(requestedRange, now)
      const results = await Promise.all([
        fetchConsoleJson("/usage/summary?" + plan.summary, key),
        fetchConsoleJson("/usage/cost-by-day?" + plan.series, key).catch(function () {
          return null
        }),
        fetchConsoleJson("/go/status", key).catch(function () {
          return null
        }),
        fetchConsoleText("/v2/usage/export?range=90d", key, "text/csv").catch(function () {
          return null
        }),
      ])
      parsed = parseSummary(results[0])
      if (!parsed) throw new Error("Unexpected response from the OpenCode Console API")
      const records = results[1] == null ? null : extractCostRecords(results[1])
      const exportByDay = results[3] == null ? null : parseUsageCsv(results[3])
      const limit = buildLimitContext(results[2], exportByDay)
      series = records ? buildSeries(plan, records, exportByDay, limit) : null
      if (series && parsed.totalTokens > 0 && series.total <= 0) series = null
      if (!series) {
        series = fallbackSeries(parsed, requestedRange)
        series.note = "Detailed activity unavailable - showing the period total."
      }
    } catch (e) {
      errorMsg = shortError(e)
    }
    if (disposed) {
      tokenLoading = false
      return
    }
    tokenLoading = false
    if (parsed) {
      tokenInfo = Object.assign({}, parsed, {
        rangeKey: requestedRange,
        series: series || fallbackSeries(parsed, requestedRange),
      })
      tokenStatus = "ready"
      tokenError = null
    } else {
      tokenStatus = "error"
      tokenError = errorMsg || "Could not load token usage"
    }
    changed.Fire()
    if (tokenQueued) {
      tokenQueued = false
      task.spawn(loadTokenStats)
    }
  }

  function requestTokenStats() {
    if (disposed) return
    if (tokenLoading) {
      tokenQueued = true
      return
    }
    task.spawn(loadTokenStats)
  }

  function refreshUsage(forceKey) {
    if (forceKey) {
      cachedKey = null
      cachedKeyAt = 0
    }
    if (disposed) return
    if (!loading) task.spawn(loadUsage)
  }

  function refreshAll(forceKey) {
    if (forceKey) {
      cachedKey = null
      cachedKeyAt = 0
    }
    if (disposed) return
    if (!loading) task.spawn(loadUsage)
    requestTokenStats()
  }

  function refreshFromFooter(forceKey) {
    if (tabKey() === "tokens") refreshAll(forceKey)
    else refreshUsage(forceKey)
  }

  const tickTimer = setInterval(() => {
    tick.Fire()
  }, TICK_MS)
  const refreshTimer = setInterval(() => {
    refreshUsage(false)
  }, REFRESH_MS)
  ctx.Disposing.Connect(() => {
    disposed = true
    clearInterval(tickTimer)
    clearInterval(refreshTimer)
  })

  function openDetails() {
    try {
      Dialog.Open(dialogIdFor(tabKey()))
    } catch (e) {}
    if (!loading && Date.now() - lastAttempt > 5000) refreshUsage(false)
    if (tabKey() === "tokens" && !tokenLoading) {
      if (!tokenInfo || tokenInfo.rangeKey !== rangeKey() || Date.now() - tokenLastAttempt > 15000) requestTokenStats()
    }
  }

  function commitRange(storeKey, sig) {
    try {
      statsRange.Set(storeKey)
    } catch (e) {}
    if (!tokenInfo || tokenInfo.rangeKey !== sig) tokenStatus = "loading"
    changed.Fire()
    requestTokenStats()
  }

  function setRange(key) {
    if (key === "custom") {
      const check = validateCustomDates(customFromEditor.Text(), customToEditor.Text())
      customError = null
      if (check.ok) {
        const fromText = formatDayInput(check.fromDay)
        const toText = formatDayInput(check.toDay)
        setCustomEditorText(customFromEditor, fromText)
        setCustomEditorText(customToEditor, toText)
        try {
          customFromStore.Set(fromText)
          customToStore.Set(toText)
        } catch (e) {}
        commitRange("custom", customSigFor(check.fromDay, check.toDay))
      } else {
        const c = customSpec()
        setCustomEditorText(customFromEditor, formatDayInput(c.fromDay))
        setCustomEditorText(customToEditor, formatDayInput(c.toDay))
        commitRange("custom", customSigFor(c.fromDay, c.toDay))
      }
      return
    }
    customError = null
    commitRange(key, key)
  }

  function applyCustomFilter() {
    const check = validateCustomDates(customFromEditor.Text(), customToEditor.Text())
    if (!check.ok) {
      customError = check.error
      changed.Fire()
      return
    }
    customError = null
    const fromText = formatDayInput(check.fromDay)
    const toText = formatDayInput(check.toDay)
    setCustomEditorText(customFromEditor, fromText)
    setCustomEditorText(customToEditor, toText)
    try {
      customFromStore.Set(fromText)
      customToStore.Set(toText)
    } catch (e) {}
    commitRange("custom", customSigFor(check.fromDay, check.toDay))
  }

  ctx.AddCommand({
    id: "open",
    title: "Open Go usage",
    description: "View OpenCode Go limits, token usage and activity",
    order: 640,
    slash: { name: "gousage" },
    run: openDetails,
  })

  function ringWithLabel(meter, size, stroke, label, fontSize, key) {
    return ui.box({ key: key, w: size, h: size }, [
      ui.progressCircle({
        key: key + "-arc",
        pin: { left: 0, top: 0 },
        percentage: meter ? meter.percent : 0,
        size: size,
        strokeWidth: stroke,
        track: "surface-3",
        progress: "text-strong",
      }),
      ui.box({ key: key + "-center", pin: { left: 0, top: 0 }, w: size, h: size, center: true }, [
        ui.text(label, { key: key + "-text", size: fontSize, color: "text-strong", mono: true, weight: "semibold" }),
      ]),
    ])
  }

  function resolveInfo(serverInfo) {
    if (apiInfo) {
      return {
        meters: apiInfo.meters,
        workspace: serverInfo && serverInfo.workspace ? serverInfo.workspace : "",
        usageUrl: serverInfo && serverInfo.usageUrl ? serverInfo.usageUrl : "",
      }
    }
    return serverInfo
  }

  function tooltipContent(info, now) {
    const rows = []
    if (!info) {
      const message =
        apiStatus === "loading" ? "Loading usage..." : apiError || "OpenCode Go usage is unavailable"
      rows.push(ui.text(message, { key: "usage-tip-msg", size: 11, color: "text-weak", wrap: true }))
    } else {
      for (let i = 0; i < WINDOWS.length; i++) {
        const w = WINDOWS[i]
        const m = info.meters[w.key]
        rows.push(
          ui.row({ key: "usage-tip-" + w.key, align: "center", gap: 6 }, [
            ui.box({ key: "usage-tip-dot-" + w.key, w: 6, h: 6, radius: 3, fill: "text-strong" }),
            ui.text(w.title, { key: "usage-tip-title-" + w.key, size: 11, color: "text-base" }),
            ui.text(percentText(m), { key: "usage-tip-pct-" + w.key, size: 11, color: "text-strong", mono: true, weight: "semibold" }),
            ui.text("resets in " + remainingText(m.resetsAt, now), { key: "usage-tip-reset-" + w.key, size: 11, color: "text-weak", mono: true }),
          ]),
        )
      }
    }
    rows.push(ui.text("Click for details", { key: "usage-tip-hint", size: 11, color: "text-weak" }))
    return ui.col({ key: "usage-tip", gap: 4, pr: 4 }, rows)
  }

  function pillRing(meter, key) {
    return ui.progressCircle({
      key: key,
      percentage: meter ? clampPercent(meter.percent) : 0,
      size: 16,
      strokeWidth: 1.5,
      track: "surface-3",
      progress: "text-strong",
    })
  }

  function buildPill(view, info, res, now) {
    const items = []
    for (let i = 0; i < WINDOWS.length; i++) {
      const w = WINDOWS[i]
      const m = info ? info.meters[w.key] : null
      items.push(
        ui.row({ key: "usage-pill-" + w.key, align: "center", gap: 3 }, [
          pillRing(m, "usage-ring-" + w.key),
          ui.text(w.short, { key: "usage-pill-label-" + w.key, size: 10, color: "text-weak", weight: "medium" }),
          ui.text(m ? percentText(m) : "...", {
            key: "usage-ring-" + w.key + "-text",
            size: 10,
            color: "text-strong",
            mono: true,
            weight: "semibold",
          }),
        ]),
      )
    }
    let label = "Open usage details"
    if (info) {
      label += ": " + WINDOWS.map(function (w) { return w.short + " " + percentText(info.meters[w.key]) }).join(", ")
    }
    const trigger = ui.row(
      {
        key: "usage-pill",
        align: "center",
        gap: 8,
        px: 6,
        h: 22,
        radius: 11,
        hover: "surface-hover",
        press: "surface-press",
        cursor: "pointer",
        role: "button",
        label: label,
        onPress: view.Handler(openDetails),
      },
      [ui.text("GO", { key: "usage-pill-go", size: 10, color: "text-weak", mono: true, weight: "semibold" }), ...items],
    )
    return ui.row({ key: "usage-bar", w: "full", justify: "end", align: "center", pt: 0, pb: 8, pr: 14 }, [
      ui.tooltip({ key: "usage-pill-tip-wrap", side: "top", align: "end" }, [trigger, tooltipContent(info, now)]),
    ])
  }

  ctx.AddSlot({
    id: "usage-pill",
    at: "window.bottom",
    order: 10,
    render: (view) => {
      const res = Server.Resource(limitsPath(), tick.Version())
      const now = Date.now()
      const version =
        "p9:" +
        changed.Version() +
        ":" +
        tick.Version() +
        ":" +
        Math.floor(now / 60000) +
        ":" +
        res.generation +
        ":" +
        res.status
      return view.Memo("usage-pill", version, () => {
        const serverInfo = parseServerInfo(res)
        return buildPill(view, resolveInfo(serverInfo), res, now)
      })
    },
  })

  function card(style, children) {
    const props = Object.assign(
      {
        w: "full",
        gap: 12,
        pad: 16,
        pr: 20,
        radius: 12,
        fill: "surface-1",
        border: "border-weak",
      },
      style,
    )
    return ui.col(props, children)
  }

  function loadingCard(key, text, minH) {
    return card({ key: key, minH: minH || 180, center: true, gap: 10, pr: 16 }, [
      ui.loader({ key: key + "-loader" }),
      ui.text(text, { key: key + "-text", size: 11, color: "text-weak" }),
    ])
  }

  function errorCard(view, key, title, body, actionText, onAction) {
    return card({ key: key, minH: 180, center: true, gap: 9, align: "center", pr: 16 }, [
      ui.text(title, { key: key + "-title", size: 13, color: "text-strong", weight: "semibold" }),
      ui.text(body || "Unknown error", { key: key + "-body", size: 11, color: "text-weak", wrap: true, maxW: 380, align: "center" }),
      ui.button({
        key: key + "-action",
        text: actionText,
        variant: "neutral",
        size: "small",
        onPress: view.Handler(onAction),
      }),
    ])
  }

  function tabButton(view, tab, isActive) {
    return ui.frame(
      {
        key: "usage-tab-" + tab.key,
        direction: "row",
        align: "center",
        justify: "center",
        px: 16,
        h: 28,
        radius: 8,
        fill: isActive ? "surface-3" : undefined,
        hover: isActive ? undefined : "surface-hover",
        border: isActive ? "border-weak" : undefined,
        cursor: "pointer",
        role: "tab",
        selected: isActive,
        label: tab.label + " tab",
        onPress: view.Handler(() => setTab(tab.key)),
      },
      [ui.text(tab.label, { key: "usage-tab-label-" + tab.key, size: 12, color: isActive ? "text-strong" : "text-weak", weight: isActive ? "semibold" : "medium" })],
    )
  }

  function tabBar(view, active) {
    const tabs = []
    for (let i = 0; i < TABS.length; i++) tabs.push(tabButton(view, TABS[i], TABS[i].key === active))
    return ui.row({ key: "usage-tabs", align: "center", gap: 2, pad: 3, radius: 10, fill: "surface-1", border: "border-weak" }, tabs)
  }

  function windowCard(view, w, meter, isSelected, now) {
    return ui.frame(
      {
        key: "usage-filter-" + w.key,
        direction: "col",
        align: "center",
        gap: 9,
        minW: 0,
        px: 12,
        py: 16,
        radius: 12,
        fill: isSelected ? "surface-selected" : "surface-1",
        border: isSelected ? "border-strong" : "border-weak",
        hover: isSelected ? undefined : "surface-hover",
        cursor: "pointer",
        role: "button",
        selected: isSelected,
        label: "Show " + w.title + " usage",
        onPress: view.Handler(() => selectWindow(w.key)),
      },
      [
        ringWithLabel(meter, 54, 2, percentText(meter), 11, "usage-filter-ring-" + w.key),
        ui.col({ key: "usage-filter-text-" + w.key, gap: 2, align: "center", minW: 0, w: "full" }, [
          ui.text(w.card, { key: "usage-filter-name-" + w.key, size: 12, color: isSelected ? "text-strong" : "text-base", weight: "medium" }),
          ui.text("resets in " + remainingText(meter.resetsAt, now), {
            key: "usage-filter-reset-" + w.key,
            size: 10,
            color: "text-faint",
            mono: true,
            align: "center",
          }),
        ]),
      ],
    )
  }

  function limitsTab(view, info, res, now) {
    if (!info) {
      const children = []
      if (apiStatus === "loading") {
        children.push(loadingCard("usage-limits-loading", "Loading Go limits...", 220))
      } else if (apiStatus === "no-key") {
        children.push(
          errorCard(
            view,
            "usage-limits-empty",
            "OpenCode Go usage is not available",
            apiError || "No OpenCode Go credential found.",
            "Retry",
            () => refreshUsage(true),
          ),
        )
      } else {
        children.push(
          errorCard(
            view,
            "usage-limits-error",
            "Could not load Go limits",
            apiError || (res && res.error) || "Unknown error",
            "Retry",
            () => refreshUsage(true),
          ),
        )
      }
      return ui.col({ key: "usage-tab-limits", w: "full", gap: 12 }, children)
    }

    const activeKey = selectedKey()
    let active = WINDOWS[0]
    for (let i = 0; i < WINDOWS.length; i++) if (WINDOWS[i].key === activeKey) active = WINDOWS[i]
    const cards = []
    for (let i = 0; i < WINDOWS.length; i++) {
      const w = WINDOWS[i]
      cards.push(windowCard(view, w, info.meters[w.key], w.key === activeKey, now))
    }
    const meter = info.meters[activeKey]
    const status = limitStatus(meter)
    const detailChildren = [
      ui.row({ key: "usage-detail-top", w: "full", align: "center", gap: 16 }, [
        ringWithLabel(meter, 72, 3, percentText(meter), 15, "usage-detail-ring"),
        ui.col({ key: "usage-detail-head", gap: 4, grow: 1, minW: 0 }, [
          ui.row({ key: "usage-detail-title-row", w: "full", align: "center", gap: 8 }, [
            ui.text(active.title, { key: "usage-detail-title", size: 14, color: "text-strong", weight: "semibold", grow: 1, minW: 0 }),
            ui.text(status, { key: "usage-detail-status", size: 11, color: "text-weak", shrink: false }),
          ]),
          ui.text("Used " + percentText(meter) + " · Remaining " + remainingPercent(meter) + "%", {
            key: "usage-detail-usage",
            size: 12,
            color: "text-base",
            mono: true,
          }),
          ui.text("Resets in " + remainingText(meter.resetsAt, now) + " · " + resetDate(meter.resetsAt), {
            key: "usage-detail-reset",
            size: 11,
            color: "text-weak",
            mono: true,
          }),
          ui.text(active.share, { key: "usage-detail-share", size: 11, color: "text-faint", wrap: true }),
        ]),
      ]),
    ]
    if (meter.limited) {
      detailChildren.push(
        ui.text("Requests are rate-limited for this window.", {
          key: "usage-detail-limited",
          size: 11,
          color: "text-base",
        }),
      )
    }
    const children = [
      ui.row({ key: "usage-window-cards", cols: 3, gap: 10, w: "full", align: "stretch" }, cards),
      card({ key: "usage-detail", gap: 12, pad: 16, pr: 20 }, detailChildren),
    ]
    if (apiStatus === "error" && apiError) {
      children.push(
        ui.text("Showing last known Go limits. " + apiError, {
          key: "usage-limits-stale",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      )
    }
    return ui.col({ key: "usage-tab-limits", w: "full", gap: 12 }, children)
  }

  function rangeChip(view, r, isActive) {
    return ui.frame(
      {
        key: "usage-range-" + r.key,
        direction: "row",
        align: "center",
        px: 10,
        h: 26,
        radius: 13,
        fill: isActive ? "surface-selected" : "surface-1",
        border: isActive ? "border-strong" : "border-weak",
        hover: isActive ? undefined : "surface-hover",
        cursor: "pointer",
        role: "button",
        selected: isActive,
        label: r.custom ? "Show custom date range token usage" : "Show " + r.label + " token usage",
        onPress: view.Handler(() => setRange(r.key)),
      },
      [ui.text(r.label, { key: "usage-range-label-" + r.key, size: 11, color: isActive ? "text-strong" : "text-weak", weight: isActive ? "semibold" : "medium" })],
    )
  }

  function customEditorRow(view) {
    const rowChildren = [
      ui.text("From", { key: "usage-custom-from-label", size: 10, color: "text-weak" }),
      ui.field({
        key: "usage-custom-from",
        editor: customFromEditor,
        w: 112,
        size: "small",
        placeholder: "YYYY-MM-DD",
        mono: true,
        label: "From date (YYYY-MM-DD)",
        onSubmit: view.Handler(() => applyCustomFilter()),
      }),
      ui.text("To", { key: "usage-custom-to-label", size: 10, color: "text-weak" }),
      ui.field({
        key: "usage-custom-to",
        editor: customToEditor,
        w: 112,
        size: "small",
        placeholder: "YYYY-MM-DD",
        mono: true,
        label: "To date (YYYY-MM-DD)",
        onSubmit: view.Handler(() => applyCustomFilter()),
      }),
      ui.button({
        key: "usage-custom-apply",
        text: "Apply",
        variant: "neutral",
        size: "small",
        onPress: view.Handler(() => applyCustomFilter()),
      }),
    ]
    if (customError) {
      rowChildren.push(
        ui.text(customError, {
          key: "usage-custom-error",
          size: 10,
          color: "text-weak",
        }),
      )
    }
    return ui.col({ key: "usage-custom-filter", w: "full", gap: 0 }, [
      ui.row({ key: "usage-custom-row", w: "full", align: "center", gap: 8, wrap: true, pr: 4 }, rowChildren),
    ])
  }

  function axisFor(series, index) {
    const n = series.buckets.length
    const bucket = series.buckets[index]
    if (!bucket) return ""
    if (series.kind === "hour") return index % 4 === 0 ? bucket.axis : ""
    if (n <= 14) return bucket.axis
    const step = n <= 31 ? Math.ceil(n / 6) : Math.ceil(n / 8)
    return index === 0 || index === n - 1 || index % step === 0 ? bucket.axis : ""
  }

  function barA11y(bucket, series, selectedRange) {
    let text =
      (series.kind === "hour" ? "Today, " : "") +
      bucket.title +
      ", " +
      formatInt(bucket.total) +
      " tokens, " +
      shareText(bucket.total, series.total) +
      " of " +
      rangeWord(selectedRange)
    if (bucket.hasTypes && bucket.types) {
      const parts = []
      for (let i = 0; i < TOKEN_TYPES.length; i++) {
        const t = TOKEN_TYPES[i]
        parts.push(t.label + " " + formatInt(num(bucket.types[t.key])))
      }
      text += ", " + parts.join(", ")
    }
    if (bucket.requests > 0) text += ", " + formatInt(bucket.requests) + " requests"
    if (bucket.limitPct != null) text += ", " + limitPercentText(bucket.limitPct) + " of monthly limit"
    return text
  }

  function barMetricRow(key, label, value) {
    return ui.row({ key: "tt-row-" + key, w: "full", align: "center", gap: 6 }, [
      ui.text(label, { key: "tt-label-" + key, size: 10, color: "text-weak", grow: 1, minW: 0 }),
      ui.text(value, { key: "tt-value-" + key, size: 10, color: "text-base", mono: true, shrink: false }),
    ])
  }

  function barTypeRow(t, bucket) {
    return ui.row({ key: "tt-row-" + t.key, w: "full", align: "center", gap: 6 }, [
      ui.box({ key: "tt-dot-" + t.key, w: 6, h: 6, radius: 3, fill: t.color, shrink: false }),
      ui.text(t.label, { key: "tt-label-" + t.key, size: 10, color: "text-weak", grow: 1, minW: 0 }),
      ui.text(compactNumber(num(bucket.types[t.key])), {
        key: "tt-value-" + t.key,
        size: 10,
        color: "text-base",
        mono: true,
        shrink: false,
      }),
    ])
  }

  function barTooltip(bucket, series, selectedRange) {
    const rows = [
      ui.row({ key: "tt-head", w: "full", align: "center", gap: 10 }, [
        ui.text(bucket.title, { key: "tt-title", size: 11, color: "text-strong", weight: "semibold", grow: 1, minW: 0 }),
        ui.text(shareText(bucket.total, series.total) + " of " + rangeWord(selectedRange), {
          key: "tt-share",
          size: 10,
          color: "text-weak",
          mono: true,
          shrink: false,
        }),
      ]),
      ui.text(compactNumber(bucket.total) + " tokens", { key: "tt-total", size: 12, color: "text-base", mono: true, weight: "semibold" }),
    ]
    if (bucket.hasTypes && bucket.types) {
      for (let i = 0; i < TOKEN_TYPES.length; i++) rows.push(barTypeRow(TOKEN_TYPES[i], bucket))
    } else if (series.kind === "hour") {
      rows.push(ui.text("Token types are shown per day only", { key: "tt-types-note", size: 9, color: "text-faint", wrap: true }))
    } else {
      rows.push(ui.text("Token types unavailable for this period", { key: "tt-types-note", size: 9, color: "text-faint", wrap: true }))
    }
    if (bucket.requests > 0) rows.push(barMetricRow("requests", "Requests", formatInt(bucket.requests)))
    if (bucket.costMicroCents > 0) rows.push(barMetricRow("cost", "Cost", costText(bucket.costMicroCents)))
    if (bucket.limitPct != null) rows.push(barMetricRow("limit", "Monthly limit used", limitPercentText(bucket.limitPct)))
    return ui.col({ key: "usage-bar-tip", gap: 4, minW: 240, pr: 6 }, rows)
  }

  function barStack(bucket, maxTotal) {
    if (!bucket || bucket.total <= 0 || maxTotal <= 0) return null
    const barH = Math.max(5, Math.round((bucket.total / maxTotal) * CHART_H))
    return ui.col({ key: "bar-stack", w: "full", h: barH, gap: 0, clip: true, radius: 2 }, [
      ui.box({ key: "seg-total", w: "full", h: barH, fill: "accent" }),
    ])
  }

  function chartBlock(view, info) {
    const series = info.series || fallbackSeries(info, info.rangeKey)
    const buckets = series.buckets || []
    if (!buckets.length || series.total <= 0) {
      return ui.col({ key: "usage-chart-empty", w: "full", h: CHART_H, center: true }, [
        ui.text("No token usage in this period", { key: "usage-chart-empty-text", size: 11, color: "text-faint" }),
      ])
    }
    let maxTotal = 0
    for (let i = 0; i < buckets.length; i++) if (buckets[i].total > maxTotal) maxTotal = buckets[i].total
    const n = buckets.length
    const colW = Math.max(8, Math.floor((CHART_W - 2 * (n - 1)) / n))
    const bars = []
    for (let i = 0; i < n; i++) {
      const b = buckets[i]
      const stack = barStack(b, maxTotal)
      let align = "center"
      if (n > 2 && i < 2) align = "start"
      else if (n > 2 && i >= n - 2) align = "end"
      const triggerChildren = stack ? [stack] : []
      bars.push(
        ui.tooltip({ key: "usage-bar-tip-" + i, side: "top", align: align, gap: 6 }, [
          ui.col(
            {
              key: "usage-bar-hit-" + i,
              w: colW,
              h: CHART_H,
              justify: "end",
              align: "stretch",
              px: 2,
              pt: 4,
              radius: 4,
              hover: "surface-2",
              role: "img",
              label: barA11y(b, series, info.rangeKey),
            },
            triggerChildren,
          ),
          barTooltip(b, series, info.rangeKey),
        ]),
      )
    }
    const labels = []
    for (let i = 0; i < n; i++) {
      labels.push(
        ui.text(axisFor(series, i) || " ", {
          key: "usage-axis-" + i,
          size: 9,
          color: "text-faint",
          mono: true,
          align: "center",
          w: "full",
        }),
      )
    }
    return ui.col({ key: "usage-chart", w: "full", gap: 6 }, [
      ui.row({ key: "usage-chart-bars", cols: n, gap: 2, w: "full", h: CHART_H, align: "end" }, bars),
      ui.row({ key: "usage-chart-axis", cols: n, gap: 2, w: "full" }, labels),
    ])
  }

  function chartSubtitle(series) {
    if (series.kind === "hour") return "by hour"
    if (series.kind === "day") return "by day"
    if (series.kind === "week") return "by week"
    if (series.kind === "month") return "by month"
    return "summary"
  }

  function typeCell(t, types, total) {
    const count = num(types[t.key])
    return ui.col({ key: "usage-type-" + t.key, gap: 3, minW: 0, pr: 4 }, [
      ui.row({ key: "usage-type-label-row-" + t.key, w: "full", align: "center", gap: 6, minW: 0 }, [
        ui.box({ key: "usage-type-dot-" + t.key, w: 6, h: 6, radius: 3, fill: t.color, shrink: false }),
        ui.text(t.label, { key: "usage-type-label-" + t.key, size: 11, color: "text-weak", truncate: true, minW: 0 }),
      ]),
      ui.text(formatInt(count), {
        key: "usage-type-count-" + t.key,
        size: 13,
        color: "text-strong",
        mono: true,
        weight: "semibold",
      }),
      ui.text(shareText(count, total), {
        key: "usage-type-share-" + t.key,
        size: 10,
        color: "text-faint",
        mono: true,
      }),
    ])
  }

  function typesCard(info) {
    const cells = []
    for (let i = 0; i < TOKEN_TYPES.length; i++) cells.push(typeCell(TOKEN_TYPES[i], info.types, info.totalTokens))
    return card({ key: "usage-types-card", gap: 12 }, [
      ui.row({ key: "usage-types-head", w: "full", align: "center", gap: 8 }, [
        ui.text("By type", { key: "usage-types-title", size: 11, color: "text-weak", weight: "medium", grow: 1 }),
        ui.text(formatInt(info.totalTokens) + " total", {
          key: "usage-types-total",
          size: 10,
          color: "text-faint",
          mono: true,
        }),
      ]),
      ui.row({ key: "usage-types-grid", cols: TOKEN_TYPES.length, gap: 10, w: "full", align: "start" }, cells),
    ])
  }

  function tokenChartCard(view, info) {
    const series = info.series || fallbackSeries(info, info.rangeKey)
    const children = [
      ui.row({ key: "usage-total-row", w: "full", align: "end", gap: 12, pr: 4 }, [
        ui.col({ key: "usage-total-main", gap: 2, grow: 1, minW: 0 }, [
          ui.text("Tokens used · " + rangeLabel(info.rangeKey), {
            key: "usage-total-label",
            size: 11,
            color: "text-weak",
          }),
          ui.text(compactNumber(info.totalTokens), {
            key: "usage-total-compact",
            size: 30,
            color: "text-strong",
            mono: true,
            weight: "semibold",
          }),
        ]),
        ui.col({ key: "usage-total-side", gap: 2, align: "end", shrink: false, pr: 2 }, [
          ui.text(formatInt(info.totalTokens) + " tokens", {
            key: "usage-total-exact",
            size: 11,
            color: "text-base",
            mono: true,
          }),
          ui.text(formatInt(info.requests) + " requests", {
            key: "usage-total-meta",
            size: 10,
            color: "text-faint",
            mono: true,
          }),
        ]),
      ]),
      ui.box({ key: "usage-total-divider", w: "full", h: 1, fill: "border-weak" }),
      ui.row({ key: "usage-chart-head", w: "full", align: "center", gap: 8 }, [
        ui.text("Usage over time", { key: "usage-chart-title", size: 11, color: "text-weak", weight: "medium", grow: 1 }),
        ui.text(chartSubtitle(series), { key: "usage-chart-subtitle", size: 10, color: "text-faint", mono: true }),
      ]),
      chartBlock(view, info),
    ]
    if (series.note) {
      children.push(ui.text(series.note, { key: "usage-chart-note", size: 10, color: "text-faint", wrap: true }))
    }
    return card({ key: "usage-chart-card", gap: 12 }, children)
  }

  function tokensTab(view, info, now) {
    const range = rangeKey()
    const customActive = isCustomSig(range)
    const rangeChips = []
    for (let i = 0; i < RANGES.length; i++) {
      const r = RANGES[i]
      const active = r.custom ? customActive : r.key === range
      rangeChips.push(rangeChip(view, r, active))
    }
    const children = [
      ui.row({ key: "usage-period-row", w: "full", align: "center", gap: 6, wrap: true, pr: 4 }, rangeChips),
    ]
    if (customActive) children.push(customEditorRow(view))
    const matching = info && info.rangeKey === range ? info : null
    if (!matching) {
      if (tokenStatus === "error") {
        children.push(
          errorCard(
            view,
            "usage-tokens-error",
            "Could not load token usage",
            tokenError || "Unknown error",
            "Retry",
            () => requestTokenStats(),
          ),
        )
      } else {
        children.push(loadingCard("usage-tokens-loading", "Loading token usage...", 260))
      }
      return ui.col({ key: "usage-tab-tokens", w: "full", gap: 12 }, children)
    }

    children.push(tokenChartCard(view, matching))
    children.push(typesCard(matching))
    if (matching.cost > 0) {
      children.push(
        ui.text("Cost " + costText(matching.costMicroCents), {
          key: "usage-meta",
          w: "full",
          pr: 8,
          size: 10,
          color: "text-faint",
          mono: true,
        }),
      )
    }
    if (tokenStatus === "error" && tokenError) {
      children.push(
        ui.text("Showing last known token usage. " + tokenError, {
          key: "usage-tokens-stale",
          size: 11,
          color: "text-weak",
          wrap: true,
        }),
      )
    }
    return ui.col({ key: "usage-tab-tokens", w: "full", gap: 12 }, children)
  }

  function footerRow(view, info, tab) {
    const busy = loading || (tab === "tokens" && tokenLoading) || apiStatus === "loading"
    const children = [
      ui.button({
        key: "usage-refresh",
        text: "Refresh",
        variant: "ghost-muted",
        size: "small",
        loading: busy,
        onPress: view.Handler(() => refreshFromFooter(apiStatus === "no-key" || apiStatus === "error")),
      }),
      ui.box({ key: "usage-footer-spacer", grow: 1 }),
    ]
    if (info && info.usageUrl) {
      children.push(
        ui.button({
          key: "usage-open-details",
          text: "View details",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            try {
              System.OpenExternal(info.usageUrl)
            } catch (e) {}
          }),
        }),
      )
    }
    return ui.row({ key: "usage-footer", w: "full", align: "center", gap: 8, px: 20, pt: 6, pb: 16 }, children)
  }

  function buildDialog(view, tab, info, res, now) {
    const compact = tab !== "tokens"
    return ui.col({ key: "usage-dialog", w: "full", h: compact ? undefined : "full", gap: 0 }, [
      ui.dialogHeader({
        title: "Usage",
        description:
          (info && info.workspace ? "OpenCode Go · " + info.workspace : "OpenCode Go") +
          " · limits and token activity",
        closeLabel: "Close",
        wrapTitle: false,
      }),
      ui.col(
        {
          key: "usage-dialog-body",
          w: "full",
          gap: 12,
          px: 20,
          pt: 2,
          pb: 8,
          align: "start",
          grow: compact ? undefined : 1,
          minH: compact ? undefined : 0,
          scrollY: !compact,
        },
        [tabBar(view, tab), tab === "tokens" ? tokensTab(view, tokenInfo, now) : limitsTab(view, info, res, now)],
      ),
      footerRow(view, info, tab),
    ])
  }

  function renderDialog(view, tab) {
    const res = Server.Resource(limitsPath(), tick.Version())
    const now = Date.now()
    const version =
      "d6:" +
      tab +
      ":" +
      changed.Version() +
      ":" +
      tick.Version() +
      ":" +
      Math.floor(now / 60000) +
      ":" +
      selected.Version() +
      ":" +
      statsRange.Version() +
      ":" +
      activeTab.Version() +
      ":" +
      customFromStore.Version() +
      ":" +
      customToStore.Version() +
      ":" +
      res.generation +
      ":" +
      res.status
    return view.Memo("usage-dialog-" + tab, version, () => {
      const serverInfo = parseServerInfo(res)
      return buildDialog(view, tab, resolveInfo(serverInfo), res, now)
    })
  }

  ctx.AddDialog({
    id: "limits",
    title: "Usage",
    size: "normal",
    layer: "standard",
    radius: 12,
    hideScrollbar: true,
    render: (view) => renderDialog(view, "limits"),
  })

  ctx.AddDialog({
    id: "tokens",
    title: "Usage",
    size: "x-large",
    layer: "standard",
    radius: 12,
    hideScrollbar: true,
    render: (view) => renderDialog(view, "tokens"),
  })

  refreshUsage(false)
})
