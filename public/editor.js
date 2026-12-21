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
    { path: 'probe.kind', label: '探测方式', type: 'select', options: [['port', '端口'], ['http', '网址'], ['proc', '进程'], ['file', '文件/心跳'], ['service', 'Windows 服务'], ['script', '脚本']] },
    { path: 'probe.port', label: '端口', type: 'number', hint: '探测=端口时填' },
    { path: 'probe.url', label: '网址', type: 'text', hint: '探测=网址时填，如 http://127.0.0.1:8080/' },
    { path: 'probe.image', label: '进程名', type: 'text', hint: '探测=进程时填，如 notepad.exe' },
    { path: 'probe.path', label: '文件/程序路径', type: 'text', hint: 'file：文件或目录路径；proc：可选，完整 exe 路径' },
    { path: 'probe.maxAge', label: '心跳上限秒', type: 'number', hint: 'file 用：文件多久没更新算异常；留空=只查是否存在' },
    { path: 'probe.cmd', label: '命令行包含', type: 'text', hint: 'proc 用：可选，按命令行子串匹配' },
    { path: 'probe.name', label: '服务名', type: 'text', hint: 'service 用：Windows 服务名（不是显示名），如 W32Time' },
    { path: 'probe.scriptKind', label: '脚本类型', type: 'select', options: [['ps', 'PowerShell'], ['py', 'Python'], ['exe', '程序'], ['cmd', '命令行']] },
    { path: 'probe.script', label: '脚本/程序/命令', type: 'text', hint: 'ps/py 填脚本路径，exe 填程序路径，cmd 填整条命令' },
    { path: 'probe.args', label: '脚本参数', type: 'text', hint: '空格分隔，可加引号' },
    { path: 'probe.timeout', label: '超时(ms)', type: 'number', hint: '默认 2000，最多 10000' },
    { path: 'probe.expect', label: '输出匹配', type: 'text', hint: 'stdout 需匹配的正则/关键字（不区分大小写）；留空只看退出码 0' },
    { path: 'interval', label: '刷新秒', type: 'number', min: 2, max: 60, hint: '2–60 秒，默认 5 秒' },
  ],
  toggle: [
    { path: 'label', label: '说明', type: 'text', hint: '图片皮肤时的提示/替代文字；可留空' },
    { path: 'onLabel', label: '开着的文字', type: 'text', hint: '例如「已启动」' },
    { path: 'offLabel', label: '关着的文字', type: 'text', hint: '例如「已停止」' },
    { path: 'onImage', label: '开时图片', type: 'imagefile', hint: '打开时显示的图片；和关时图片都留空就用原开关' },
    { path: 'offImage', label: '关时图片', type: 'imagefile', hint: '关闭时显示的图片；和开时图片都留空就用原开关' },
    { path: 'confirm', label: '点之前先确认', type: 'checkbox' },
    { path: 'probe.kind', label: '跟着谁变', type: 'select', options: [['', '不跟（纯手动）'], ['port', '端口'], ['http', '网址'], ['proc', '进程'], ['file', '文件/心跳'], ['service', 'Windows 服务'], ['script', '脚本']] },
    { path: 'probe.port', label: '端口', type: 'number', hint: '跟着端口变时填，比如本地服务 8080' },
    { path: 'probe.image', label: '进程名', type: 'text' },
    { path: 'probe.url', label: '网址', type: 'text' },
    { path: 'probe.path', label: '文件/程序路径', type: 'text' },
    { path: 'probe.maxAge', label: '心跳上限秒', type: 'number' },
    { path: 'probe.cmd', label: '命令行包含', type: 'text' },
    { path: 'probe.name', label: '服务名', type: 'text' },
    { path: 'probe.scriptKind', label: '脚本类型', type: 'select', options: [['ps', 'PowerShell'], ['py', 'Python'], ['exe', '程序'], ['cmd', '命令行']] },
    { path: 'probe.script', label: '脚本/程序/命令', type: 'text' },
    { path: 'probe.args', label: '脚本参数', type: 'text' },
    { path: 'probe.timeout', label: '超时(ms)', type: 'number' },
    { path: 'probe.expect', label: '输出匹配', type: 'text' },
    { path: 'interval', label: '刷新秒', type: 'number', min: 2, max: 60, hint: '2–60 秒，默认 5 秒' },
    { path: 'on', label: '打开时跑', type: 'run' },
    { path: 'off', label: '关闭时跑', type: 'run' },
  ],
  button: [
    { path: 'label', label: '按钮文字', type: 'text' },
    { path: 'image', label: '按钮图片', type: 'imagefile', hint: '图片路径或 http(s) 网址；留空显示文字' },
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
    { path: 'label', label: '执行标签', type: 'text', hint: '提交/执行时显示在结果里的名字；可留空' },
    { path: 'placeholder', label: '提示字', type: 'text' },
    { path: 'button', label: '回车/按钮文字', type: 'text' },
    { path: 'binding.kind', label: '写到哪里', type: 'select', options: [['', '不写'], ['file', 'JSON 文件'], ['http', 'http 请求']] },
    { path: 'binding.path', label: '目标文件', type: 'text' },
    { path: 'binding.key', label: '写入键名', type: 'text' },
    { path: 'binding.url', label: '目标网址', type: 'text' },
    { path: 'run', label: '提交后跑脚本', type: 'run' },
  ],
  image: [
    { path: 'label', label: '说明', type: 'text', hint: '显示在图片左下角，可留空' },
    { path: 'random', label: '随机图源', type: 'select', options: [['', '不用随机（用下面的地址）'], ['pixiv', 'Pixiv 随机（优先）'], ['picsum', 'Picsum 随机']] },
    { path: 'sourcesText', label: '图片地址', type: 'textarea', hint: '每行一个：本地绝对路径或 http(s) 网址；多张会按时轮换' },
    { path: 'interval', label: '刷新/轮换秒', type: 'number', hint: '0 或留空 = 不自动刷新' },
    { path: 'fit', label: '显示方式', type: 'select', options: [['contain', '完整显示'], ['cover', '填满裁剪'], ['fill', '拉伸填满']] },
    { path: 'radius', label: '圆角(px)', type: 'number', hint: '默认 8' },
    { path: 'click', label: '点击图片', type: 'select', options: [['lightbox', '放大预览'], ['open', '用系统打开'], ['none', '不响应']] },
  ],
  video: [
    { path: 'label', label: '说明', type: 'text', hint: '放大播放时的标题，可留空' },
    { path: 'source', label: '视频地址', type: 'videoFile', hint: '本地绝对路径或 http(s) 网址；支持 mp4/webm/m4v/mov/ogv' },
    { path: 'fit', label: '显示方式', type: 'select', options: [['contain', '完整显示'], ['cover', '填满裁剪'], ['fill', '拉伸填满']] },
    { path: 'loop', label: '循环播放', type: 'checkbox' },
    { path: 'muted', label: '静音', type: 'checkbox' },
    { path: 'autoplay', label: '自动播放', type: 'checkbox', hint: '浏览器会要求自动播放时静音' },
    { path: 'noControls', label: '隐藏控制条', type: 'checkbox', hint: '隐藏后点击视频播放/暂停，双击仍可放大' },
    { path: 'radius', label: '圆角(px)', type: 'number', hint: '默认 8' },
  ],
  web: [
    { path: 'label', label: '说明', type: 'text', hint: '显示在标题栏和放大窗口，可留空' },
    { path: 'url', label: '网址', type: 'text', hint: '必须 http:// 或 https:// 开头；站点禁止内嵌或要登录时点「独立窗口」打开' },
    { path: 'viewportW', label: '网页宽(px)', type: 'number', hint: '取景时先按这个宽度渲染网页，默认 1280' },
    { path: 'viewportH', label: '网页高(px)', type: 'number', hint: '默认 800' },
    { path: 'cropX', label: '取景 X', type: 'number', hint: '从网页左上角算的像素' },
    { path: 'cropY', label: '取景 Y', type: 'number' },
    { path: 'cropW', label: '取景宽', type: 'number', hint: '宽和高都填了才启用取景框；留空=完整网页；也可在放大窗口里拖框选' },
    { path: 'cropH', label: '取景高', type: 'number' },
    { path: 'fit', label: '显示方式', type: 'select', options: [['contain', '完整显示'], ['cover', '填满裁剪'], ['fill', '拉伸填满']] },
    { path: 'radius', label: '圆角(px)', type: 'number', hint: '默认 8' },
  ],
  view: [
    { path: 'label', label: '说明', type: 'text', hint: '显示在标题栏和放大窗口，可留空' },
    { path: 'view', label: '视图类型', type: 'select', options: [['web', '网页（取景框）'], ['image', '图片'], ['video', '视频'], ['text', '文本']] },
    { path: 'url', label: '网页网址', type: 'text', hint: 'view=web：必须 http:// 或 https:// 开头' },
    { path: 'text', label: '文本内容', type: 'textarea', hint: 'view=text 时显示的文字' },
    { path: 'sourcesText', label: '图片地址', type: 'textarea', hint: 'view=image：每行一个本地绝对路径或 http(s) 网址' },
    { path: 'random', label: '随机图源', type: 'select', options: [['', '不用随机（用上面的图片地址）'], ['pixiv', 'Pixiv 随机（优先）'], ['picsum', 'Picsum 随机']] },
    { path: 'source', label: '视频地址', type: 'videoFile', hint: 'view=video：本地绝对路径或 http(s) 网址' },
    { path: 'viewportW', label: '网页宽(px)', type: 'number', hint: 'view=web 取景时先按这个宽度渲染网页，默认 1280' },
    { path: 'viewportH', label: '网页高(px)', type: 'number', hint: '默认 800' },
    { path: 'cropX', label: '取景 X', type: 'number', hint: '从网页左上角算的像素' },
    { path: 'cropY', label: '取景 Y', type: 'number' },
    { path: 'cropW', label: '取景宽', type: 'number', hint: '宽和高都填了才启用取景框；留空=完整网页' },
    { path: 'cropH', label: '取景高', type: 'number' },
    { path: 'fit', label: '显示方式', type: 'select', options: [['contain', '完整显示'], ['cover', '填满裁剪'], ['fill', '拉伸填满']] },
    { path: 'radius', label: '圆角(px)', type: 'number', hint: '默认 8' },
  ],
  weather: [
    { path: 'label', label: '标题', type: 'text', hint: '显示在左上角，可留空（用城市名）' },
    { path: 'city', label: '城市', type: 'text', hint: '中文城市名，如 福州' },
    { path: 'radius', label: '圆角(px)', type: 'number', hint: '默认 8' },
  ],
  form: [
    { path: 'submitLabel', label: '提交按钮', type: 'text' },
    { path: 'useCardInputs', label: '用卡片参数', type: 'checkbox', hint: '勾选后表单直接用卡片级共享 inputs，不再单独维护字段' },
    { path: 'fieldsText', label: '字段', type: 'textarea', hint: '每行一个：名字=显示名=默认值，例如 name=名称=示例' },
    { path: 'run', label: '提交后跑脚本', type: 'run' },
  ],
  log: [
    { path: 'lines', label: '显示几行', type: 'number' },
    { path: 'interval', label: '刷新秒', type: 'number', min: 2, max: 60, hint: '2–60 秒，默认 8 秒' },
  ],
  ports: [
    { path: 'label', label: '名字', type: 'text' },
    { path: 'portsText', label: '端口', type: 'textarea', hint: '逗号或空格分开，例如 8080, 3000, 5000' },
    { path: 'interval', label: '刷新秒', type: 'number', min: 2, max: 60, hint: '2–60 秒，默认 5 秒' },
  ],
  divider: [{ path: 'label', label: '小标题', type: 'text' }],
};

