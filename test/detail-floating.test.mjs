/**
 * 详情面板「并排」还是「浮层」，按容器真实宽度判，不猜窗口。
 *
 * 背景（真机 bug，2026-12-04）：旧判据是 `window.innerWidth < 1500`。
 * 用户窗口客户区 1548 物理像素 / 150% 缩放 = 1032 CSS 像素，明明很窄，
 * 但 `window.innerWidth` 报出来的值 ≥ 1500，于是被判成「够宽」→ 并排 →
 * 四象限被挤成一条竖排文字。悬浮窗写了却永远不触发。
 *
 * 所以这里断言两件事：
 *   1. 判据是纯函数，输入宽度即可判定，1682 是分界（并排所需的最小行宽）；
 *   2. 源码不再依赖 `NARROW_VIEWPORT` / `window.innerWidth` 来判断布局宽度，
 *      而是量 mainBody（ResizeObserver），否则回退到监听 window.resize。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', 'client.js')

function load() {
  let src = fs.readFileSync(SRC, 'utf8')
  const marker = /return \{\r?\n\s*inject:/
  assert.ok(marker.test(src), 'factory return not found')
  src = src.replace(
    marker,
    'globalThis.__EXPOSED__ = {\r\n' +
      '  needsFloatingDetail, FLOATING_DETAIL_MIN_BODY, MATRIX_MIN_WIDTH,\r\n' +
      '  RAIL_WIDTH, LEFT_PANEL_WIDTH, DETAIL_PANEL_WIDTH,\r\n' +
      '  LEFT_PANEL_WIDTH_NARROW, DETAIL_PANEL_WIDTH_NARROW,\r\n' +
      '};\r\n    return {\r\n      inject:',
  )

  const react = {
    createElement: (type, props) => ({ type, props: props || {} }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect() {},
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    Fragment: 'Fragment',
  }
  const sandbox = {
    react,
    fetch: async () => ({ json: async () => ({ ok: true, result: {} }) }),
    URL,
    console: { error() {}, warn() {}, log() {} },
    JSON, Math, Date, Number, String, Boolean, Array, Object, Set, Map, Promise, RegExp, Error, Intl,
    window: { __ModuleLoader__: { load: ({ factory }) => { sandbox.__factory = factory } }, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {} },
    document: {
      baseURI: 'http://127.0.0.1:1/',
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
      createElement: () => ({ dataset: {}, appendChild() {}, setAttribute() {}, style: {} }),
      head: { appendChild() {} },
      body: { appendChild() {} },
    },
    location: { href: 'http://127.0.0.1:1/' },
    navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'client.js' })
  // factory 的入参就是 require：只发 react，其余一律空对象。
  sandbox.__factory((name) => (name === 'react' ? react : {}))
  assert.ok(sandbox.__EXPOSED__, 'exposed bindings missing')
  return { sandbox, exposed: sandbox.__EXPOSED__ }
}

const { exposed } = load()
const source = fs.readFileSync(SRC, 'utf8')

test('并排所需最小行宽 = 导航 + 左面板 + 详情面板 + 矩阵两列', () => {
  assert.equal(exposed.RAIL_WIDTH, 120)
  assert.equal(exposed.LEFT_PANEL_WIDTH, 369)
  assert.equal(exposed.DETAIL_PANEL_WIDTH, 497)
  assert.equal(exposed.FLOATING_DETAIL_MIN_BODY, 1682)
  assert.equal(
    exposed.FLOATING_DETAIL_MIN_BODY,
    exposed.RAIL_WIDTH + exposed.LEFT_PANEL_WIDTH + exposed.DETAIL_PANEL_WIDTH + exposed.MATRIX_MIN_WIDTH,
  )
})

test('窄于分界就浮层：整好等于分界时并排', () => {
  const min = exposed.FLOATING_DETAIL_MIN_BODY
  assert.equal(exposed.needsFloatingDetail(min - 1), true)
  assert.equal(exposed.needsFloatingDetail(min), false)
  assert.equal(exposed.needsFloatingDetail(min + 1), false)
})

test('真机案例：1032 CSS 像素（150% 缩放下的 1548 物理像素）必须浮层', () => {
  assert.equal(exposed.needsFloatingDetail(1032), true)
  // 旧判据会把它当成「够宽」（1548 ≥ 1500），这正是 bug 的来源。
  assert.equal(1548 < 1500, false)
})

test('大屏并排，宽度未知时一律浮层（宁可盖住也不挤坏矩阵）', () => {
  assert.equal(exposed.needsFloatingDetail(2400), false)
  assert.equal(exposed.needsFloatingDetail(0), true)
  assert.equal(exposed.needsFloatingDetail(NaN), true)
  assert.equal(exposed.needsFloatingDetail(undefined), true)
  assert.equal(exposed.needsFloatingDetail(-10), true)
})

test('源码：判据改成容器宽度，不再有 NARROW_VIEWPORT 魔法数', () => {
  assert.equal(/NARROW_VIEWPORT/.test(source), false, 'NARROW_VIEWPORT 应已删除')
  assert.equal(/useViewportWidth/.test(source), false, 'useViewportWidth 应已删除')
  assert.ok(/const narrowViewport = needsFloatingDetail\(bodyWidth\)/.test(source))
})

test('源码：mainBody 挂 ref，宽度来自 ResizeObserver', () => {
  assert.ok(/ref: bodyRef/.test(source), 'mainBody 必须挂 ref，否则 ref.current 为 null')
  assert.ok(/new ResizeObserver\(/.test(source), '应优先用 ResizeObserver')
  assert.ok(/getBoundingClientRect\(\)\.width/.test(source))
  // 退路也要在：没有 ResizeObserver 的环境靠 window.resize。
  assert.ok(/addEventListener\('resize', read\)/.test(source))
})
