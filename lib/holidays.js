/**
 * 中国法定节假日 / 调休上班日的获取、缓存、年度刷新与展示数据。
 *
 * 数据源与口径（2026-11 与老板对齐）：
 *  - **唯一可信源是国务院办公厅的公告原文**（gov.cn）。我们抓 HTML、自己解析成日期集合。
 *  - 第三方机器可读版（holiday-cn）只承担一个角色：**告诉我们今年公告的链接在哪**
 *    （它的 `papers` 字段逐条指回同一份 gov.cn 公告）。它的日期整理只在我们解析
 *    gov.cn 失败时兜底使用，并在缓存里标记 `source`，绝不悄悄当成权威数据。
 *  - 两个来源都拿不到 → 保留旧缓存；连旧缓存都没有 → 退回纯周末规则。
 *  - 抓取失败**绝不影响待办功能**。
 *
 * 节日名不依赖网络：元旦/劳动节/国庆节是公历固定日，清明用节气公式，
 * 除夕/端午/中秋用 Node 内置的农历（`Intl` 的 chinese 日历）。春节的"正月初一"
 * 优先取公告里自带的农历标注，因为农历库在月初边界上可能与官方口径差一天
 * （2027 年就是：库给 2/7，公告写 2/5 除夕、2/13 正月初八，即初一 = 2/6）。
 *
 * 展示口径（老板确认）：**每个节日只对应一天**——春节那天显示「除夕」，
 * 国庆显示在 10/1，劳动节显示在 5/1；假期里的其他日子一律显示「休」，
 * 调休上班日显示「班」。
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

const CACHE_VERSION = 2
const RETRY_MS = 60 * 60 * 1000       // 抓取失败后的重试间隔：每小时一次，直到成功
const ANNUAL_CHECK_MINUTE = 5         // 年度检查落在 12 月第一个工作日的 00:05
const TIMEOUT_MS = 20000
const FIRST_WORKDAY_SCAN_DAYS = 10    // 12 月里最多往前找这么多天
const MAX_RANGE_DAYS = 400            // 展示查询一次最多扫多少天，挡住误传的巨大区间
const MAX_YEARS_PER_ENSURE = 3        // 久未使用后一次最多补几个年份，避免一口气发一堆请求

/** gov.cn 对没有 UA 的请求可能直接 403，这里按普通浏览器取。 */
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 主源是 GitHub raw，国内经常不稳；jsDelivr 是它的镜像，作为兜底。
 * 注意：它的作用只是「发现公告链接 + 解析失败时兜底日期」。
 */
