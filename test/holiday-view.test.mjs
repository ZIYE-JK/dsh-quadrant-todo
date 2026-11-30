/**
 * 三个日历视图里的节假日标记。
 *
 * 需求原文（老板确认过的口径）：
 *  - 小日历：节假日那天「加粗」，当天若还有待办红点，「就把红点改成实心的小心心」；
 *  - 月 / 周视图：「节日当天显示对应的节日名，非节日当天但节日期间的，在对应日期右旁
 *    加一个『休』字，红色的，加粗。如果有调休的那天……加个『班』，黑色的，加粗」；
 *  - 节日只占一天（春节那天显示「除夕」），其余假期日子才是「休」；
 *  - 今天蓝色加粗 + 细下划线（与节假日红色并存时今天优先）。
 *
 * 断言的是**渲染出来的结构**（不是源码里有没有写这个词）：数据从「服务端」注入，
 * 看的是最终挂在某个日期下面的到底是什么，这样改实现也不会误伤。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', 'client.js')

/** 2026 年国庆那一段真实数据：10/1 国庆节、10/2~10/7 休、10/10 调休上班。 */
const HOLIDAY_DAYS = {
  '2026-09-25': { kind: 'festival', id: 'zhongqiu', name: '中秋节', nameEn: 'Mid-Autumn Festival' },
  '2026-09-26': { kind: 'off' },
  '2026-10-01': { kind: 'festival', id: 'guoqing', name: '国庆节', nameEn: 'National Day' },
  '2026-10-02': { kind: 'off' },
  '2026-10-03': { kind: 'off' },
  '2026-10-10': { kind: 'work' },
}

function load({ now = '2026-09-30T12:00:00+08:00' } = {}) {
  let src = fs.readFileSync(SRC, 'utf8')
  const marker = /return \{\r?\n\s*inject:/
  assert.ok(marker.test(src), 'factory return not found')
  src = src.replace(
    marker,
    'globalThis.__EXPOSED__ = { LeftPanel, CalendarView, WeekView, holidayLabel, isHolidayMark, ICONS, S, dict };\r\n    return {\r\n      inject:',
  )

  const hookStore = []
  let hookIdx = 0
  const react = {
    // 函数组件（Icon 等）直接展开，才能看到最终挂在日期下面的是 svg 还是 span。
    createElement: (type, props, ...children) => {
      const kids = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
      const withKids = { ...(props || {}), children: kids }
      if (typeof type === 'function') return type(withKids)
      return { type, props: withKids, children: kids }
    },
    useState(init) {
      const i = hookIdx++
      if (!(i in hookStore)) hookStore[i] = typeof init === 'function' ? init() : init
      return [hookStore[i], (v) => { hookStore[i] = typeof v === 'function' ? v(hookStore[i]) : v }]
    },
    // 立即执行：本测试要靠 effect 里那次取数把节假日灌进来。
    useEffect(fn) { fn() },
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    Fragment: 'Fragment',
  }

  class FixedDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(now)
      else super(...args)
    }
  }

  const sandbox = {
    react,
    fetch: async (url, options) => {
      const method = String(url).split('/').pop()
      const body = JSON.parse(options?.body ?? '{}')
      if (method === 'holidayCalendar') {
        const days = {}
        for (const [key, mark] of Object.entries(HOLIDAY_DAYS)) {
          if (key >= body.from && key <= body.to) days[key] = mark
        }
        return { json: async () => ({ ok: true, result: { from: body.from, to: body.to, days } }) }
      }
      return { json: async () => ({ ok: true, result: {} }) }
    },
    URL, console: { error() {}, warn() {}, log() {} },
    JSON, Math, Date: FixedDate, Number, String, Boolean, Array, Object, Set, Map, Promise, RegExp, Error, Intl,
    window: {
      __ModuleLoader__: { load: ({ factory }) => { sandbox.__factory = factory } },
      setTimeout: () => 0, clearTimeout() {}, innerWidth: 1600,
      addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    document: {
      baseURI: 'http://127.0.0.1:1/', querySelector: () => null,
      addEventListener() {}, removeEventListener() {},
      createElement: () => ({ dataset: {}, appendChild() {}, setAttribute() {}, style: {} }),
      head: { appendChild() {} }, body: { appendChild() {} },
    },
    location: { href: 'http://127.0.0.1:1/' }, navigator: {}, localStorage: { getItem: () => null, setItem() {} },
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)
  sandbox.__factory((name) => {
    if (name === 'react') return react
    throw new Error('unexpected require: ' + name)
  })

  const exposed = sandbox.__EXPOSED__
  return {
    ...exposed,
    zh: (key) => exposed.dict.zh[key] ?? key,
    en: (key) => exposed.dict.en[key] ?? key,
    /** 首次渲染后把 fetch 落下来的状态带进第二次渲染（模拟 React 的重渲染）。 */
    async render(name, props) {
      hookIdx = 0
      exposed[name](props)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((resolve) => setImmediate(resolve))
      hookIdx = 0
      return exposed[name](props)
    },
  }
}

