/**
 * 卡片台 · 控件编辑表单
 * 把「控件 JSON」变成一组输入框：状态灯填端口、开关填脚本、滑杆填范围与绑定目标。
 * 只做常见字段，没覆盖到的还可以走卡片 ⚙ 里的 JSON。
 */
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const setPath = (obj, path, value) => {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  const last = keys[keys.length - 1];
  if (value === '' || value === undefined) delete cur[last];
  else cur[last] = value;
};

const RUN_KINDS = [
  ['open', '打开网址或文件'], ['ps', 'PowerShell 脚本'], ['py', 'Python 脚本'], ['exe', '程序'], ['cmd', '命令行'], ['http', 'HTTP 请求'],
];

/** 每种控件只列它用得上的字段 */
const SCHEMA = {
  status: [
    { path: 'label', label: '名字', type: 'text' },
    { path: 'probe.kind', label: '探测方式', type: 'select', options: [['port', '端口'], ['http', '网址'], ['proc', '进程'], ['file', '文件']] },
    { path: 'probe.port', label: '端口', type: 'number', hint: '探测=端口时填' },
    { path: 'probe.url', label: '网址', type: 'text', hint: '探测=网址时填，如 http://127.0.0.1:8188/' },
    { path: 'probe.image', label: '进程名', type: 'text', hint: '探测=进程时填，如 notepad.exe' },
    { path: 'probe.path', label: '文件路', type: 'text', hint: '探测=文件时填' },
    { path: 'interval', label: '刷新秒', type: 'number', hint: '默认 5 秒' },
  ],
  toggle: [
    { path: 'onLabel', label: '开着的文字', type: 'text', hint: '例如「已启动」' },
    { path: 'offLabel', label: '关着的文字', type: 'text', hint: '例如「已停止」' },
    { path: 'confirm', label: '点之前先确认', type: 'checkbox' },
    { path: 'probe.kind', label: '跟着谁变', type: 'select', options: [['', '不跟（纯手动）'], ['port', '端口'], ['http', '网址'], ['proc', '进程'], ['file', '文件']] },
    { path: 'probe.port', label: '端口', type: 'number', hint: '跟着端口变时填，比如画师 8188' },
    { path: 'probe.image', label: '进程名', type: 'text' },
    { path: 'probe.url', label: '网址', type: 'text' },
    { path: 'interval', label: '刷新秒', type: 'number', hint: '默认 5 秒' },
    { path: 'on', label: '打开时跑', type: 'run' },
    { path: 'off', label: '关闭时跑', type: 'run' },
  ],
  button: [
    { path: 'label', label: '按钮文字', type: 'text' },
    { path: 'primary', label: '主按钮（紫色）', type: 'checkbox' },
    { path: 'danger', label: '危险样式', type: 'checkbox' },
    { path: 'confirm', label: '点之前先确认', type: 'checkbox' },
    { path: 'run', label: '点了跑什么', type: 'run' },
  ],
  radio: [
    { path: 'label', label: '名字', type: 'text' },
    { path: 'value', label: '当前值', type: 'text' },
    { path: 'optionsText', label: '选项', type: 'textarea', hint: '每行一个：显示名=值，例如 大=big' },
    { path: 'run', label: '选了以后跑', type: 'run' },
  ],
  slider: [
    { path: 'label', label: '名字', type: 'text' },
    { path: 'min', label: '最小', type: 'number' },
    { path: 'max', label: '最大', type: 'number' },
    { path: 'step', label: '步长', type: 'number' },
    { path: 'value', label: '当前值', type: 'number' },
    { path: 'run', label: '点「执行」跑什么（要用 {{value}} 就写数字）', type: 'run' },
  ],
  text: [
    { path: 'placeholder', label: '提示字', type: 'text' },
    { path: 'button', label: '回车/按钮文字', type: 'text' },
    { path: 'binding.kind', label: '写到哪里', type: 'select', options: [['', '不写'], ['file', 'JSON 文件'], ['http', 'http 请求']] },
    { path: 'binding.path', label: '目标文件', type: 'text' },
    { path: 'binding.key', label: '写入键名', type: 'text' },
    { path: 'binding.url', label: '目标网址', type: 'text' },
    { path: 'run', label: '提交后跑脚本', type: 'run' },
  ],
  form: [
    { path: 'submitLabel', label: '提交按钮', type: 'text' },
    { path: 'fieldsText', label: '字段', type: 'textarea', hint: '每行一个：名字=显示名=默认值，例如 song=歌名=雨爱' },
    { path: 'run', label: '提交后跑脚本', type: 'run' },
  ],
  log: [
    { path: 'lines', label: '显示几行', type: 'number' },
    { path: 'interval', label: '刷新秒', type: 'number' },
  ],
  ports: [
    { path: 'label', label: '名字', type: 'text' },
    { path: 'portsText', label: '端口', type: 'textarea', hint: '逗号或空格分开，例如 8188, 9880, 13001' },
    { path: 'interval', label: '刷新秒', type: 'number', hint: '默认 5 秒' },
  ],
  divider: [{ path: 'label', label: '小标题', type: 'text' }],
};