/* 把数组/对象压成可编辑文本 */
function toText(widget, path) {
  if (path === 'optionsText') {
    return (widget.options || []).map((o) => `${o.label ?? o.value}=${o.value}`).join('\n');
  }
  if (path === 'fieldsText') {
    return (widget.fields || []).map((f) => {
      let line = `${f.name}=${f.label ?? f.name}=${f.default ?? ''}`;
      const extras = [];
      if (f.type && f.type !== 'text') extras.push(`type=${f.type}`);
      if (f.placeholder) extras.push(`placeholder=${f.placeholder}`);
      if (f.required) extras.push('required=1');
      if (Array.isArray(f.options) && f.options.length) {
        extras.push(`options=${f.options.map((o) => (o && typeof o === 'object' ? `${o.label ?? o.value}:${o.value ?? o.label}` : String(o))).join(',')}`);
      }
      if (f.min != null) extras.push(`min=${f.min}`);
      if (f.max != null) extras.push(`max=${f.max}`);
      if (f.step != null) extras.push(`step=${f.step}`);
      if (f.rows != null) extras.push(`rows=${f.rows}`);
      if (extras.length) line += '|' + extras.join('|');
      return line;
    }).join('\n');
  }
  if (path === 'portsText') {
    return (widget.ports || []).join(', ');
  }
  if (path === 'sourcesText') {
    const list = Array.isArray(widget.sources) ? widget.sources : (widget.src ? [widget.src] : []);
    return list.join('\n');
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
      const [mainPart, ...metaParts] = l.split('|');
      const [name, label, def] = mainPart.split('=');
      const f = { name: (name || '').trim(), label: (label || name || '').trim(), default: (def ?? '').trim() };
      for (const part of metaParts) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        const k = part.slice(0, i).trim();
        const v = part.slice(i + 1).trim();
        if (k === 'type' && v) f.type = v;
        else if (k === 'placeholder' && v) f.placeholder = v;
        else if (k === 'required') f.required = (v === '1' || v === 'true');
        else if (k === 'options' && v) {
          f.options = v.split(',').map((o) => o.trim()).filter(Boolean).map((o) => {
            const m = o.match(/^([^:=]+)[:=](.+)$/);
            return m ? { label: m[1].trim(), value: m[2].trim() } : { label: o, value: o };
          });
        } else if (['min', 'max', 'step', 'rows'].includes(k) && v !== '') f[k] = Number(v);
      }
      return f;
    });
    return;
  }
  if (path === 'portsText') {
    widget.ports = String(text || '').split(/[,\s]+/).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
    return;
  }
  if (path === 'sourcesText') {
    widget.sources = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    delete widget.src;
    return;
  }
  setPath(widget, path, text);
}

