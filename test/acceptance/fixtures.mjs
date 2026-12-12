/**
 * 验收夹具：不读生产 cards.json，全部在临时实例的 data/cards.json 里现造。
 *
 * 干什么：fixtureFor(group) 返回该组的最小合法配置（页面 + 控件原型），
 *         run.mjs 每组开跑前把它写进 .tmp/data/cards.json，保证组间互不污染。
 * 什么时候用：只给 test/acceptance 下的 acc_*.mjs 用；不要拿它写生产数据。
 * 什么时候别用：不要把它当示例配置发布——里面的 id / 标题是测试专用的。
 * 常见坑：
 *   - 卡片标题必须唯一，且不能和用例里新建的卡重名（否则菜单/断言会选错卡）；
 *   - 状态灯的端口用 DECK_PORT（隔离实例），别写生产 7788；
 *   - 控件的 gx/gy/gw/gh 显式写好，别让布局算法替测试决定几何。
 */
const PORT = Number(process.env.DECK_PORT || 7810);

const pages = () => [{ id: 'main', title: '主页' }, { id: 'tools', title: '工具' }];

const card = (id, title, page, gx, gy, gw, gh, widgets = [], extra = {}) => ({
  id, title, desc: '', page, gx, gy, gw, gh, size: 'm', widgets, ...extra,
});

const btn = (label, line, gx, gy, gw = 12, extra = {}) => ({
  type: 'button', label, span: 'full', gx, gy, gw, gh: 1,
  run: { kind: 'cmd', line, ...(extra.danger ? { danger: true } : {}) },
});

const status = (gx = 0, gy = 1, gw = 12) => ({
  type: 'status', label: `端口 ${PORT}`, probe: { kind: 'port', port: PORT }, interval: 1, gx, gy, gw, gh: 1,
});

const toggle = (gx = 0, gy = 2, gw = 6) => ({
  type: 'toggle', label: '开关', onLabel: '已启动', offLabel: '已停止', interval: 3,
  probe: { kind: 'port', port: PORT },
  on: { kind: 'cmd', line: 'echo on' }, off: { kind: 'cmd', line: 'echo off' },
  gx, gy, gw, gh: 1,
});

function baseCard(title = '验收-底卡') {
  return card('fx-base', title, 'main', 0, 0, 4, 3, [btn('底卡按钮', 'echo base', 0, 1)]);
}

function fixtureFor(group) {
  const g = String(group || 'A').toUpperCase();
  const p = pages();
  let cards;
  if (g === 'B') {
    cards = [
      card('fx-blank', '验收-空白', 'main', 0, 0, 6, 2, []),
      card('fx-status', '验收-状态灯', 'main', 6, 0, 6, 3, [status()]),
      card('fx-switch', '验收-开关', 'main', 0, 3, 6, 4, [status(), toggle(), btn('开关按钮', 'echo sw', 0, 3, 6)]),
      card('fx-title', '验收-标题', 'main', 6, 3, 6, 2, []),
    ];
  } else if (g === 'C') {
    cards = [
      card('fx-side', '验收-并排', 'main', 0, 0, 6, 4, [btn('A', 'echo a', 0, 1, 6), btn('B', 'echo b', 6, 1, 6)]),
      card('fx-status', '验收-状态灯', 'main', 6, 0, 6, 3, [status()]),
    ];
  } else if (g === 'D') {
    cards = [card('fx-side', '验收-并排', 'main', 0, 0, 6, 4, [btn('A', 'echo a', 0, 1, 6), btn('B', 'echo b', 6, 1, 6)])];
  } else if (g === 'E') {
    cards = [card('fx-run', '验收-运行', 'main', 0, 0, 6, 6, [
      btn('验收echo', 'echo deck-acceptance-ok', 0, 1),
      btn('危险echo', 'echo DANGER-RAN', 0, 2, 12, { danger: true }),
      btn('慢命令', 'ping -n 5 127.0.0.1 >nul', 0, 3),
    ])];
  } else if (g === 'F') {
    cards = [baseCard()];
  } else if (g === 'G') {
    cards = [
      card('fx-title', '验收-标题', 'main', 0, 0, 6, 2, []),
      card('fx-base', '验收-底卡', 'main', 6, 0, 4, 3, [btn('底卡按钮', 'echo base', 0, 1)]),
    ];
  } else if (g === 'I') {
    cards = [
      card('fx-run', '验收-运行', 'main', 0, 0, 6, 6, [
        btn('验收echo', 'echo deck-acceptance-ok', 0, 1),
        btn('危险echo', 'echo DANGER-RAN', 0, 2, 12, { danger: true }),
        btn('慢命令', 'ping -n 5 127.0.0.1 >nul', 0, 3),
      ]),
      card('fx-title', '验收-标题', 'main', 6, 0, 6, 2, []),
    ];
  } else if (g === 'Z') {
    // Z 组要拖标题：留一张空标题卡在左上角，gx/gy 由 Z8 自己写好并还原
    cards = [
      card('fx-title', '验收-标题', 'main', 0, 0, 6, 2, []),
      card('fx-zoom', '验收-缩放', 'main', 6, 0, 6, 4, [btn('缩放按钮', 'echo zoom', 0, 1)]),
    ];
  } else {
    // A 组：只需要一张底卡把页面撑起来，其余都由用例现场新建
    cards = [baseCard()];
  }
  return { version: 1, pages: p, cards };
}

export { fixtureFor, PORT };