/* 把数组/对象压成可编辑文本 */
function toText(widget, path) {
  if (path === 'optionsText') {
    return (widget.options || []).map((o) => `${o.label ?? o.value}=${o.value}`).join('\n');
  }
  if (path === 'fieldsText') {
    return (widget.fields || []).map((f) => `${f.name}=${f.label ?? f.name}=${f.default ?? ''}`).join('\n');
  }
  if (path === 'portsText') {
    return (widget.ports || []).join(', ');
  }
  const v = getPath(widget, path);
  if (Array.isArray(v)) return v.join(' ');
  if (v === undefined || v === null) return '';
  return String(v);
}

function fromText(text, path, widget) {
  if (path === 'optionsText') {
    widget.options = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [label, value] = l.includes('=') ? l.split('=') : [l, l];
      return { label: label.trim(), value: (value ?? label).trim() };
    });
    return;
  }
  if (path === 'fieldsText') {
    widget.fields = text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [name, label, def] = l.split('=');
      return { name: (name || '').trim(), label: (label || name || '').trim(), default: (def ?? '').trim() };
    });
    return;
  }
  if (path === 'portsText') {
    widget.ports = String(text || '').split(/[,\s]+/).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
    return;
  }
  setPath(widget, path, text);
}

function argList(v) {
  return Array.isArray(v) ? v.join(' ') : '';
}

