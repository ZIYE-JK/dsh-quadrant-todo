/** 法定工作日：公告解析、缓存、年度刷新，以及注入后对「工作日」重复的影响。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createHolidayService, parseYearDoc, isWeekdayByCalendar, firstWorkdayOfDecember, annualCheckAt, dateKeyOf, FESTIVALS,
} from '../lib/holidays.js'
import { setWorkdayTables, isWorkday, isDueOn } from '../lib/repeat.js'

/** 两份真公告的正文（已裁掉站点框架），与线上抓到的内容一致。 */
const GOV = {
  2026: readFileSync(new URL('./fixtures/gov-2026.html', import.meta.url), 'utf8'),
  2027: readFileSync(new URL('./fixtures/gov-2027.html', import.meta.url), 'utf8'),
}

const PAPER = {
  2026: 'https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm',
  2027: 'https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm',
}

/**
 * 第三方的机器可读版：在我们这里只负责「告诉我们公告在哪」以及解析失败时兜底，
 * 所以测试里只需要 papers 指对，日期故意给得比公告少，用来证明程序以公告为准。
 */
const DOC_2026 = {
  year: 2026,
  papers: [PAPER[2026]],
  days: [
    { name: '元旦', date: '2026-01-01', isOffDay: true },
    { name: '元旦', date: '2026-01-04', isOffDay: false },
  ],
}

const DOC_2027 = {
  year: 2027,
  papers: [PAPER[2027]],
  days: [
    { name: '元旦', date: '2027-01-01', isOffDay: true },
    { name: '元旦', date: '2027-01-31', isOffDay: false },
  ],
}

const silent = { info() {}, warn() {} }
const NOV3 = () => new Date(2026, 10, 3, 12, 0)

async function makeFile(doc) {
  const dir = await mkdtemp(join(tmpdir(), 'todo-holiday-'))
  const file = join(dir, 'holidays.json')
  if (doc !== undefined) await writeFile(file, JSON.stringify(doc), 'utf8')
  return file
}

/** 记录调用次数的假 fetch：同一个 handler 既能回 JSON（第三方）也能回 HTML（公告）。 */
function fakeFetch(handler) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    const body = handler(url)
    if (body === undefined) return { ok: false, status: 404, json: async () => null, text: async () => '' }
    const isText = typeof body === 'string'
    return { ok: true, status: 200, json: async () => (isText ? null : body), text: async () => (isText ? body : JSON.stringify(body)) }
  }
  impl.calls = calls
  return impl
}

/** 两个来源都正常的站点：第三方给链接，公告给内容。 */
const healthy = (docs = { 2026: DOC_2026, 2027: DOC_2027 }) => fakeFetch((url) => {
  if (url.includes('gov.cn')) {
    const year = url.includes('7085102') ? 2027 : 2026
    return GOV[year]
  }
  return url.includes('/2027.json') ? docs[2027] : docs[2026]
})

test.afterEach(() => { setWorkdayTables(null) })   // 不让注入的表漏到别的用例

// ------------------------------------------------- 纯函数

test('parseYearDoc accepts the published shape and rejects mismatched years', () => {
  const parsed = parseYearDoc(DOC_2026, 2026)
  assert.deepEqual(parsed.holiday, ['2026-01-01'])
  assert.deepEqual(parsed.makeup, ['2026-01-04'])
  assert.equal(parsed.papers.length, 1)
  assert.equal(parseYearDoc(DOC_2026, 2027), null, 'year mismatch is not usable')
  assert.equal(parseYearDoc({ year: 2026 }, 2026), null, 'missing days')
  assert.equal(parseYearDoc(null), null)
})

test('parseYearDoc drops dates that do not belong to the declared year', () => {
  const parsed = parseYearDoc({ year: 2026, days: [{ date: '2027-01-01', isOffDay: true }, { date: 'nonsense', isOffDay: true }] }, 2026)
  assert.deepEqual(parsed.holiday, [])
})