function argList(v) {
  return Array.isArray(v) ? v.join(' ') : '';
}

const STEP_KINDS = [
  ['open', '打开网址或文件'], ['ps', 'PowerShell 脚本'], ['py', 'Python 脚本'],
  ['exe', '程序'], ['cmd', '命令行'], ['http', 'HTTP 请求'], ['poll', '轮询等待'],
];

function isTaskSpec(spec) {
  return !!spec && (spec.kind === 'task' || (!spec.kind && Array.isArray(spec.steps)));
}

function argLineToArray(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : m[2]);
  return out;
}

function argLineQuoted(v) {
  const list = Array.isArray(v) ? v : (v ? [v] : []);
  return list.map((a) => {
    const s = String(a);
    return (/\s/.test(s) || s === '') ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
  }).join(' ');
}

function cleanStepForSave(st, index) {
  const kind = STEP_KINDS.some(([k]) => k === st.kind) ? st.kind : 'exe';
  const out = { kind };
  if (st.id && String(st.id).trim()) out.id = String(st.id).trim();
  if (st.label && String(st.label).trim()) out.label = String(st.label).trim();
  if (st.manual === true) out.manual = true;
  if (st.danger === true) out.danger = true;
  const copy = (keys) => {
    for (const k of keys) {
      const v = st[k];
      if (v !== undefined && v !== null && v !== '') out[k] = v;
    }
  };
  if (kind === 'open') copy(['target', 'timeout']);
  else if (kind === 'ps' || kind === 'py') copy(['script', 'args', 'timeout']);
  else if (kind === 'exe') copy(['cmd', 'args', 'timeout']);
  else if (kind === 'cmd') copy(['line', 'timeout']);
  else if (kind === 'http') copy(['url', 'method', 'body', 'headers', 'timeout']);
  else if (kind === 'poll') copy(['url', 'method', 'body', 'headers', 'intervalMs', 'timeoutMs', 'until', 'timeout']);
  return out;
}