/** 生成表单；返回 {el, read()} */
export function buildWidgetForm(widget, { runKinds = RUN_KINDS } = {}) {
  const w = JSON.parse(JSON.stringify(widget));
  const form = el('div', 'wform');
  const schema = SCHEMA[w.type] || [];

  for (const f of schema) {
    if (f.type === 'run') {
      const fs = el('fieldset', 'runbox');
      fs.appendChild(el('legend', '', f.label));
      const kind = el('select');
      for (const [k, label] of runKinds) {
        const o = el('option', '', `${label}（${k}）`);
        o.value = k;
        if ((getPath(w, `${f.path}.kind`) || 'cmd') === k) o.selected = true;
        kind.appendChild(o);
      }
      const target = el('input'); target.type = 'text';
      target.placeholder = '网址（http://127.0.0.1:8188/）或 文件/文件夹绝对路径；可用 {{value}}';
      target.value = getPath(w, `${f.path}.target`) || '';
      const script = el('input'); script.type = 'text'; script.placeholder = '脚本绝对路径（ps/py）'; script.value = getPath(w, `${f.path}.script`) || '';
      const cmd = el('input'); cmd.type = 'text'; cmd.placeholder = '程序名或完整路径（exe）'; cmd.value = getPath(w, `${f.path}.cmd`) || '';
      const line = el('input'); line.type = 'text'; line.placeholder = '命令行（cmd）'; line.value = getPath(w, `${f.path}.line`) || '';
      const args = el('input'); args.type = 'text'; args.placeholder = '参数，空格分开；可用 {{value}}'; args.value = argList(getPath(w, `${f.path}.args`));
      const timeout = el('input'); timeout.type = 'number'; timeout.placeholder = '超时毫秒（留空默认）'; timeout.value = getPath(w, `${f.path}.timeout`) || '';
      const method = el('select');
      for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
        const o = el('option', '', m); o.value = m;
        if ((getPath(w, `${f.path}.method`) || 'GET') === m) o.selected = true;
        method.appendChild(o);
      }
      const url = el('input'); url.type = 'text'; url.placeholder = 'http://127.0.0.1:8188/prompt'; url.value = getPath(w, `${f.path}.url`) || '';
      const bodyIn = el('textarea'); bodyIn.rows = 3; bodyIn.placeholder = '请求体（JSON），可用 {{字段}} 占位'; bodyIn.value = getPath(w, `${f.path}.body`) || '';
      // 每行只在自己的动作类型下显示，免得一堆空框不知道填哪个
      const mkRow = (label, input, when) => {
        const row = el('div', 'wrow');
        row.dataset.when = when || '*';
        row.append(el('span', 'label', label), input);
        return row;
      };
      const rows = [
        mkRow('类型', kind, '*'),
        mkRow('打开什么', target, 'open'),
        mkRow('脚本', script, 'ps py'),
        mkRow('程序', cmd, 'exe'),
        mkRow('命令', line, 'cmd'),
        mkRow('参数', args, 'ps py exe'),
        mkRow('网址', url, 'http'),
        mkRow('HTTP 方法', method, 'http'),
        mkRow('请求体', bodyIn, 'http'),
        mkRow('超时', timeout, '*'),
      ];
      fs.append(...rows);
      fs.appendChild(el('div', 'hint', '「打开网址或文件」最常用于开网页、开文件夹、开程序；命令行/脚本/HTTP 按「类型」取用。'));
      const syncRows = () => {
        const k = kind.value;
        for (const r of rows) {
          const when = r.dataset.when || '*';
          r.style.display = (when === '*' || when.split(' ').includes(k)) ? '' : 'none';
        }
      };
      kind.onchange = syncRows;
      syncRows();

      form.appendChild(fs);
      fs.dataset.kind = f.path;
      fs._read = () => {
        if (kind.value === 'open') {
          const spec = { kind: 'open' };
          if (target.value.trim()) spec.target = target.value.trim();
          if (timeout.value) spec.timeout = Number(timeout.value);
          return spec;
        }
        if (kind.value === 'http') {
          const spec = { kind: 'http', method: method.value, url: url.value.trim() };
          if (bodyIn.value.trim()) spec.body = bodyIn.value.trim();
          if (timeout.value) spec.timeout = Number(timeout.value);
          return spec;
        }
        const spec = { kind: kind.value };
        if (script.value.trim()) spec.script = script.value.trim();
        if (cmd.value.trim()) spec.cmd = cmd.value.trim();
        if (line.value.trim()) spec.line = line.value.trim();
        if (args.value.trim()) spec.args = args.value.trim().match(/"[^"]*"|\S+/g).map((s) => s.replace(/^"|"$/g, ''));
        if (timeout.value) spec.timeout = Number(timeout.value);
        return spec;
      };
      continue;
    }

    const row = el('div', 'wrow');
    row.appendChild(el('span', 'label', f.label));
    let input;
    if (f.type === 'select') {
      input = el('select');
      for (const [v, label] of f.options) {
        const o = el('option', '', label);
        o.value = v;
        if ((getPath(w, f.path) ?? '') === v) o.selected = true;
        input.appendChild(o);
      }
    } else if (f.type === 'checkbox') {
      input = el('input');
      input.type = 'checkbox';
      input.checked = Boolean(getPath(w, f.path));
    } else if (f.type === 'textarea') {
      input = el('textarea');
      input.rows = Math.max(2, toText(w, f.path).split('\n').length);
      input.value = toText(w, f.path);
    } else {
      input = el('input');
      input.type = f.type === 'number' ? 'number' : 'text';
      input.value = toText(w, f.path);
    }
    if (f.hint) input.title = f.hint;
    input.dataset.path = f.path;
    input.dataset.kind = f.type;
    row.appendChild(input);
    if (f.hint) row.appendChild(el('span', 'hint', f.hint));
    form.appendChild(row);
  }