function walk(node, fn) {
  if (!node || typeof node !== 'object') return
  fn(node)
  for (const child of node.children || []) walk(child, fn)
}

function textOf(node) {
  let out = ''
  walk(node, (n) => {
    for (const child of n.children || []) if (typeof child === 'string') out += child
  })
  return out
}

/** 找出某个日期格（小日历 / 月视图的按钮都以日期做 aria-label）。 */
function cellOf(tree, key) {
  let hit = null
  walk(tree, (node) => {
    if (hit === null && node.props && node.props['aria-label'] === key) hit = node
  })
  return hit
}

const hasSvg = (node) => {
  let found = false
  walk(node, (n) => { if (n.type === 'svg') found = true })
  return found
}

/** 找出某天格子里的节假日标签节点（span 且文本正好是「休」/「班」/节日名）。 */
function tagOf(cell, label) {
  let hit = null
  walk(cell, (node) => {
    if (hit !== null || !node.props) return
    const kids = (node.children || []).filter((c) => typeof c === 'string')
    if (kids.length === 1 && kids[0] === label) hit = node
  })
  return hit
}

/** 五角星的定位层：绝对定位 + 水平居中的容器（星星本身不该带定位样式）。 */
function starLayer(cell) {
  let hit = null
  walk(cell, (node) => {
    const style = node.props && node.props.style
    if (style && style.position === 'absolute' && style.justifyContent === 'center') hit = node
  })
  return hit
}

function firstSvg(node) {
  let hit = null
  walk(node, (n) => { if (hit === null && n.type === 'svg') hit = n })
  return hit
}

const leftPanelProps = (t) => ({
  t,
  activeFilter: 'all',
  onFilterChange() {},
  categories: [],
  inboxCount: 0,
  uncategorizedCount: 0,
  onCreateCategory() {},
  onInboxFilter() {},
  monthCursor: { year: 2026, month: 9 },
  onMonthChange() {},
  // 10/1 有一条待办 → 这一天本该有红点，加节假日就该变成小心心
  calendarItems: [{ id: 't1', todoId: 't1', title: '国庆值班', date: '2026-10-01', quadrant: 'urgent_important' }],
  onSelectDay() {},
  selectedDay: null,
  statusFilter: 'all',
  onStatusChange() {},
  rangeMode: 'month',
  onRangeChange() {},
  width: 320,
  dragging: null,
  onDayDrop() {},
})

const calendarViewProps = (t) => ({
  t,
  selectedDay: null,
  onPickDay() {},
  version: 0,
  onSelect() {},
  selectedId: null,
  monthCursor: { year: 2026, month: 9 },
  onMonthChange() {},
  dragging: null,
  onDragStartItem() {},
  onDragEndItem() {},
  onDropDay() {},
})

const weekViewProps = (t) => ({
  t,
  onSelect() {},
  onReschedule() {},
  version: 0,
  dragging: null,
  onDragStartItem() {},
  onDragEndItem() {},
  onDropDay() {},
})

test('标签词：节日给节日名，其余给「休」，调休给「班」', () => {
  const app = load()
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-01'], app.zh), '国庆节')
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-02'], app.zh), '休')
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-10'], app.zh), '班')
  assert.equal(app.holidayLabel(undefined, app.zh), '')
})

test('英文界面取服务端一并下发的 nameEn，不偷偷退化成中文', () => {
  const app = load()
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-01'], app.en), 'National Day')
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-02'], app.en), 'Off')
  assert.equal(app.holidayLabel(HOLIDAY_DAYS['2026-10-10'], app.en), 'Work')
})

test('调休上班日不算节假日：不给小心心、数字也不变红', () => {
  const app = load()
  assert.equal(app.isHolidayMark(HOLIDAY_DAYS['2026-10-01']), true)
  assert.equal(app.isHolidayMark(HOLIDAY_DAYS['2026-10-02']), true)
  assert.equal(app.isHolidayMark(HOLIDAY_DAYS['2026-10-10']), false)
  assert.equal(app.isHolidayMark(undefined), false)
})

test('star 图标存在（小日历要用它替掉圆点）', () => {
  const app = load()
  assert.ok(Array.isArray(app.ICONS.star) && app.ICONS.star.length > 0)
  assert.equal(app.ICONS.heart, undefined, '小心心已经换成五角星，不该再留着')
})