/* 任务步骤编辑器：每一步就是一张小表单，按顺序从上到下执行 */
function buildTaskStepsEditor(taskSpec) {
  const box = el('div', 'taskbox');
  if (!Array.isArray(taskSpec.steps)) taskSpec.steps = [];
  const list = el('div', 'task-steps-edit');
  const dangerWrap = el('label', 'mini');
  const dangerCb = el('input');
  dangerCb.type = 'checkbox';
  dangerCb.checked = taskSpec.danger === true;
  dangerWrap.append(dangerCb, document.createTextNode(' 执行前先确认（danger）'));
  const add = el('button', 'ghost', '＋ 加一步');
  add.type = 'button';
  const hint = el('div', 'hint', '按顺序执行；勾「手动」的步骤会暂停等你接管。可用 {{fields.xxx}}、{{steps.步骤id.data.yyy}}、{{steps.步骤id.artifacts[0].path}}。');
  const tplRow = el('div', 'row');
  tplRow.style.flexWrap = 'wrap';
  tplRow.style.alignItems = 'center';
  const tplSel = el('select');
  tplSel.style.minWidth = '160px';
  const emptyTpl = el('option', '', '套用任务模板…');
  emptyTpl.value = '';
  tplSel.appendChild(emptyTpl);
  const applyTpl = el('button', 'ghost', '套用');
  applyTpl.type = 'button';
  const saveTpl = el('button', 'ghost', '存为任务模板…');
  saveTpl.type = 'button';
  const tplMsg = el('span', 'hint', '');
  tplRow.append(tplSel, applyTpl, saveTpl, tplMsg);
  let taskTemplates = [];
  const loadTaskTemplates = async (force = false) => {
    try {
      if (force || !taskTemplates.length) {
        const res = await fetch('/api/templates', { cache: 'no-store' });
        const obj = await res.json();
        taskTemplates = Array.isArray(obj.taskTemplates) ? obj.taskTemplates : [];
      }
      const keep = tplSel.value;
      tplSel.textContent = '';
      tplSel.appendChild(emptyTpl);
      for (const t of taskTemplates) {
        const o = el('option', '', `${t.name || '未命名模板'}（${(t.steps || []).length} 步）`);
        o.value = t.id;
        tplSel.appendChild(o);
      }
      if (keep && taskTemplates.some((t) => t.id === keep)) tplSel.value = keep;
    } catch (e) {
      tplMsg.textContent = `模板读取失败：${e.message}`;
    }
  };
  applyTpl.onclick = () => {
    const id = tplSel.value;
    if (!id) { tplMsg.textContent = '先选一个任务模板'; return; }
    const t = taskTemplates.find((x) => x.id === id);
    if (!t) return;
    taskSpec.steps = JSON.parse(JSON.stringify(t.steps || []));
    taskSpec.danger = t.danger === true;
    dangerCb.checked = t.danger === true;
    tplMsg.textContent = `已套用「${t.name || '模板'}」`;
    render();
  };
  saveTpl.onclick = async () => {
    const name = await (window.__fishdeckAskText
      ? window.__fishdeckAskText('任务模板名字（以后在步骤编辑器里可以套用）', taskSpec.label || '任务模板')
      : Promise.resolve(window.prompt('任务模板名字', taskSpec.label || '任务模板')));
    if (!name || !String(name).trim()) return;
    const normalized = JSON.parse(JSON.stringify(box._read()));
    const tpl = { id: `tt${Date.now()}`, name: String(name).trim(), steps: normalized.steps, danger: normalized.danger === true };
    try {
      const res = await fetch('/api/templates', { cache: 'no-store' });
      const obj = await res.json();
      const templates = Array.isArray(obj.templates) ? obj.templates : [];
      const taskTemplatesNext = Array.isArray(obj.taskTemplates) ? obj.taskTemplates : [];
      taskTemplatesNext.push(tpl);
      const put = await fetch('/api/templates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templates, taskTemplates: taskTemplatesNext }),
      });
      const got = await put.json();
      if (!put.ok || got.ok === false) throw new Error(got.error || `HTTP ${put.status}`);
      tplMsg.textContent = `已存为任务模板「${tpl.name}」`;
      await loadTaskTemplates(true);
    } catch (e) {
      tplMsg.textContent = `保存失败：${e.message}`;
    }
  };

  const render = () => {
    list.textContent = '';
    taskSpec.steps.forEach((st, i) => {
      if (!st || typeof st !== 'object') { taskSpec.steps[i] = { kind: 'exe' }; st = taskSpec.steps[i]; }
      const sb = el('div', 'stepbox');
      const head = el('div', 'stephead');
      head.appendChild(el('span', 'stepnum', `步骤 ${i + 1}`));
      const idIn = el('input');
      idIn.type = 'text';
      idIn.placeholder = `id（留空 s${i + 1}）`;
      idIn.title = '步骤 id；后续模板里用 {{steps.这个id.data.xxx}} 引用它的输出';
      idIn.value = st.id || '';
      idIn.oninput = () => { if (idIn.value.trim()) st.id = idIn.value.trim(); else delete st.id; };
      const labelIn = el('input');
      labelIn.type = 'text';
      labelIn.placeholder = '这一步的说明';
      labelIn.value = st.label || '';
      labelIn.oninput = () => { if (labelIn.value.trim()) st.label = labelIn.value.trim(); else delete st.label; };
      const kindSel = el('select');
      for (const [k, l] of STEP_KINDS) {
        const o = el('option', '', `${l}（${k}）`);
        o.value = k;
        kindSel.appendChild(o);
      }
      if (!STEP_KINDS.some(([k]) => k === st.kind)) st.kind = 'exe';
      kindSel.value = st.kind;
      const manualLabel = el('label', 'mini');
      const manualCb = el('input');
      manualCb.type = 'checkbox';
      manualCb.checked = st.manual === true;
      manualCb.onchange = () => { if (manualCb.checked) st.manual = true; else delete st.manual; };
      manualLabel.append(manualCb, document.createTextNode('手动'));
      const up = el('button', 'ghost', '↑'); up.type = 'button'; up.disabled = i === 0;
      up.onclick = () => { [taskSpec.steps[i - 1], taskSpec.steps[i]] = [taskSpec.steps[i], taskSpec.steps[i - 1]]; render(); };
      const down = el('button', 'ghost', '↓'); down.type = 'button'; down.disabled = i === taskSpec.steps.length - 1;
      down.onclick = () => { [taskSpec.steps[i + 1], taskSpec.steps[i]] = [taskSpec.steps[i], taskSpec.steps[i + 1]]; render(); };
      const del = el('button', 'ghost danger', '×'); del.type = 'button';
      del.onclick = () => { taskSpec.steps.splice(i, 1); render(); };
      head.append(idIn, labelIn, kindSel, manualLabel, up, down, del);
      sb.appendChild(head);

      const mkInp = (ph) => { const x = el('input'); x.type = 'text'; x.placeholder = ph || ''; return x; };
      const targetIn = mkInp('路径或网址'); targetIn.value = st.target || '';
      targetIn.oninput = () => { if (targetIn.value.trim()) st.target = targetIn.value.trim(); else delete st.target; };
      const scriptIn = mkInp('脚本绝对路径'); scriptIn.value = st.script || '';
      scriptIn.oninput = () => { if (scriptIn.value.trim()) st.script = scriptIn.value.trim(); else delete st.script; };
      const cmdIn = mkInp('程序名或完整路径'); cmdIn.value = st.cmd || '';
      cmdIn.oninput = () => { if (cmdIn.value.trim()) st.cmd = cmdIn.value.trim(); else delete st.cmd; };
      const lineIn = mkInp('命令行'); lineIn.value = st.line || '';
      lineIn.oninput = () => { if (lineIn.value.trim()) st.line = lineIn.value.trim(); else delete st.line; };
      const argsIn = mkInp('参数，空格分开；可用 {{value}}'); argsIn.value = argLineQuoted(st.args);
      argsIn.oninput = () => { const args = argLineToArray(argsIn.value); if (args.length) st.args = args; else delete st.args; };
      const urlIn = mkInp('http://127.0.0.1:8080/api'); urlIn.value = st.url || '';
      urlIn.oninput = () => { if (urlIn.value.trim()) st.url = urlIn.value.trim(); else delete st.url; };
      const methodSel = el('select');
      for (const m of ['GET', 'POST', 'PUT', 'DELETE']) { const o = el('option', '', m); o.value = m; methodSel.appendChild(o); }
      methodSel.value = String(st.method || 'GET').toUpperCase();
      methodSel.onchange = () => { if (methodSel.value !== 'GET') st.method = methodSel.value; else delete st.method; };
      const bodyIn = el('textarea');
      bodyIn.rows = 3;
      bodyIn.placeholder = '请求体（JSON 字符串或文本），可用 {{字段}} 占位';
      bodyIn.value = st.body == null ? '' : (typeof st.body === 'string' ? st.body : JSON.stringify(st.body, null, 2));
      bodyIn.oninput = () => { if (bodyIn.value.trim()) st.body = bodyIn.value; else delete st.body; };
      const timeoutIn = el('input'); timeoutIn.type = 'number'; timeoutIn.placeholder = '默认 180000（轮询默认 60000）'; timeoutIn.value = st.timeout ?? '';
      timeoutIn.oninput = () => { if (timeoutIn.value === '') delete st.timeout; else st.timeout = Number(timeoutIn.value); };
      const intervalIn = el('input'); intervalIn.type = 'number'; intervalIn.placeholder = '默认 1000'; intervalIn.value = st.intervalMs ?? '';
      intervalIn.oninput = () => { if (intervalIn.value === '') delete st.intervalMs; else st.intervalMs = Number(intervalIn.value); };
      const pollTimeoutIn = el('input'); pollTimeoutIn.type = 'number'; pollTimeoutIn.placeholder = '默认 180000'; pollTimeoutIn.value = st.timeoutMs ?? '';
      pollTimeoutIn.oninput = () => { if (pollTimeoutIn.value === '') delete st.timeoutMs; else st.timeoutMs = Number(pollTimeoutIn.value); };
      const untilIn = mkInp('例如 data.done 或 image'); untilIn.value = st.until || '';
      untilIn.oninput = () => { if (untilIn.value.trim()) st.until = untilIn.value.trim(); else delete st.until; };

      const rows = [];
      const addRow = (labelText, ctrl, when) => {
        const row = el('div', 'wrow');
        row.dataset.when = when || '*';
        row.append(el('span', 'label', labelText), ctrl);
        sb.appendChild(row);
        rows.push(row);
      };
      addRow('打开什么', targetIn, 'open');
      addRow('脚本', scriptIn, 'ps py');
      addRow('程序', cmdIn, 'exe');
      addRow('命令', lineIn, 'cmd');
      addRow('参数', argsIn, 'ps py exe');
      addRow('网址', urlIn, 'http poll');
      addRow('HTTP 方法', methodSel, 'http poll');
      addRow('请求体', bodyIn, 'http poll');
      addRow('超时(ms)', timeoutIn, 'open ps py exe cmd http poll');
      addRow('轮询间隔(ms)', intervalIn, 'poll');
      addRow('轮询超时(ms)', pollTimeoutIn, 'poll');
      addRow('完成条件(until)', untilIn, 'poll');
      const sync = () => {
        const k = kindSel.value;
        for (const r of rows) {
          const w = r.dataset.when || '*';
          r.style.display = (w === '*' || w.split(' ').includes(k)) ? '' : 'none';
        }
      };
      kindSel.onchange = () => { st.kind = kindSel.value; sync(); };
      sync();
      list.appendChild(sb);
    });
  };
  add.onclick = () => { taskSpec.steps.push({ kind: 'exe' }); render(); };
  const addRow = el('div', 'row');
  addRow.appendChild(add);
  box.append(hint, tplRow, list, addRow, dangerWrap);
  box._read = () => {
    const out = { kind: 'task', steps: taskSpec.steps.map((st, i) => cleanStepForSave(st, i)) };
    if (dangerCb.checked) out.danger = true;
    return out;
  };
  render();
  loadTaskTemplates();
  return box;
}