const SOURCES = [
  (year) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
  (year) => `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
]

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 七个节日。`name` 是**展示用的那一天的名字**，所以春节那天叫「除夕」。 */
export const FESTIVALS = [
  { id: 'yuandan', name: '元旦', nameEn: 'New Year’s Day' },
  { id: 'chuxi', name: '除夕', nameEn: 'New Year’s Eve' },
  { id: 'qingming', name: '清明节', nameEn: 'Qingming Festival' },
  { id: 'laodong', name: '劳动节', nameEn: 'Labour Day' },
  { id: 'duanwu', name: '端午节', nameEn: 'Dragon Boat Festival' },
  { id: 'zhongqiu', name: '中秋节', nameEn: 'Mid-Autumn Festival' },
  { id: 'guoqing', name: '国庆节', nameEn: 'National Day' },
]

/** 公告里七条的固定顺序与它们在我们这边的 id。label 必须和公告正文一字不差。 */
const CLAUSE_ORDER = [
  { key: 'yuandan', label: '元旦' },
  { key: 'chunjie', label: '春节' },
  { key: 'qingming', label: '清明节' },
  { key: 'laodong', label: '劳动节' },
  { key: 'duanwu', label: '端午节' },
  { key: 'zhongqiu', label: '中秋节' },
  { key: 'guoqing', label: '国庆节' },
]

export function dateKeyOf(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function isDayKey(value) {
  return typeof value === 'string' && DATE_RE.test(value)
}

function parseKey(key) {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function shiftKey(key, days) {
  const at = parseKey(key)
  at.setDate(at.getDate() + days)
  return dateKeyOf(at)
}

/** 纯周末规则：周一至周五。 */
export function isWeekdayByCalendar(key) {
  const day = parseKey(key).getDay()
  return day !== 0 && day !== 6
}

// --- 农历 / 节气：节日"那一天"完全是本地推算，不依赖任何网络 ---

const LUNAR_FMT = (() => {
  try {
    // Node 官方发行版带 full-icu；万一遇到 small-icu，这里返回 null 走兜底。
    return new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric' })
  } catch {
    return null
  }
})()

/** 农历月日，如 { month: '正月', day: 1, leap: false }。取不到返回 null。 */
function lunarOf(date) {
  if (LUNAR_FMT === null) return null
  try {
    const parts = LUNAR_FMT.formatToParts(date)
    const month = parts.find((p) => p.type === 'month')?.value
    const day = Number(parts.find((p) => p.type === 'day')?.value)
    if (typeof month !== 'string' || month === '' || !Number.isInteger(day)) return null
    return { month, day, leap: month.startsWith('闰') }
  } catch {
    return null
  }
}

/** 从 fromKey 起往后扫最多 windowDays 天，找「农历某月某日」。 */
function findLunarDay(fromKey, month, day, windowDays) {
  let key = fromKey
  for (let i = 0; i < windowDays; i += 1) {
    const info = lunarOf(parseKey(key))
    // 闰月不算：端午/中秋/春节都落在正常月份上。
    if (info !== null && info.leap === false && info.month === month && info.day === day) return key
    key = shiftKey(key, 1)
  }
  return null
}

/**
 * 清明节气（21 世纪通用公式）：D = floor(Y*0.2422 + 4.81) - floor(Y/4)，Y = 年份后两位。
 * 已核对：2024=4/4、2025=4/4、2026=4/5、2027=4/5，与公告给的区间对得上。
 */
export function qingmingDay(year) {
  const y = ((year % 100) + 100) % 100
  const day = Math.floor(y * 0.2422 + 4.81) - Math.floor(y / 4)
  return `${year}-04-${String(day).padStart(2, '0')}`
}

/**
 * 七个节日的"那一天"。
 * anchors 来自公告正文（春节那一行的农历标注），只有在农历库与官方口径冲突时才起作用。
 */
export function festivalDaysOf(year, anchors = {}) {
  const out = []
  out.push({ id: 'yuandan', name: '元旦', day: `${year}-01-01` })

  // 春节：优先用公告里的农历标注（公告比农历库更贴近官方口径）
  let firstDay = isDayKey(anchors.chunjieFirst) ? anchors.chunjieFirst : null
  if (firstDay === null) firstDay = findLunarDay(`${year}-01-15`, '正月', 1, 50)
  if (firstDay !== null) {
    const chuxi = isDayKey(anchors.chuxi) ? anchors.chuxi : shiftKey(firstDay, -1)
    out.push({ id: 'chuxi', name: '除夕', day: chuxi })
  }

  out.push({ id: 'qingming', name: '清明节', day: qingmingDay(year) })
  out.push({ id: 'laodong', name: '劳动节', day: `${year}-05-01` })

  const duanwu = findLunarDay(`${year}-05-15`, '五月', 5, 45)
  if (duanwu !== null) out.push({ id: 'duanwu', name: '端午节', day: duanwu })

  const zhongqiu = findLunarDay(`${year}-08-20`, '八月', 15, 55)
  if (zhongqiu !== null) out.push({ id: 'zhongqiu', name: '中秋节', day: zhongqiu })

  out.push({ id: 'guoqing', name: '国庆节', day: `${year}-10-01` })
  return out
}

// --- 公告解析：把 gov.cn 的散文变成日期集合 ---

function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[\s\u3000]+/g, ' ')
}

/**
 * 一、元旦：1月1日（周四）至3日（周六）放假调休，共3天。1月4日（周日）上班。
 * ↑ 就是这个形状。跨年的一月安排会写出年份（「2022年12月31日至2023年1月2日」），
 *  不写年份时，12 月一律算作上一年（元旦假期可能从上年 12 月开始）。
 */
function resolveMonthDay(year, month, day) {
  const y = month === 12 ? year - 1 : year
  const at = new Date(y, month - 1, day)
  if (at.getMonth() !== month - 1 || at.getDate() !== day) return null
  return dateKeyOf(at)
}

function spanKeys(year, startMonth, startDay, endMonth, endDay) {
  const from = resolveMonthDay(year, startMonth, startDay)
  const toRaw = resolveMonthDay(year, endMonth, endDay)
  if (from === null || toRaw === null) return null
  // 「12月31日至1月2日」这种跨年区间，终点会算到上一年去，补一年。
  const to = toRaw < from ? resolveMonthDay(year + 1, endMonth, endDay) : toRaw
  if (to === null || to < from) return null
  const days = []
  let key = from
  for (let i = 0; i < 40 && key <= to; i += 1) {
    days.push(key)
    key = shiftKey(key, 1)
  }
  return { from, to, days }
}

const RANGE_RE = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日[^至。]{0,50}?至\s*(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日/
const SINGLE_RE = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(?:[（(][^）)]*[）)])?\s*放假/
const COUNT_RE = /共\s*(\d{1,2})\s*天/
/**
 * 「上班」这一句里可能列多个日子，用「、」连起来：
 *   1月4日（周日）上班。
 *   2月14日（周六）、2月28日（周六）上班。
 * 所以整句里出现的日期都算调休上班日，而不是只认紧跟「上班」的那一个。
 */
const DAY_IN_TEXT_RE = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g
const TITLE_YEAR_RE = /关于\s*(\d{4})\s*年?\s*部分节假日安排的通知/
const CLAUSE_RE = /[一二三四五六七]、\s*(元旦|春节|清明节|劳动节|端午节|中秋节|国庆节)\s*：/g
const CHUXI_RE = /(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日\s*[（(][^）)]*农历除夕[^）)]*[）)]/
const FIRST_DAY_RE = /(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})日\s*[（(][^）)]*农历正月初([一二三四五六七八九十]+|\d+)[^）)]*[）)]/

const CN_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function cnNumber(raw) {
  if (/^\d+$/.test(raw)) return Number(raw)
  if (raw === '十') return 10
  if (raw.length === 1) return CN_DIGITS[raw] ?? null
  if (raw.length === 2 && raw[0] === '十') return 10 + (CN_DIGITS[raw[1]] ?? 0)
  if (raw.length === 2 && raw[1] === '十') return (CN_DIGITS[raw[0]] ?? 0) * 10
  return null
}

/**
 * 解析一份 gov.cn 公告。返回 null 表示这份文档不可信（形状不对/年份对不上/天数自相矛盾），
 * 调用方应当当作抓取失败处理，而不是把半份数据写进缓存。
 */
export function parseGovNotice(html, expectYear) {
  const text = htmlToText(html)
  const titleMatch = text.match(TITLE_YEAR_RE)
  const year = Number(titleMatch?.[1])
  if (!Number.isInteger(year)) return null
  if (expectYear !== undefined && year !== expectYear) return null

  // 条款按「元旦：」「春节：」这样的标签切，不能按序号切：
  // 正文里有「（农历正月初七、周一）」这种片段，按「七、」切会把春节那条劈成两段。
  const bodies = {}
  const marks = [...text.matchAll(CLAUSE_RE)]
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]
    const bodyStart = mark.index + mark[0].length
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].index : text.length
    if (bodies[mark[1]] === undefined) bodies[mark[1]] = text.slice(bodyStart, bodyEnd)
  }

  const holiday = []
  const makeup = []
  const spans = {}
  let claimedTotal = 0
  let clauses = 0

  for (const clause of CLAUSE_ORDER) {
    const body = bodies[clause.label]
    if (typeof body !== 'string') continue
    const [head, ...rest] = body.split('。')

    let days = null
    let from = null
    let to = null
    const range = head.match(RANGE_RE)
    if (range !== null) {
      const span = spanKeys(year, Number(range[2]), Number(range[3]), Number(range[5] ?? range[2]), Number(range[6]))
      if (span !== null) {
        days = span.days
        from = span.from
        to = span.to
      }
    } else {
      // 只有一天的节日没有「至」，形如「6月9日（周三）放假，共1天。」（2027 年端午、中秋）
      const single = head.match(SINGLE_RE)
      if (single !== null) {
        const key = resolveMonthDay(year, Number(single[2]), Number(single[3]))
        if (key !== null) {
          days = [key]
          from = key
          to = key
        }
      }
    }
    if (days === null) continue

    const claimed = head.match(COUNT_RE)
    if (claimed === null) continue
    // 公告自己写的「共N天」必须和算出来的区间一致，否则说明我们解析错了。
    if (Number(claimed[1]) !== days.length) return null
    claimedTotal += Number(claimed[1])
    clauses += 1

    spans[clause.key] = { from, to }
    for (const key of days) if (!holiday.includes(key)) holiday.push(key)

    for (const part of rest) {
      if (!part.includes('上班')) continue
      for (const hit of part.matchAll(DAY_IN_TEXT_RE)) {
        const key = resolveMonthDay(Number(hit[1] ?? year), Number(hit[2]), Number(hit[3]))
        if (key !== null && !makeup.includes(key)) makeup.push(key)
      }
    }
  }

  if (clauses !== CLAUSE_ORDER.length) return null
  if (holiday.length !== claimedTotal) return null
  // 结构合理性下限：一年至少二十来天假、调休不会超过十天。
  if (holiday.length < 15 || holiday.length > 45) return null
  if (makeup.length > 10) return null

  // 春节那一行的农历标注：公告口径 > 农历库口径（2027 年两者差一天）。
  const chunjieBody = bodies['春节']
  // 区间终点常省掉月份（「2月15日…至23日」），缺月时用春节假期的起始月份补。
  const springMonth = spans.chunjie !== undefined ? Number(spans.chunjie.from.slice(5, 7)) : 2
  const anchorDate = (m) => (m === null ? null : resolveMonthDay(Number(m[1] ?? year), Number(m[2] ?? springMonth), Number(m[3])))
  let chuxi = null
  let chunjieFirst = null
  if (typeof chunjieBody === 'string') {
    chuxi = anchorDate(chunjieBody.match(CHUXI_RE))
    const f = chunjieBody.match(FIRST_DAY_RE)
    if (f !== null) {
      const n = cnNumber(f[4])
      const anchor = anchorDate(f)
      if (anchor !== null && Number.isInteger(n) && n >= 1) {
        // 「农历正月初八」→ 初一 = 该日往前推 7 天
        chunjieFirst = shiftKey(anchor, -(n - 1))
      }
    }
    // 两者都在就互相校验：除夕必须正好在初一前一天。
    if (chuxi !== null && chunjieFirst !== null && shiftKey(chuxi, 1) !== chunjieFirst) {
      chunjieFirst = shiftKey(chuxi, 1)
    }
  }

  return {
    year,
    holiday: holiday.sort(),
    makeup: makeup.sort(),
    spans,
    anchors: { chuxi, chunjieFirst },
  }
}

// --- 兼容旧的机器可读格式（holiday-cn）---

/** 解析一年的数据文件。返回 null 表示这份文档不可用。 */
export function parseYearDoc(raw, expectYear) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.days)) return null
  const year = Number(raw.year)
  if (!Number.isInteger(year)) return null
  if (expectYear !== undefined && year !== expectYear) return null
  const holiday = []
  const makeup = []
  for (const day of raw.days) {
    if (!day || typeof day.date !== 'string' || !DATE_RE.test(day.date)) continue
    if (Number(day.date.slice(0, 4)) !== year) continue
    if (day.isOffDay === true) holiday.push(day.date)
    else if (day.isOffDay === false) makeup.push(day.date)
  }
  return { year, holiday: [...new Set(holiday)].sort(), makeup: [...new Set(makeup)].sort(), papers: Array.isArray(raw.papers) ? raw.papers : [] }
}

function emptyCache() {
  return { version: CACHE_VERSION, years: {}, lastError: null }
}

function normalizeYear(raw) {
  const holiday = Array.isArray(raw.holiday) ? raw.holiday.filter((d) => DATE_RE.test(d)) : []
  const makeup = Array.isArray(raw.makeup) ? raw.makeup.filter((d) => DATE_RE.test(d)) : []
  const festivals = Array.isArray(raw.festivals)
    ? raw.festivals
      .filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string' && DATE_RE.test(f.day))
      .map((f) => ({ id: f.id, name: f.name, day: f.day }))
    : []
  return {
    holiday: [...new Set(holiday)].sort(),
    makeup: [...new Set(makeup)].sort(),
    festivals,
    papers: Array.isArray(raw.papers) ? raw.papers.filter((p) => typeof p === 'string') : [],
    source: typeof raw.source === 'string' ? raw.source : null,
    sourceUrl: typeof raw.sourceUrl === 'string' ? raw.sourceUrl : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  }
}

function normalizeCache(raw) {
  const out = emptyCache()
  if (!raw || typeof raw !== 'object' || !raw.years || typeof raw.years !== 'object') return out
  for (const [key, value] of Object.entries(raw.years)) {
    const year = Number(key)
    if (!Number.isInteger(year) || !value || typeof value !== 'object') continue
    const normalized = normalizeYear(value)
    // v1 缓存只有日期、没有节日名：这里就地补算，不为了看节日名再抓一次网。
    if (normalized.festivals.length === 0 && normalized.holiday.length > 0) {
      normalized.festivals = festivalDaysOf(year, {})
    }
    out.years[String(year)] = normalized
  }
  out.lastError = typeof raw.lastError === 'string' ? raw.lastError : null
  return out
}

/**
 * 12 月的第一个工作日。用来决定「什么时候去抓次年的安排」。
 * 这是纯日期推算，不依赖已经抓到的表；表里带了 12 月的调休也会被算进去。
 */
export function firstWorkdayOfDecember(year, isWorkday) {
  let key = `${year}-12-01`
  for (let i = 0; i < FIRST_WORKDAY_SCAN_DAYS; i += 1) {
    if (isWorkday(key)) return key
    key = shiftKey(key, 1)
  }
  return `${year}-12-03`   // 极端兜底：12 月前 10 天全是假，实际不会发生
}

/**
 * 年度检查的触发时刻：12 月第一个工作日的 00:05（本地时间）。
 * 次年安排要到 12 月才公布，早查没有意义，所以一年只安排这一次。
 */
export function annualCheckAt(year, isWorkday) {
  const key = firstWorkdayOfDecember(year, isWorkday)
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d, 0, ANNUAL_CHECK_MINUTE, 0, 0)
}

export function createHolidayService({ file, logger = console, fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const cache = emptyCache()
  const attempts = new Map()   // year -> 上次尝试抓取的时间戳，用于退避
  let lastError = null
  let writing = Promise.resolve()

  /** 已加载的表。setWorkdayTables 由 index.js 注入给 repeat.js。 */
  function buildSets() {
    const holidays = new Set()
    const makeups = new Set()
    for (const y of Object.values(cache.years)) {
      for (const d of y.holiday) holidays.add(d)
      for (const d of y.makeup) makeups.add(d)
    }
    return { holidays, makeups }
  }

  async function persist() {
    const snapshot = JSON.stringify({ ...cache, version: CACHE_VERSION, lastError }, null, 2)
    const write = writing.then(async () => {
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      await writeFile(tmp, snapshot, 'utf8')
      await rename(tmp, file)
    })
    writing = write.catch(() => {})
    await write
  }

  async function load() {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'))
      Object.assign(cache, normalizeCache(raw))
    } catch { /* 没有缓存或坏了：按空表起步，功能照常 */ }
    lastError = cache.lastError
    return { years: Object.keys(cache.years), lastError }
  }

  /** 单个年份已缓存的直接查询。只查已加载的表 + 周末规则。 */
  function isWorkday(key) {
    const { holidays, makeups } = buildSets()
    if (makeups.has(key)) return true
    if (holidays.has(key)) return false
    return isWeekdayByCalendar(key)
  }

  async function fetchText(url) {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': USER_AGENT },
    })
    if (!res || res.ok !== true) throw new Error(`HTTP ${res?.status ?? '?'}`)
    return res.text()
  }

  async function fetchJson(url) {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    })
    if (!res || res.ok !== true) throw new Error(`HTTP ${res?.status ?? '?'}`)
    return res.json()
  }

  /** 抓第三方机器可读版：只为了拿 `papers`（公告链接）和兜底日期。 */
  async function fetchMirror(year) {
    let lastErr = null
    for (const build of SOURCES) {
      const url = build(year)
      try {
        const parsed = parseYearDoc(await fetchJson(url), year)
        if (parsed === null) { lastErr = '返回内容不是该年份的可用数据'; continue }
        return { ...parsed, url }
      } catch (err) {
        lastErr = err?.message ?? String(err)
      }
    }
    return { ok: false, detail: lastErr }
  }

  function commit(year, entry) {
    cache.years[String(year)] = {
      ...normalizeYear(entry),
      updatedAt: now().toISOString(),
    }
    cache.lastError = null
    lastError = null
  }

  /**
   * 抓一年的安排。顺序：
   *   ① 抓第三方 → 取其中的 gov.cn 公告链接
   *   ② 抓 gov.cn 原文并解析（**权威数据以这一份为准**）
   *   ③ 解析不了 → 用第三方的日期兜底，但缓存里标记 source
   * 无论哪条成功，节日名都由本地推算补齐。
   */
  async function fetchYear(year) {
    attempts.set(year, now().getTime())
    const mirror = await fetchMirror(year)

    if (mirror.ok !== false) {
      const paper = mirror.papers.find((u) => typeof u === 'string' && u.includes('gov.cn'))
      if (paper !== undefined) {
        try {
          const parsed = parseGovNotice(await fetchText(paper), year)
          if (parsed !== null) {
            // 交叉校验：两个来源逐日不一致时留痕，但仍以 gov.cn 为准。
            const diff = diffDays(parsed.holiday, mirror.holiday) + diffDays(parsed.makeup, mirror.makeup)
            if (diff > 0) {
              logger.warn?.(`[dsh-quadrant-todo] ${year} 年公告与第三方整理有 ${diff} 天差异，以公告为准`)
            }
            commit(year, {
              holiday: parsed.holiday,
              makeup: parsed.makeup,
              festivals: festivalDaysOf(year, parsed.anchors),
              papers: [paper],
              source: 'gov.cn',
              sourceUrl: paper,
            })
            await persist()
            logger.info?.(
              `[dsh-quadrant-todo] 已按 gov.cn 公告更新 ${year} 年节假日：放假 ${parsed.holiday.length} 天、调休上班 ${parsed.makeup.length} 天`,
            )
            return { ok: true, year, source: 'gov.cn', holiday: parsed.holiday.length, makeup: parsed.makeup.length, paper }
          }
          lastError = '公告正文解析失败'
        } catch (err) {
          lastError = `公告抓取失败：${err?.message ?? String(err)}`
        }
      } else {
        lastError = '第三方数据里没有 gov.cn 公告链接'
      }

      commit(year, {
        holiday: mirror.holiday,
        makeup: mirror.makeup,
        festivals: festivalDaysOf(year, {}),
        papers: mirror.papers,
        source: 'holiday-cn',
        sourceUrl: mirror.url,
      })
      await persist()
      logger.warn?.(`[dsh-quadrant-todo] ${year} 年公告解析失败，暂用第三方整理（${lastError}）`)
      return { ok: true, year, source: 'holiday-cn', holiday: mirror.holiday.length, makeup: mirror.makeup.length }
    }

    lastError = mirror.detail
    cache.lastError = lastError
    try { await persist() } catch { /* 落盘失败不影响内存里的旧表 */ }
    logger.warn?.(`[dsh-quadrant-todo] 获取 ${year} 年法定工作日失败（继续用已有数据）：${lastError}`)
    return { ok: false, year, detail: lastError }
  }

  function shouldTry(year, at) {
    const seen = attempts.get(year)
    return seen === undefined || at.getTime() - seen >= RETRY_MS
  }

  /**
   * 按需补齐：凡是「公告该发布了却没数据」的年份都补。
   * 判据是时刻而不是「现在正好是 12 月」——12 月没登录、或者隔了一两年才回来，
   * 一启动就会把欠着的年份补上，不会因为错过那几天就干等一整年。
   * 一次最多补 3 个年份，避免久未使用后一口气发一堆请求。
   */
  async function ensure(at = now()) {
    const actions = []
    for (const y of pendingYears(at).slice(0, MAX_YEARS_PER_ENSURE)) {
      if (!shouldTry(y, at)) continue
      actions.push(await fetchYear(y))
    }
    // 旧缓存里可能缺节日名（v1 升上来时已补过）；再兜一层，保证界面永远有名字可显示。
    for (const [key, value] of Object.entries(cache.years)) {
      if (value.festivals.length === 0 && value.holiday.length > 0) {
        value.festivals = festivalDaysOf(Number(key), {})
      }
    }
    return { actions, years: Object.keys(cache.years), lastError }
  }

  /**
   * 年份 Y 的安排什么时候公布：Y-1 年 12 月的第一个工作日。
   * 过了这个时刻还没有 Y 的数据，就算「欠着」（可能是当时没开机、没联网）。
   */
  function windowPassedFor(year, at) {
    return at.getTime() >= annualCheckAt(year - 1, isWorkday).getTime()
  }

  /**
   * 还该抓但没抓到的年份，按重要性排序：当年 → 次年 → （仅在全年没开过时）上一年。
   * 当年与更早的缺口天然满足「窗口已过」；次年只有进了 12 月才算。
   */
  function pendingYears(at = now()) {
    const year = at.getFullYear()
    const out = []
    const currentMissing = !cache.years[String(year)]
    if (currentMissing) out.push(year)
    if (!cache.years[String(year + 1)] && windowPassedFor(year + 1, at)) out.push(year + 1)
    // 只有「本来用过、但当年也缺」（说明中间整年没开过）才顺手补上一年；
    // 全新安装时缓存是空的，没必要去翻上一年。
    const usedBefore = Object.keys(cache.years).length > 0
    if (currentMissing && usedBefore && !cache.years[String(year - 1)] && windowPassedFor(year - 1, at)) out.push(year - 1)
    return out
  }

  /**
   * 下一次巡检的时刻。
   * 缺数据 → 一小时后重试（失败就每小时一次，直到成功）；
   * 数据齐备 → 下一个 12 月第一个工作日的 00:05。
   */
  function nextCheckAt(at = now()) {
    if (pendingYears(at).length > 0) return new Date(at.getTime() + RETRY_MS)
    const year = at.getFullYear()
    const thisYear = annualCheckAt(year, isWorkday)
    if (at.getTime() < thisYear.getTime()) {
      // 次年已经提前抓到了（比如手动预装）就不用再跑这一趟。
      return cache.years[String(year + 1)] ? annualCheckAt(year + 1, isWorkday) : thisYear
    }
    return annualCheckAt(year + 1, isWorkday)
  }

  /** 给 index.js 的定时器用：距离下次巡检还有多少毫秒（至少 1 分钟，挡掉时钟回拨）。 */
  function nextCheckDelayMs(at = now()) {
    return Math.max(60 * 1000, nextCheckAt(at).getTime() - at.getTime())
  }

  function status() {
    const years = {}
    for (const [k, v] of Object.entries(cache.years)) {
      years[k] = {
        holiday: v.holiday.length,
        makeup: v.makeup.length,
        festivals: v.festivals.map((f) => ({ id: f.id, name: f.name, day: f.day })),
        source: v.source,
        sourceUrl: v.sourceUrl,
        papers: v.papers,
        updatedAt: v.updatedAt,
      }
    }
    const y = now().getFullYear()
    return {
      years,
      currentYear: y,
      currentYearLoaded: Boolean(cache.years[String(y)]),
      lastError,
      nextRefreshAfter: firstWorkdayOfDecember(y, isWorkday),
      nextCheck: nextCheckAt().toISOString(),
    }
  }

  /**
   * 给界面用的展示数据：区间内每一天的节日/放假/调休标记。
   * 只返回有标记的日子，没标记的就是平常日子。
   */
  function calendar(input = {}) {
    const from = isDayKey(input.from) ? input.from : isDayKey(input.to) ? input.to : dateKeyOf(now())
    const to = isDayKey(input.to) ? input.to : from
    const start = from <= to ? from : to
    const end = from <= to ? to : from
    const { holidays, makeups } = buildSets()
    const festByDay = new Map()
    for (const y of Object.values(cache.years)) {
      for (const f of y.festivals) festByDay.set(f.day, f)
    }
    const days = {}
    let key = start
    for (let i = 0; i < MAX_RANGE_DAYS && key <= end; i += 1) {
      const festival = festByDay.get(key)
      if (festival !== undefined) {
        // nameEn 只用于英文界面；连同 name 一起下发，前端不必再存一份节日表。
        const meta = FESTIVALS.find((f) => f.id === festival.id)
        days[key] = { kind: 'festival', id: festival.id, name: festival.name, nameEn: meta?.nameEn ?? festival.name }
      }
      else if (makeups.has(key)) days[key] = { kind: 'work' }
      else if (holidays.has(key)) days[key] = { kind: 'off' }
      key = shiftKey(key, 1)
    }
    return { from: start, to: end, years: Object.keys(cache.years), days }
  }

  return {
    load,
    ensure,
    status,
    isWorkday,
    refresh: (year) => fetchYear(year ?? now().getFullYear()),
    tables: buildSets,
    calendar,
    pendingYears,
    nextCheckAt,
    nextCheckDelayMs,
    _cache: cache,
  }
}

function diffDays(a, b) {
  const setB = new Set(b)
  const setA = new Set(a)
  let n = 0
  for (const d of setA) if (!setB.has(d)) n += 1
  for (const d of setB) if (!setA.has(d)) n += 1
  return n
}