test('小日历：节假日当天的红点变成实心五角星，普通日子照旧是圆点', async () => {
  const app = load()
  const tree = await app.render('LeftPanel', leftPanelProps(app.zh))

  const holiday = cellOf(tree, '2026-10-01')
  assert.ok(holiday, '10/1 的格子没渲染出来')
  assert.ok(hasSvg(holiday), '节假日 + 有待办时应该是五角星（svg），不是圆点')
  assert.equal(holiday.props.style.color, 'var(--dsw-alias-state-error-primary)', '节假日日期要加粗变红')
  assert.equal(holiday.props.style.fontWeight, 600)

  // 星星要「正下方居中」：定位层自己左右撑满 + flex 居中；定位样式绝不能挂到 svg 上，
  // 否则绝对定位的替换元素同时带 left/right 时 right 失效，星星会贴到格子左边。
  const layer = starLayer(holiday)
  assert.ok(layer, '五角星要有独立的居中定位层')
  assert.ok(hasSvg(layer), '定位层里要装着五角星本身')
  assert.ok(layer.props.style.left === 0 && layer.props.style.right === 0, '定位层要左右撑满格子')
  const star = firstSvg(layer)
  assert.notEqual(star.props.style.position, 'absolute', '定位样式不能直接挂在 svg 上')
  assert.equal(star.props.style.left, undefined, 'svg 上不该有 left')
  assert.equal(star.props.style.display, 'block', 'svg 用 block 排版，避免基线缝隙')

  const filler = cellOf(tree, '2026-10-03')
  assert.ok(filler, '10/3 的格子没渲染出来')
  assert.equal(hasSvg(filler), false, '放假但没有待办的日子不该出现任何点')
  assert.equal(filler.props.style.color, 'var(--dsw-alias-state-error-primary)')

  const makeup = cellOf(tree, '2026-10-10')
  assert.ok(makeup, '10/10 的格子没渲染出来')
  assert.equal(hasSvg(makeup), false, '调休上班日不该有五角星')
  assert.notEqual(makeup.props.style.fontWeight, 600, '调休上班日不该跟着加粗')
})

test('小日历：今天蓝色加粗 + 细下划线，且压过节假日的红色', async () => {
  // 把「今天」挪到 10/1，看两套样式谁赢
  const app = load({ now: '2026-10-01T09:00:00+08:00' })
  const tree = await app.render('LeftPanel', leftPanelProps(app.zh))
  const today = cellOf(tree, '2026-10-01')
  assert.ok(today)
  assert.equal(today.props.style.color, 'var(--dsw-alias-state-business-primary)')
  assert.equal(today.props.style.textDecoration, 'underline')
})

test('月视图：节日当天显示节日名，假期其他天显示「休」，调休显示「班」', async () => {
  const app = load()
  const tree = await app.render('CalendarView', calendarViewProps(app.zh))

  const festival = cellOf(tree, '2026-10-01')
  assert.ok(festival, '10/1 的格子没渲染出来')
  assert.ok(textOf(festival).includes('国庆节'), '节日当天应该显示节日名')

  const rest = cellOf(tree, '2026-10-02')
  assert.ok(rest)
  assert.ok(textOf(rest).includes('休'), '假期里的日子应该显示「休」')

  const makeup = cellOf(tree, '2026-10-10')
  assert.ok(makeup)
  assert.ok(textOf(makeup).includes('班'), '调休上班日应该显示「班」')

  // 「班」和「休」同色：黑色在浅底上太不显眼，老板要求统一用红色。
  const restTag = tagOf(rest, '休')
  const makeupTag = tagOf(makeup, '班')
  assert.ok(restTag && makeupTag, '「休」「班」都应该有独立标签节点')
  assert.equal(makeupTag.props.style.color, 'var(--dsw-alias-state-error-primary)', '「班」要用红色')
  assert.equal(restTag.props.style.color, makeupTag.props.style.color, '「休」和「班」同色')

  const plain = cellOf(tree, '2026-10-15')
  assert.ok(plain)
  assert.equal(textOf(plain).includes('休'), false, '平常日子不该有「休」')
  assert.equal(textOf(plain).includes('班'), false, '平常日子不该有「班」')
})

test('周视图：表头上节日名与「休」「班」并排出现', async () => {
  const app = load()   // 今天 = 2026-09-30（周三）→ 本周 09-28 ~ 10-04
  const tree = await app.render('WeekView', weekViewProps(app.zh))
  const text = textOf(tree)
  assert.ok(text.includes('国庆节'), '本周表头缺节日名')
  assert.ok(text.includes('休'), '本周表头缺「休」')
})