function buildRunFieldset(w, path, label, runKinds) {
  const spec = getPath(w, path) || {};
  const task = isTaskSpec(spec);
  const taskSpec = task ? JSON.parse(JSON.stringify(spec)) : { kind: 'task', steps: [] };
  const fs = el('fieldset', 'runbox');
  fs.dataset.kind = path;
  fs.appendChild(el('legend', '', label));
  const kind = el('select');
  const kinds = [...runKinds];
  if (!kinds.some(([k]) => k === 'task')) kinds.push(['task', '多步任务']);
  for (const [k, l] of kinds) {
    const o = el('option', '', `${l}（${k}）`);
    o.value = k;
    if ((task ? 'task' : (spec.kind || 'cmd')) === k) o.selected = true;
    kind.appendChild(o);
  }

  const target = el('input'); target.type = 'text';
  target.placeholder = '网址（http://127.0.0.1:8080/）或 文件/文件夹绝对路径；可用 {{value}}';
  target.value = task ? '' : (spec.target || '');
  const script = el('input'); script.type = 'text'; script.placeholder = '脚本绝对路径（ps/py）';
  script.value = task ? '' : (spec.script || '');
  const cmd = el('input'); cmd.type = 'text'; cmd.placeholder = '程序名或完整路径（exe）';
  cmd.value = task ? '' : (spec.cmd || '');
  const line = el('input'); line.type = 'text'; line.placeholder = '命令行（cmd）';
  line.value = task ? '' : (spec.line || '');
  const args = el('input'); args.type = 'text'; args.placeholder = '参数，空格分开；可用 {{value}}';
  args.value = task ? '' : argLineQuoted(spec.args);
  const timeout = el('input'); timeout.type = 'number'; timeout.placeholder = '超时毫秒（留空默认）';
  timeout.value = task ? '' : (spec.timeout ?? '');
  const method = el('select');
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    const o = el('option', '', m); o.value = m;
    if ((!task && (spec.method || 'GET')) === m) o.selected = true;
    method.appendChild(o);
  }
  const url = el('input'); url.type = 'text'; url.placeholder = 'http://127.0.0.1:8080/api';
  url.value = task ? '' : (spec.url || '');
  const bodyIn = el('textarea'); bodyIn.rows = 3; bodyIn.placeholder = '请求体（JSON），可用 {{字段}} 占位';
  const specBody = task ? '' : spec.body;
  bodyIn.value = specBody == null ? '' : (typeof specBody === 'string' ? specBody : JSON.stringify(specBody, null, 2));

  const withPick = (input) => {
    if (!(window.fishdeck && window.fishdeck.pickFile)) return input;
    const wrap = el('div', 'inputrow');
    wrap.appendChild(input);
    const pick = el('button', 'ghost', '…');
    pick.type = 'button';
    pick.title = '选文件';
    pick.onclick = async () => {
      const picked = await window.fishdeck.pickFile({});
      const first = Array.isArray(picked) ? picked[0] : picked;
      if (first) input.value = first;
    };
    wrap.appendChild(pick);
    return wrap;
  };
  const mkRow = (labelText, input, when) => {
    const row = el('div', 'wrow');
    row.dataset.when = when || '*';
    row.append(el('span', 'label', labelText), input);
    return row;
  };
  const kindRow = mkRow('类型', kind, '*');
  const singleRows = [
    mkRow('打开什么', withPick(target), 'open'),
    mkRow('脚本', withPick(script), 'ps py'),
    mkRow('程序', withPick(cmd), 'exe'),
    mkRow('命令', line, 'cmd'),
    mkRow('参数', args, 'ps py exe'),
    mkRow('网址', url, 'http'),
    mkRow('HTTP 方法', method, 'http'),
    mkRow('请求体', bodyIn, 'http'),
    mkRow('超时', timeout, '*'),
  ];
  fs.appendChild(kindRow);
  const hintRow = el('div', 'hint', '「打开网址或文件」最常用于开网页、开文件夹、开程序；命令行/脚本/HTTP 按「类型」取用。多步任务按步骤顺序执行，可中途暂停接管。');
  fs.append(...singleRows, hintRow);
  const taskBox = buildTaskStepsEditor(taskSpec);
  fs.appendChild(taskBox);

  const sync = () => {
    const k = kind.value;
    const taskMode = k === 'task';
    hintRow.style.display = taskMode ? 'none' : '';
    for (const r of singleRows) {
      const when = r.dataset.when || '*';
      r.style.display = taskMode ? 'none' : ((when === '*' || when.split(' ').includes(k)) ? '' : 'none');
    }
    taskBox.style.display = taskMode ? '' : 'none';
  };
  kind.onchange = sync;
  sync();

  const read = () => {
    if (kind.value === 'task') return taskBox._read();
    if (kind.value === 'open') {
      const out = { kind: 'open' };
      if (target.value.trim()) out.target = target.value.trim();
      if (timeout.value) out.timeout = Number(timeout.value);
      return out;
    }
    const out = { kind: kind.value };
    if (script.value.trim()) out.script = script.value.trim();
    if (cmd.value.trim()) out.cmd = cmd.value.trim();
    if (line.value.trim()) out.line = line.value.trim();
    if (args.value.trim()) out.args = argLineToArray(args.value);
    if (timeout.value) out.timeout = Number(timeout.value);
    if (kind.value === 'http') {
      out.method = method.value;
      if (url.value.trim()) out.url = url.value.trim();
      if (bodyIn.value.trim()) out.body = bodyIn.value.trim();
    }
    return out;
  };
  return { el: fs, read };
}