/** 按钮组：一个按钮一行，逐项改名字/类型/目标，不用碰 JSON */
function buildItemsEditor(w) {
  const box = el('div', 'items');
  const items = Array.isArray(w.items) ? w.items : (w.items = []);
  const targetOf = (it) => {
    const r = it.run || {};
    if (r.kind === 'http') return r.url || '';
    if (r.kind === 'cmd') return r.line || '';
    return r.script || r.cmd || r.target || '';
  };
  const redraw = () => {
    box.textContent = '';
    items.forEach((it, i) => {
      const row = el('div', 'itemrow');
      const name = el('input', '');
      name.type = 'text';
      name.placeholder = '按钮文字';
      name.value = it.label || '';
      name.oninput = () => { it.label = name.value; };

      const kind = el('select');
      for (const [k, label] of RUN_KINDS) {
        const o = el('option', '', label);
        o.value = k;
        kind.appendChild(o);
      }
      kind.value = (it.run && it.run.kind) || 'cmd';

      const tgt = el('input', '');
      tgt.type = 'text';
      tgt.placeholder = '脚本路径 / 命令 / 网址';
      tgt.value = targetOf(it);
      const apply = () => {
        const k = kind.value;
        it.run = it.run || {};
        it.run.kind = k;
        const v = tgt.value.trim();
        if (k === 'http') { it.run.url = v; delete it.run.script; delete it.run.cmd; delete it.run.target; }
        else if (k === 'cmd') { it.run.line = v; delete it.run.script; delete it.run.cmd; delete it.run.target; }
        else { it.run.script = v; if (k === 'exe') { it.run.cmd = v; } delete it.run.line; }
      };
      tgt.oninput = apply;
      kind.onchange = () => { if (it.run) delete it.run.script, delete it.run.cmd, delete it.run.target, delete it.run.line, delete it.run.url; apply(); };

      row.appendChild(name);
      row.appendChild(kind);
      row.appendChild(tgt);

      if (window.fishdeck && window.fishdeck.pickFile) {
        const browse = el('button', 'ghost', '…');
        browse.title = '选文件';
        browse.onclick = async () => {
          const picked = await window.fishdeck.pickFile({});
          const first = Array.isArray(picked) ? picked[0] : picked;
          if (!first) return;
          tgt.value = first;
          apply();
        };
        row.appendChild(browse);
      }

      const up = el('button', 'ghost', '↑');
      up.title = '上移';
      up.onclick = () => { if (i > 0) { items.splice(i - 1, 0, items.splice(i, 1)[0]); redraw(); } };
      const del = el('button', 'ghost', '✕');
      del.title = '删掉这个按钮';
      del.onclick = () => { items.splice(i, 1); redraw(); };
      row.appendChild(up);
      row.appendChild(del);
      box.appendChild(row);
    });
    const add = el('button', 'ghost', '＋ 加一个按钮');
    add.onclick = () => { items.push({ label: '按钮', run: { kind: 'cmd', line: 'echo hi' } }); redraw(); };
    box.appendChild(add);
  };
  redraw();
  return box;
}

