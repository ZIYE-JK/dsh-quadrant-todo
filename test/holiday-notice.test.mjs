/** 公告解析：从 gov.cn 的散文里取出放假/调休日期，并推出七个节日的「那一天」。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createHolidayService, parseGovNotice, festivalDaysOf, qingmingDay, FESTIVALS,
} from '../lib/holidays.js'

const GOV = {
  2026: readFileSync(new URL('./fixtures/gov-2026.html', import.meta.url), 'utf8'),
  2027: readFileSync(new URL('./fixtures/gov-2027.html', import.meta.url), 'utf8'),
}

/** 2026 年的七条原文，用来做「改坏一处就该整份作废」的对照。 */
const CLAUSES_2026 = {
  title: '国务院办公厅关于2026年部分节假日安排的通知',
  intro: '经国务院批准，现将2026年元旦、春节、清明节、劳动节、端午节、中秋节和国庆节放假调休日期的具体安排通知如下。',
  one: '一、元旦：1月1日（周四）至3日（周六）放假调休，共3天。1月4日（周日）上班。',
  two: '二、春节：2月15日（农历腊月二十八、周日）至23日（农历正月初七、周一）放假调休，共9天。2月14日（周六）、2月28日（周六）上班。',
  three: '三、清明节：4月4日（周六）至6日（周一）放假，共3天。',
  four: '四、劳动节：5月1日（周五）至5日（周二）放假调休，共5天。5月9日（周六）上班。',
  five: '五、端午节：6月19日（周五）至21日（周日）放假，共3天。',
  six: '六、中秋节：9月25日（周五）至27日（周日）放假，共3天。',
  seven: '七、国庆节：10月1日（周四）至7日（周三）放假调休，共7天。9月20日（周日）、10月10日（周六）上班。',
  sign: '国务院办公厅 2025年11月4日',
}

function noticeHtml(overrides = {}) {
  const c = { ...CLAUSES_2026, ...overrides }
  const paragraphs = [c.intro, c.one, c.two, c.three, c.four, c.five, c.six, c.seven, c.sign]
  return `<!doctype html><html><head><title>${c.title}</title></head><body><div class="trs_editor_view">`
    + `<p>${c.title}</p>`
    + paragraphs.map((p) => `<p>${p}</p>`).join('')
    + '</div></body></html>'
}

// ------------------------------------------------- 解析公告