test('weekend rule: Monday-Friday', () => {
  assert.equal(isWeekdayByCalendar('2026-11-02'), true)   // 周一
  assert.equal(isWeekdayByCalendar('2026-11-06'), true)   // 周五
  assert.equal(isWeekdayByCalendar('2026-11-07'), false)  // 周六
  assert.equal(isWeekdayByCalendar('2026-11-08'), false)  // 周日
})

test('firstWorkdayOfDecember lands on the first December workday', () => {
  assert.equal(firstWorkdayOfDecember(2026, isWeekdayByCalendar), '2026-12-01')
  const fake = (k) => (['2026-12-01', '2026-12-02', '2026-12-03'].includes(k) ? false : isWeekdayByCalendar(k))
  assert.equal(firstWorkdayOfDecember(2026, fake), '2026-12-04')
})

test('the seven festivals are the ones the notice talks about', () => {
  assert.deepEqual(FESTIVALS.map((f) => f.name), ['元旦', '除夕', '清明节', '劳动节', '端午节', '中秋节', '国庆节'])
})

// ------------------------------------------------- 注入后影响重复展开

test('a weekday holiday is skipped and a weekend makeup day is worked', () => {
  setWorkdayTables({ holidays: ['2026-01-01', '2026-01-02'], makeups: ['2026-01-04'] })
  assert.equal(isWorkday('2026-01-01'), false, '元旦放假，即使是周四')
  assert.equal(isWorkday('2026-01-02'), false)
  assert.equal(isWorkday('2026-01-04'), true, '调休上班，即使是周日')
  assert.equal(isWorkday('2026-01-05'), true, '普通周一')
})

test('workday recurrence expands against the injected calendar', () => {
  setWorkdayTables({ holidays: ['2026-01-01', '2026-01-02'], makeups: ['2026-01-04'] })
  const todo = { id: 't', title: '日报', dueDate: '2026-01-01', repeat: { freq: 'workday' }, completions: {} }
  assert.equal(isDueOn(todo, '2026-01-01'), false, 'holiday')
  assert.equal(isDueOn(todo, '2026-01-04'), true, 'makeup Sunday')
})

test('with no tables injected, workday is plain Monday-Friday', () => {
  setWorkdayTables(null)
  assert.equal(isWorkday('2026-01-01'), true, 'a Thursday falls back to the weekend rule')
  assert.equal(isWorkday('2026-01-04'), false, 'a Sunday falls back to the weekend rule')
})

// ------------------------------------------------- 服务：抓公告、缓存、刷新

test('ensure takes the numbers from the gov.cn notice, not from the third party', async () => {
  const file = await makeFile()
  const impl = healthy()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: NOV3 })
  await svc.load()
  const res = await svc.ensure(NOV3())

  assert.equal(res.actions.length, 1)
  assert.equal(res.actions[0].ok, true)
  assert.equal(res.actions[0].source, 'gov.cn')
  assert.equal(res.actions[0].holiday, 33, '2026 年放假 33 天')
  assert.equal(res.actions[0].makeup, 6, '2026 年调休上班 6 天')
  assert.equal(impl.calls.length, 2, '一次取第三方链接，一次取公告原文')
  assert.ok(impl.calls[1].startsWith('https://www.gov.cn/'), 'second call is the notice itself')

  const st = svc.status()
  assert.equal(st.currentYearLoaded, true)
  assert.equal(st.years['2026'].source, 'gov.cn')
  assert.equal(st.years['2026'].holiday, 33)
  assert.equal(st.years['2026'].festivals.length, 7, '七个节日都有名字')
  // 落盘了
  const written = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(written.years['2026'].updatedAt, 'timestamp recorded')
  assert.equal(written.years['2026'].holiday.length, 33)
})

test('the cached table is used on the next load without any network call', async () => {
  const file = await makeFile()
  const first = healthy()
  const svc1 = createHolidayService({ file, logger: silent, fetchImpl: first, now: NOV3 })
  await svc1.load()
  await svc1.ensure(NOV3())

  const second = healthy()
  const svc2 = createHolidayService({ file, logger: silent, fetchImpl: second, now: NOV3 })
  await svc2.load()
  await svc2.ensure(NOV3())
  assert.equal(second.calls.length, 0, 'no fetch when the year is already cached')
  assert.equal(svc2.isWorkday('2026-10-01'), false, '国庆放假')
  assert.equal(svc2.isWorkday('2026-10-10'), true, '10/10 周六调休上班')
})