/** 生成表单；返回 {el, read()} */
export function buildWidgetForm(widget, { runKinds = RUN_KINDS } = {}) {
  const w = JSON.parse(JSON.stringify(widget));
  const form = el('div', 'wform');
  const schema = SCHEMA[w.type] || [];
  const runEditors = [];
  const customReaders = [];

  for (const f of schema) {
    if (f.type === 'run') {
      const ed = buildRunFieldset(w, f.path, f.label, runKinds);
      form.appendChild(ed.el);
      runEditors.push({ path: f.path, read: ed.read });
      continue;
    }

    const row = el('div', 'wrow');
    row.appendChild(el('span', 'label', f.label));
    let input;
    let inputWrap = null;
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
    } else if (f.type === 'imagefile' || f.type === 'videoFile') {
      input = el('input');
      input.type = 'text';
      input.value = toText(w, f.path);
      inputWrap = el('div', 'inputrow');
      inputWrap.appendChild(input);
      if (window.fishdeck && window.fishdeck.pickFile) {
        const browse = el('button', 'ghost', '…');
        browse.type = 'button';
        browse.title = f.type === 'videoFile' ? '选视频' : '选图片';
        browse.onclick = async () => {
          const picked = await window.fishdeck.pickFile({});
          const first = Array.isArray(picked) ? picked[0] : picked;
          if (first) input.value = first;
        };
        inputWrap.appendChild(browse);
      }
    } else {
      input = el('input');
      input.type = f.type === 'number' ? 'number' : 'text';
      if (f.type === 'number') {
        if (f.min != null) input.min = f.min;
        if (f.max != null) input.max = f.max;
        if (f.step != null) input.step = f.step;
      }
      input.value = toText(w, f.path);
    }
    if (f.hint) input.title = f.hint;
    input.dataset.path = f.path;
    input.dataset.kind = (f.type === 'imagefile' || f.type === 'videoFile') ? 'text' : f.type;
    row.appendChild(inputWrap || input);
    if (f.hint) row.appendChild(el('span', 'hint', f.hint));
    form.appendChild(row);
  }