/** 快捷方式：一行一条，只填名字/地址/参数，不用碰 JSON */
function buildShortcutEditor(w) {
  const box = el('div', 'items');
  const items = Array.isArray(w.items) ? w.items : (w.items = []);
  const redraw = () => {
    box.textContent = '';
    items.forEach((it, i) => {
      const row = el('div', 'itemrow');
      const name = el('input');
      name.type = 'text';
      name.placeholder = '名字（卡片上显示的）';
      name.value = it.name || '';
      name.oninput = () => { it.name = name.value; };

      const tgt = el('input');
      tgt.type = 'text';
      tgt.placeholder = '网址 / 文件 / 文件夹 / 程序';
      tgt.value = it.target || '';
      tgt.oninput = () => { it.target = tgt.value.trim(); };

      const args = el('input');
      args.type = 'text';
      args.placeholder = '参数（可留空）';
      args.value = Array.isArray(it.args) ? it.args.join(' ') : '';
      args.oninput = () => {
        const v = args.value.trim();
        if (v) it.args = v.match(/"[^"]*"|\S+/g).map((s) => s.replace(/^"|"$/g, ''));
        else delete it.args;
      };

      const show = el('label', 'mini');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = it.show !== false;
      cb.onchange = () => { if (cb.checked) delete it.show; else it.show = false; };
      show.append(cb, el('span', '', '显示窗口'));
      row.append(name, tgt, args, show);

      if (window.fishdeck && window.fishdeck.pickFile) {
        const browse = el('button', 'ghost', '…');
        browse.title = '选文件或文件夹';
        browse.onclick = async () => {
          const picked = await window.fishdeck.pickFile({});
          const first = Array.isArray(picked) ? picked[0] : picked;
          if (!first) return;
          tgt.value = first;
          it.target = first;
        };
        row.appendChild(browse);
      }

      const up = el('button', 'ghost', '↑');
      up.title = '上移';
      up.onclick = () => { if (i > 0) { items.splice(i - 1, 0, items.splice(i, 1)[0]); redraw(); } };
      const del = el('button', 'ghost', '✕');
      del.title = '删掉这条';
      del.onclick = () => { items.splice(i, 1); redraw(); };
      row.append(up, del);
      box.appendChild(row);
    });
    const add = el('button', 'ghost', '＋ 加一个快捷方式');
    add.onclick = () => { items.push({ name: '新快捷方式', target: '' }); redraw(); };
    box.appendChild(add);
  };
  redraw();
  return box;
}

  if (w.type === 'buttons') form.appendChild(buildItemsEditor(w));
  if (w.type === 'shortcuts') form.appendChild(buildShortcutEditor(w));

  // 通用字段：所有控件都能设「占几格」和「结果在哪显示」
  const common = [
    { path: 'resultMode', label: '结果显示', type: 'select', options: [['', '跟卡片走'], ['inline', '卡片内'], ['popup', '弹窗']] },
  ];
  for (const f of common) {
    const row = el('div', 'wrow');
    row.appendChild(el('span', 'label', f.label));
    const input = el('select');
    for (const [v, label] of f.options) {
      const o = el('option', '', label); o.value = v;
      if ((getPath(w, f.path) ?? '') === v) o.selected = true;
      input.appendChild(o);
    }
    input.dataset.path = f.path; input.dataset.kind = 'text';
    row.appendChild(input);
    form.appendChild(row);
  }

  const read = () => {
    const out = JSON.parse(JSON.stringify(w));
    for (const input of form.querySelectorAll('[data-path]')) {
      const path = input.dataset.path;
      if (input.dataset.kind === 'checkbox') {
        if (input.checked) setPath(out, path, true); else setPath(out, path, '');
      } else if (input.dataset.kind === 'number') {
        setPath(out, path, input.value === '' ? '' : Number(input.value));
      } else if (input.dataset.kind === 'textarea') {
        fromText(input.value, path, out);
      } else {
        fromText(input.value, path, out);
      }
    }
    for (const fs of form.querySelectorAll('.runbox')) {
      const spec = fs._read();
      if (Object.keys(spec).length > 1) setPath(out, fs.dataset.kind, spec);
      else setPath(out, fs.dataset.kind, '');
    }
    return out;
  };

  return { el: form, read };
}

/* 纯函数导出，给 node --test 用（不碰 DOM） */
export { getPath, setPath, toText, fromText };