test('on the first workday of December it fetches NEXT year, and never before', async () => {
  const file = await makeFile()
  const impl = healthy()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: () => new Date(2026, 11, 1) })
  await svc.load()
  await svc.ensure(NOV3())
  const afterNovember = impl.calls.length

  await svc.ensure(new Date(2026, 10, 30, 12, 0))
  assert.equal(impl.calls.length, afterNovember, 'nothing fetched in November')

  const res = await svc.ensure(new Date(2026, 11, 1, 9, 0))
  assert.equal(res.actions.length, 1)
  assert.equal(res.actions[0].year, 2027)
  assert.equal(res.actions[0].holiday, 29, '2027 年放假 29 天')
  assert.ok(svc.status().years['2027'], 'next year cached')
  assert.equal(svc.isWorkday('2027-02-05'), false, '2027 除夕放假')
})

test('a second run the same day does not re-fetch next year', async () => {
  const file = await makeFile()
  const impl = healthy()
  const at = new Date(2026, 11, 1, 9, 0)
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: () => at })
  await svc.load()
  await svc.ensure(at)
  const n = impl.calls.length
  await svc.ensure(new Date(2026, 11, 1, 18, 0))
  assert.equal(impl.calls.length, n, 'next year already cached, no repeat fetch')
})

test('a failed fetch keeps the old cache, records the error, and never throws', async () => {
  const file = await makeFile()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  await svc.ensure(NOV3())
  assert.equal(svc.isWorkday('2026-10-01'), false)

  const broken = fakeFetch(() => undefined)
  const svc2 = createHolidayService({ file, logger: silent, fetchImpl: broken, now: () => new Date(2026, 11, 1, 9, 0) })
  await svc2.load()
  const res = await svc2.ensure(new Date(2026, 11, 1, 9, 0))
  assert.equal(res.actions[0].ok, false)
  assert.ok(res.lastError, 'error recorded')
  assert.equal(svc2.isWorkday('2026-10-01'), false, 'the existing year is still applied')
  assert.equal(broken.calls.length, 2, 'tried both mirrors')
})

test('failed fetches retry hourly, not on every tick', async () => {
  const file = await makeFile()
  const impl = fakeFetch(() => undefined)
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: NOV3 })
  await svc.load()
  await svc.ensure(NOV3())
  const afterFirst = impl.calls.length
  await svc.ensure(new Date(2026, 10, 3, 12, 30))
  assert.equal(impl.calls.length, afterFirst, '半小时内不重试')
  await svc.ensure(new Date(2026, 10, 3, 13, 5))
  assert.ok(impl.calls.length > afterFirst, '一小时后重试')
})

test('a corrupt cache file starts empty rather than breaking the plugin', async () => {
  const file = await makeFile({ years: 'nonsense' })
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  assert.equal(svc.status().currentYearLoaded, false)
  assert.equal(svc.isWorkday('2026-11-02'), true, 'falls back to the weekend rule')
})

test('jsDelivr is used when the primary source fails', async () => {
  const file = await makeFile()
  const impl = fakeFetch((url) => {
    if (url.includes('raw.githubusercontent')) return undefined
    if (url.includes('jsdelivr')) return DOC_2026
    return undefined   // 公告也取不到 → 走第三方兜底
  })
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: NOV3 })
  await svc.load()
  const res = await svc.ensure(NOV3())
  assert.equal(res.actions[0].ok, true)
  assert.equal(res.actions[0].source, 'holiday-cn', '兜底来源要如实标记')
  assert.ok(impl.calls.some((u) => u.includes('jsdelivr')), 'fell back to the mirror')
  assert.ok(svc.status().years['2026'].sourceUrl.includes('jsdelivr'))
})