/** 按钮组：逐个按钮设置外观、传参、结果模式和完整执行参数（不用碰 JSON） */
function buildItemsEditor(w) {
  const box = el('div', 'items');
  const items = Array.isArray(w.items) ? w.items : (w.items = []);
  let runEditors = [];
  let valuesInputs = [];
  const redraw = () => {
    box.textContent = '';
    runEditors = [];
    valuesInputs = [];
    items.forEach((raw, i) => {
      let it = raw;
      if (!it || typeof it !== 'object') it = items[i] = { label: '按钮', run: { kind: 'cmd', line: 'echo hi' } };
      if (!it.run || typeof it.run !== 'object') it.run = { kind: 'cmd', line: '' };

      const itemBox = el('div', 'itembox');
      const row = el('div', 'itemrow');
      const name = el('input');
      name.type = 'text';
      name.placeholder = '按钮文字';
      name.value = it.label || '';
      name.oninput = () => { it.label = name.value; };
      row.appendChild(name);

      const imgIn = el('input');
      imgIn.type = 'text';
      imgIn.placeholder = '按钮图片(可选)';
      imgIn.value = it.image || '';
      imgIn.title = '图片路径或 http(s) 网址；留空显示文字';
      imgIn.oninput = () => {
        const v = imgIn.value.trim();
        if (v) it.image = v; else delete it.image;
      };
      row.appendChild(imgIn);

      if (window.fishdeck && window.fishdeck.pickFile) {
        const pickImg = el('button', 'ghost', '🖼');
        pickImg.type = 'button';
        pickImg.title = '选按钮图片';
        pickImg.onclick = async () => {
          const picked = await window.fishdeck.pickFile({});
          const first = Array.isArray(picked) ? picked[0] : picked;
          if (!first) return;
          imgIn.value = first;
          it.image = first;
        };
        row.appendChild(pickImg);
      }

      const up = el('button', 'ghost', '↑');
      up.type = 'button';
      up.title = '上移';
      up.onclick = () => { if (i > 0) { items.splice(i - 1, 0, items.splice(i, 1)[0]); redraw(); } };
      const del = el('button', 'ghost', '✕');
      del.type = 'button';
      del.title = '删掉这个按钮';
      del.onclick = () => { items.splice(i, 1); redraw(); };
      row.append(up, del);
      itemBox.appendChild(row);

      const details = el('details', 'itemdetails');
      const summary = el('summary', '', '执行与样式设置');
      const body = el('div', 'itemdetailbody');
      const flags = el('div', 'itemflags');
      const mkFlag = (labelText, prop) => {
        const lab = el('label', 'mini');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = it[prop] === true;
        cb.onchange = () => { if (cb.checked) it[prop] = true; else delete it[prop]; };
        lab.append(cb, document.createTextNode(' ' + labelText));
        return lab;
      };
      flags.append(mkFlag('主按钮（紫色）', 'primary'), mkFlag('危险样式', 'danger'), mkFlag('点之前先确认', 'confirm'));
      body.appendChild(flags);

      const modeRow = el('div', 'wrow');
      modeRow.appendChild(el('span', 'label', '结果显示'));
      const modeSel = el('select');
      for (const [v, l] of [['', '跟卡片/按钮组走'], ['inline', '卡片内'], ['popup', '弹窗'], ['none', '不显示']]) {
        const o = el('option', '', l);
        o.value = v;
        if ((it.resultMode || '') === v) o.selected = true;
        modeSel.appendChild(o);
      }
      modeSel.onchange = () => { if (modeSel.value) it.resultMode = modeSel.value; else delete it.resultMode; };
      modeRow.appendChild(modeSel);
      body.appendChild(modeRow);

      const imgRow = el('div', 'wrow');
      imgRow.appendChild(el('span', 'label', '固定结果图'));
      const resImg = el('input');
      resImg.type = 'text';
      resImg.placeholder = '可选：路径或网址';
      resImg.value = it.resultImage || '';
      resImg.oninput = () => { const v = resImg.value.trim(); if (v) it.resultImage = v; else delete it.resultImage; };
      imgRow.appendChild(resImg);
      body.appendChild(imgRow);

      const valRow = el('div', 'wrow');
      valRow.appendChild(el('span', 'label', '传入参数'));
      const valIn = el('textarea');
      valIn.rows = 2;
      valIn.placeholder = '可选：JSON 对象，例如 {"value":"rain"}';
      valIn.value = it.values && typeof it.values === 'object' ? JSON.stringify(it.values, null, 2) : '';
      valRow.appendChild(valIn);
      body.appendChild(valRow);
      valuesInputs.push({ index: i, input: valIn, item: it });

      const runEd = buildRunFieldset(it, 'run', '点了跑什么', RUN_KINDS);
      runEditors.push({ index: i, read: runEd.read });
      body.appendChild(runEd.el);

      details.append(summary, body);
      itemBox.appendChild(details);
      box.appendChild(itemBox);
    });
    const add = el('button', 'ghost', '＋ 加一个按钮');
    add.type = 'button';
    add.onclick = () => { items.push({ label: '按钮', run: { kind: 'cmd', line: 'echo hi' } }); redraw(); };
    box.appendChild(add);
  };
  redraw();
  box._read = (out) => {
    if (!out || !Array.isArray(out.items)) return;
    for (const re of runEditors) {
      const item = out.items[re.index];
      if (!item) continue;
      const spec = re.read();
      if (spec && Object.keys(spec).length > 1) item.run = spec; else delete item.run;
    }
    for (const vi of valuesInputs) {
      const item = out.items[vi.index];
      if (!item) continue;
      const text = vi.input.value.trim();
      if (!text) { delete item.values; continue; }
      let obj;
      try { obj = JSON.parse(text); } catch (e) { throw new Error(`按钮「${vi.item.label || '按钮'}」的传入参数不是合法 JSON：${e.message}`); }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`按钮「${vi.item.label || '按钮'}」的传入参数必须是 JSON 对象`);
      item.values = obj;
    }
  };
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

      const timeout = el('input', 'sctimeout');
      timeout.type = 'number';
      timeout.placeholder = '超时(ms)';
      timeout.title = '执行超时毫秒（默认 600000）';
      timeout.value = it.timeout ?? '';
      timeout.oninput = () => {
        const v = timeout.value.trim();
        if (v === '') delete it.timeout;
        else {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) it.timeout = n;
        }
      };

      const show = el('label', 'mini');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = it.show !== false;
      cb.onchange = () => { if (cb.checked) delete it.show; else it.show = false; };
      show.append(cb, el('span', '', '显示窗口'));
      row.append(name, tgt, args, timeout, show);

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