test('the 2026 notice yields 33 days off and 6 makeup workdays', () => {
  const parsed = parseGovNotice(GOV[2026], 2026)
  assert.notEqual(parsed, null)
  assert.equal(parsed.holiday.length, 33)
  assert.equal(parsed.makeup.length, 6)
  assert.deepEqual(parsed.makeup, ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10'])
  // 国庆那一段的起止
  assert.deepEqual(parsed.spans.guoqing, { from: '2026-10-01', to: '2026-10-07' })
  assert.deepEqual(parsed.spans.chunjie, { from: '2026-02-15', to: '2026-02-23' })
  // 2026 的公告只说「腊月二十八」，没提除夕 → 除夕留给农历推算
  assert.equal(parsed.anchors.chuxi, null)
  assert.equal(parsed.anchors.chunjieFirst, '2026-02-17')
})

test('the 2027 notice has single-day festivals and its own lunar anchors', () => {
  const parsed = parseGovNotice(GOV[2027], 2027)
  assert.notEqual(parsed, null)
  assert.equal(parsed.holiday.length, 29)
  assert.equal(parsed.makeup.length, 5)
  assert.deepEqual(parsed.makeup, ['2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09'])
  // 端午、中秋今年只有一天，正文里没有「至」
  assert.deepEqual(parsed.spans.duanwu, { from: '2027-06-09', to: '2027-06-09' })
  assert.deepEqual(parsed.spans.zhongqiu, { from: '2027-09-15', to: '2027-09-15' })
  assert.equal(parsed.anchors.chuxi, '2027-02-05')
  assert.equal(parsed.anchors.chunjieFirst, '2027-02-06', '公告的农历比农历库早一天，以公告为准')
})

test('a hand-written notice parses to the same numbers as the real page', () => {
  const parsed = parseGovNotice(noticeHtml(), 2026)
  assert.notEqual(parsed, null)
  assert.equal(parsed.holiday.length, 33)
  assert.equal(parsed.makeup.length, 6)
})

test('a notice whose own day count contradicts the dates is rejected wholesale', () => {
  // 春节写「共8天」但日期区间是 9 天 → 半份数据比没有数据更危险
  assert.equal(parseGovNotice(noticeHtml({ two: CLAUSES_2026.two.replace('共9天', '共8天') }), 2026), null)
})

test('a notice missing a clause is rejected', () => {
  assert.equal(parseGovNotice(noticeHtml({ seven: '七、国庆节：另行通知。' }), 2026), null)
})

test('a notice for another year is rejected', () => {
  assert.equal(parseGovNotice(GOV[2026], 2027), null)
  assert.equal(parseGovNotice(noticeHtml({ title: '国务院办公厅关于2025年部分节假日安排的通知' }), 2026), null)
})

test('a non-notice page is rejected instead of producing an empty table', () => {
  assert.equal(parseGovNotice('<html><body>系统维护中，请稍后再试。</body></html>'), null)
  assert.equal(parseGovNotice(''), null)
})

test('the makeup sentence may list several days joined by 、', () => {
  const parsed = parseGovNotice(noticeHtml(), 2026)
  assert.ok(parsed.makeup.includes('2026-02-14') && parsed.makeup.includes('2026-02-28'))
})

// ------------------------------------------------- 节日的「那一天」

test('2026: every festival lands on the day the notice names', () => {
  const days = festivalDaysOf(2026, { chunjieFirst: '2026-02-17' })
  const byId = Object.fromEntries(days.map((d) => [d.id, d.day]))
  assert.deepEqual(byId, {
    yuandan: '2026-01-01',
    chuxi: '2026-02-16',
    qingming: '2026-04-05',
    laodong: '2026-05-01',
    duanwu: '2026-06-19',
    zhongqiu: '2026-09-25',
    guoqing: '2026-10-01',
  })
  assert.deepEqual(days.map((d) => d.name), FESTIVALS.map((f) => f.name))
})

test('2027: 除夕 is 2/5 because the notice says so', () => {
  const days = festivalDaysOf(2027, { chuxi: '2027-02-05', chunjieFirst: '2027-02-06' })
  const byId = Object.fromEntries(days.map((d) => [d.id, d.day]))
  assert.equal(byId.chuxi, '2027-02-05')
  // 农历库说初一是 2/7，公告说 2/6：必须以公告为准
  assert.equal(byId.chuxi, '2027-02-05')
})

test('without any anchors the lunar calendar still finds 除夕', () => {
  const days = festivalDaysOf(2026, {})
  assert.equal(days.find((d) => d.id === 'chuxi').day, '2026-02-16')
  assert.equal(days.find((d) => d.id === 'duanwu').day, '2026-06-19')
  assert.equal(days.find((d) => d.id === 'zhongqiu').day, '2026-09-25')
})

test('qingming follows the solar-term formula', () => {
  assert.equal(qingmingDay(2024), '2024-04-04')
  assert.equal(qingmingDay(2025), '2025-04-04')
  assert.equal(qingmingDay(2026), '2026-04-05')
  assert.equal(qingmingDay(2027), '2027-04-05')
})

// ------------------------------------------------- 给界面的逐日标记

async function serviceWith(doc, year) {
  const dir = await mkdtemp(join(tmpdir(), 'todo-cal-'))
  const impl = async (url) => {
    if (url.includes('gov.cn')) return { ok: true, status: 200, text: async () => GOV[year], json: async () => null }
    return { ok: true, status: 200, json: async () => doc, text: async () => '' }
  }
  const svc = createHolidayService({
    file: join(dir, 'holidays.json'), logger: { info() {}, warn() {} }, fetchImpl: impl, now: () => new Date(2026, 10, 3, 12, 0),
  })
  await svc.load()
  await svc.ensure(new Date(2026, 10, 3, 12, 0))
  return svc
}

test('calendar marks the festival day, plain holiday days, and makeup workdays', async () => {
  const svc = await serviceWith({ year: 2026, papers: ['https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm'], days: [] }, 2026)
  const cal = svc.calendar({ from: '2026-09-19', to: '2026-10-11' })

  assert.deepEqual(cal.days['2026-10-01'], { kind: 'festival', id: 'guoqing', name: '国庆节', nameEn: 'National Day' })
  assert.deepEqual(cal.days['2026-10-02'], { kind: 'off' }, '国庆假期的其他日子只显示「休」')
  assert.deepEqual(cal.days['2026-09-25'], { kind: 'festival', id: 'zhongqiu', name: '中秋节', nameEn: 'Mid-Autumn Festival' })
  assert.deepEqual(cal.days['2026-09-20'], { kind: 'work' }, '调休上班')
  assert.equal(cal.days['2026-09-19'], undefined, '平常日子不出现在结果里')
  assert.equal(cal.days['2026-10-11'], undefined, '周末没有标记')
})

test('calendar puts 除夕 on the day before 初一 and 休 on the rest of the holiday', async () => {
  const svc = await serviceWith({ year: 2026, papers: ['https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm'], days: [] }, 2026)
  const cal = svc.calendar({ from: '2026-02-14', to: '2026-02-23' })
  assert.deepEqual(cal.days['2026-02-16'], { kind: 'festival', id: 'chuxi', name: '除夕', nameEn: 'New Year’s Eve' })
  assert.deepEqual(cal.days['2026-02-17'], { kind: 'off' }, '初一当天在假期里，但不是节日名那一天')
  assert.deepEqual(cal.days['2026-02-14'], { kind: 'work' }, '节前那个周六要上班')
})

test('calendar tolerates reversed ranges and clamps huge ones', async () => {
  const svc = await serviceWith({ year: 2026, papers: ['https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm'], days: [] }, 2026)
  const reversed = svc.calendar({ from: '2026-10-02', to: '2026-10-01' })
  assert.equal(reversed.from, '2026-10-01')
  assert.deepEqual(reversed.days['2026-10-01'], { kind: 'festival', id: 'guoqing', name: '国庆节', nameEn: 'National Day' })
  const huge = svc.calendar({ from: '2020-01-01', to: '2035-01-01' })
  assert.ok(Object.keys(huge.days).length < 60, 'clamped instead of enumerating 15 years')
})