test('an unparsable notice falls back to the third party but says so', async () => {
  const file = await makeFile()
  const impl = fakeFetch((url) => (url.includes('gov.cn') ? '<html><body>系统维护中</body></html>' : DOC_2026))
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: NOV3 })
  await svc.load()
  const res = await svc.ensure(NOV3())
  assert.equal(res.actions[0].source, 'holiday-cn')
  assert.equal(svc.status().years['2026'].holiday, 1, 'third-party days used verbatim')
})

test('a v1 cache only holding dates still gets festival names, offline', async () => {
  const file = await makeFile({
    version: 1,
    years: {
      2026: {
        holiday: ['2026-01-01', '2026-02-16', '2026-02-17', '2026-10-01'],
        makeup: ['2026-01-04'],
        papers: [PAPER[2026]],
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
    },
  })
  const impl = healthy()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: NOV3 })
  await svc.load()
  const fests = svc.status().years['2026'].festivals
  assert.equal(fests.length, 7)
  assert.equal(fests.find((f) => f.id === 'chuxi').day, '2026-02-16')
  assert.equal(svc.isWorkday('2026-01-01'), false, 'the old table still applies')
})

test('status reports what the UI needs', async () => {
  const file = await makeFile()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  await svc.ensure(NOV3())
  const st = svc.status()
  assert.equal(st.currentYear, 2026)
  assert.equal(st.currentYearLoaded, true)
  assert.equal(st.nextRefreshAfter, '2026-12-01', 'first workday of December')
  assert.equal(st.years['2026'].holiday, 33)
  assert.equal(st.years['2026'].makeup, 6)
})

test('dateKeyOf pads month and day', () => {
  assert.equal(dateKeyOf(new Date(2026, 0, 4)), '2026-01-04')
  assert.equal(dateKeyOf(new Date(2026, 10, 23)), '2026-11-23')
})

// ------------------------------------------------- 巡检时机：一年一次，失败每小时重试

test('annualCheckAt is the first December workday at 00:05', () => {
  const due = annualCheckAt(2026, isWeekdayByCalendar)
  assert.equal(dateKeyOf(due), '2026-12-01')
  assert.equal(due.getHours(), 0)
  assert.equal(due.getMinutes(), 5)
  assert.equal(dateKeyOf(annualCheckAt(2024, isWeekdayByCalendar)), '2024-12-02', '2024-12-01 是周日')
})

test('with the current year loaded, the next check is this year window', async () => {
  const file = await makeFile()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  await svc.ensure(NOV3())
  const at = new Date(2026, 10, 30, 10, 0)   // 11-30 10:00
  assert.deepEqual(svc.pendingYears(at), [], '11 月还不到抓次年的时候')
  const due = new Date(at.getTime() + svc.nextCheckDelayMs(at))
  assert.equal(dateKeyOf(due), '2026-12-01')
  assert.equal(due.getHours(), 0)
  assert.equal(due.getMinutes(), 5)
})

test('a missing current year retries in an hour instead of waiting a year', async () => {
  const file = await makeFile()   // 空缓存
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  const at = new Date(2026, 10, 30, 10, 0)
  assert.deepEqual(svc.pendingYears(at), [2026])
  assert.equal(svc.nextCheckDelayMs(at), 60 * 60 * 1000)
})

test('a failed annual check retries every hour until it succeeds', async () => {
  const file = await makeFile()
  // 2027 的公告拿不到 → 12 月那次必然失败
  const partial = fakeFetch((url) => {
    if (url.includes('7085102') || url.includes('/2027')) return undefined
    return url.includes('gov.cn') ? GOV[2026] : DOC_2026
  })
  const svc = createHolidayService({ file, logger: silent, fetchImpl: partial, now: NOV3 })
  await svc.load()
  await svc.ensure(NOV3())
  const inside = new Date(2026, 11, 1, 0, 30)   // 窗口已开，次年仍缺
  assert.deepEqual(svc.pendingYears(inside), [2027])
  assert.equal(svc.nextCheckDelayMs(inside), 60 * 60 * 1000)
  assert.equal(svc.nextCheckDelayMs(new Date(2026, 11, 1, 6, 30)), 60 * 60 * 1000, '退避期外照样一小时一次')
})