/** 网页/网页视图的标签页编辑 */
function buildTabsEditor(w) {
  const box = el('div', 'tabsedit');
  const cleanUrl = (u) => String(u || '').trim().replace(/^["']|["']$/g, '');
  const baseOf = (u) => { const s = cleanUrl(u); return /^https?:\/\//i.test(s) ? s : ''; };
  let tabs = (Array.isArray(w.tabs) ? w.tabs : []).map((t) => {
    if (t && typeof t === 'object') return { url: cleanUrl(t.url), title: String(t.title || '') };
    return { url: cleanUrl(t), title: '' };
  }).filter((t) => t.url);
  if (!tabs.length) {
    const base = baseOf(w.url);
    if (base) tabs.push({ url: base, title: '' });
  }
  let activeIdx = Number.isInteger(w.activeTab) ? w.activeTab : 0;
  if (!(activeIdx >= 0 && activeIdx < tabs.length)) activeIdx = 0;

  box.appendChild(el('div', 'hint', '网页标签页：每行一个网址（名可留空）；卡片上会显示标签栏。上面的「网址」会作为第一个标签；要切换时在这里选当前标签。'));
  const list = el('div', 'tablist');
  const activeRow = el('div', 'wrow');
  activeRow.appendChild(el('span', 'label', '当前标签'));
  const activeSel = el('select');
  activeRow.appendChild(activeSel);
  box.append(list, activeRow);

  const paint = () => {
    list.textContent = '';
    activeSel.textContent = '';
    tabs.forEach((t, i) => {
      const row = el('div', 'tabrow');
      const num = el('span', 'tabnum', `#${i + 1}`);
      const titleIn = el('input', 'tabtitle');
      titleIn.type = 'text';
      titleIn.placeholder = '标签名（留空显示网址）';
      titleIn.value = t.title || '';
      titleIn.oninput = () => { t.title = titleIn.value; };
      const urlIn = el('input', 'taburl');
      urlIn.type = 'text';
      urlIn.placeholder = 'https://...';
      urlIn.value = t.url || '';
      urlIn.oninput = () => { t.url = urlIn.value.trim(); };
      const up = el('button', 'ghost', '↑');
      up.type = 'button'; up.title = '上移'; up.disabled = i === 0;
      up.onclick = () => {
        if (i > 0) {
          tabs.splice(i - 1, 0, tabs.splice(i, 1)[0]);
          if (activeIdx === i) activeIdx = i - 1; else if (activeIdx === i - 1) activeIdx = i;
          paint();
        }
      };
      const down = el('button', 'ghost', '↓');
      down.type = 'button'; down.title = '下移'; down.disabled = i === tabs.length - 1;
      down.onclick = () => {
        if (i < tabs.length - 1) {
          tabs.splice(i + 1, 0, tabs.splice(i, 1)[0]);
          if (activeIdx === i) activeIdx = i + 1; else if (activeIdx === i + 1) activeIdx = i;
          paint();
        }
      };
      const del = el('button', 'ghost', '✕');
      del.type = 'button'; del.title = '删掉这个标签';
      del.onclick = () => {
        tabs.splice(i, 1);
        if (activeIdx >= tabs.length) activeIdx = Math.max(0, tabs.length - 1);
        paint();
      };
      row.append(num, titleIn, urlIn, up, down, del);
      list.appendChild(row);
      const o = el('option', '', t.title || t.url || `标签 ${i + 1}`);
      o.value = String(i);
      if (i === activeIdx) o.selected = true;
      activeSel.appendChild(o);
    });
    if (!tabs.length) list.appendChild(el('div', 'hint', '还没有标签页；点下面 ＋ 添加'));
  };
  activeSel.onchange = () => { activeIdx = Number(activeSel.value) || 0; };
  const addTab = el('button', 'ghost', '＋ 添加标签页');
  addTab.type = 'button';
  addTab.onclick = () => { tabs.push({ url: '', title: '' }); activeIdx = tabs.length - 1; paint(); };
  box.appendChild(addTab);
  paint();

  box._read = (out) => {
    if (!out) return;
    const kept = [];
    let nextActive = 0;
    let activeKept = false;
    tabs.forEach((t, i) => {
      const url = cleanUrl(t.url);
      if (!url) return;
      if (i === activeIdx) { nextActive = kept.length; activeKept = true; }
      const o = { url };
      const title = String(t.title || '').trim();
      if (title) o.title = title;
      kept.push(o);
    });
    if (kept.length) {
      out.tabs = kept;
      out.activeTab = activeKept ? nextActive : 0;
    } else {
      delete out.tabs;
      delete out.activeTab;
    }
    const base = baseOf(out.url) || (kept[0] && kept[0].url) || '';
    if (base) out.tabsBase = base; else delete out.tabsBase;
  };
  return box;
}

  if (w.type === 'buttons') {
    const itemsEd = buildItemsEditor(w);
    form.appendChild(itemsEd);
    if (itemsEd._read) customReaders.push(itemsEd._read);
  }
  if (w.type === 'shortcuts') form.appendChild(buildShortcutEditor(w));
  if (w.type === 'web' || w.type === 'view') {
    const tabsEd = buildTabsEditor(w);
    form.appendChild(tabsEd);
    if (tabsEd._read) customReaders.push(tabsEd._read);
  }

  // 通用字段：所有控件都能设「占几格」和「结果在哪显示」
  const common = [
    { path: 'id', label: '控件 ID', type: 'text', hint: '可选：给控件起个稳定 id，拖动排序后记住的表单值不丢' },
    { path: 'resultMode', label: '结果显示', type: 'select', options: [['', '跟卡片走'], ['inline', '卡片内'], ['popup', '弹窗'], ['none', '不显示']] },
    { path: 'resultImage', label: '固定结果图', type: 'text', hint: '可选：动作结果图固定路径或网址，支持 {{字段}}；留空则从输出里找图片地址或 HTTP 返回图片' },
  ];
  for (const f of common) {
    const row = el('div', 'wrow');
    row.appendChild(el('span', 'label', f.label));
    let input;
    if (f.type === 'select') {
      input = el('select');
      for (const [v, label] of f.options) {
        const o = el('option', '', label); o.value = v;
        if ((getPath(w, f.path) ?? '') === v) o.selected = true;
        input.appendChild(o);
      }
    } else {
      input = el('input');
      input.type = 'text';
      input.value = toText(w, f.path);
    }
    if (f.hint) input.title = f.hint;
    input.dataset.path = f.path; input.dataset.kind = 'text';
    row.appendChild(input);
    if (f.hint) row.appendChild(el('span', 'hint', f.hint));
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
    for (const re of runEditors) {
      const spec = re.read();
      if (spec && Object.keys(spec).length > 1) setPath(out, re.path, spec);
      else setPath(out, re.path, '');
    }
    for (const fn of customReaders) fn(out);
    return out;
  };

  return { el: form, read };
}

/* 纯函数导出，给 node --test 用（不碰 DOM） */
export { getPath, setPath, toText, fromText };