test('once next year is cached the next check is the following year window', async () => {
  const file = await makeFile()
  const window = new Date(2026, 11, 1, 0, 30)
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: () => window })
  await svc.load()
  await svc.ensure(window)   // 当年 + 次年都补齐
  const at = new Date(2026, 11, 1, 1, 0)
  assert.deepEqual(svc.pendingYears(at), [])
  const due = new Date(at.getTime() + svc.nextCheckDelayMs(at))
  assert.equal(dateKeyOf(due), '2027-12-01')
})

test('a preloaded next year skips this year window', async () => {
  const file = await makeFile({ version: 2, years: {
    2026: { holiday: [], makeup: [], papers: [], updatedAt: '' },
    2027: { holiday: [], makeup: [], papers: [], updatedAt: '' },
  } })
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: NOV3 })
  await svc.load()
  const at = new Date(2026, 10, 30, 10, 0)
  assert.deepEqual(svc.pendingYears(at), [])
  const due = new Date(at.getTime() + svc.nextCheckDelayMs(at))
  assert.equal(dateKeyOf(due), '2027-12-01', '次年已在手上，不必再跑这一趟')
})

test('错过 12 月窗口、隔年才回来，也要补上当年', async () => {
  const file = await makeFile({ version: 2, years: {
    2026: { holiday: ['2026-10-01'], makeup: [], papers: [], updatedAt: '' },
  } })
  const later = new Date(2027, 2, 10, 9, 0)   // 2027-03-10：2026-12-01 的窗口早过了
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: () => later })
  await svc.load()
  assert.deepEqual(svc.pendingYears(later), [2027], '当年要补，次年还没到公布时间')
  const res = await svc.ensure(later)
  assert.equal(res.actions.filter((a) => a.ok).length, 1)
  assert.ok(svc._cache.years['2027'])
  assert.equal(svc._cache.years['2028'], undefined, '次年的公告 12 月才出，现在别抓')
})

test('久未使用后一次回来，把欠着的年份全补上', async () => {
  const file = await makeFile({ version: 2, years: {
    2026: { holiday: ['2026-10-01'], makeup: [], papers: [], updatedAt: '' },
  } })
  const later = new Date(2028, 4, 10, 9, 0)   // 2028-05-10：中间整年没开过
  const svc = createHolidayService({ file, logger: silent, fetchImpl: healthy(), now: () => later })
  await svc.load()
  assert.deepEqual(svc.pendingYears(later).sort(), [2027, 2028], '2027 的缺口 + 当年 2028')
  const res = await svc.ensure(later)
  assert.equal(res.actions.length, 2, '两个年份都去要过数据')
  assert.ok(svc._cache.years['2027'], '缺口年份补回来了')
  assert.equal(res.actions[0].year, 2028, '先补当年')
  assert.equal(res.actions[0].ok, false, '2028 的公告现实里还没发布，抓不到是预期结果')
  assert.equal(res.actions[1].ok, true, '2027 的公告早就有了，必须成功')
})

test('公告还没发布时一个请求都不发', async () => {
  const file = await makeFile({ version: 2, years: {
    2026: { holiday: [], makeup: [], papers: [], updatedAt: '' },
  } })
  const early = new Date(2026, 7, 15, 9, 0)   // 2026-08-15，离 12 月还早
  const impl = healthy()
  const svc = createHolidayService({ file, logger: silent, fetchImpl: impl, now: () => early })
  await svc.load()
  assert.deepEqual(svc.pendingYears(early), [])
  await svc.ensure(early)
  assert.equal(impl.calls.length, 0)
})

test('补抓失败就每小时重试，而不是等到明年窗口', async () => {
  const file = await makeFile({ version: 2, years: {
    2026: { holiday: ['2026-10-01'], makeup: [], papers: [], updatedAt: '' },
  } })
  const later = new Date(2027, 2, 10, 9, 0)
  const svc = createHolidayService({ file, logger: silent, fetchImpl: fakeFetch(() => undefined), now: () => later })
  await svc.load()
  await svc.ensure(later)
  assert.deepEqual(svc.pendingYears(later), [2027])
  assert.equal(svc.nextCheckDelayMs(later), 60 * 60 * 1000)
})
