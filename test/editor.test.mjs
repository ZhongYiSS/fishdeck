/**
 * editor.js 纯函数的单测（不碰 DOM）。
 * 跑：node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getPath, setPath, toText, fromText } from '../public/editor.js';

test('getPath / setPath 能读写嵌套字段', () => {
  const w = { probe: { kind: 'port', port: 8080 } };
  assert.equal(getPath(w, 'probe.port'), 8080);
  setPath(w, 'probe.port', 9000);
  assert.equal(w.probe.port, 9000);
  setPath(w, 'binding.key', 'level');
  assert.equal(w.binding.key, 'level');
});

test('setPath 传空串等于删键', () => {
  const w = { run: { kind: 'cmd', line: 'echo 1' } };
  setPath(w, 'run.line', '');
  assert.equal('line' in w.run, false);
});

test('toText 把数组压成空格分隔，把选项压成 标签=值 每行一条', () => {
  assert.equal(toText({ args: ['-Action', 'start'] }, 'args'), '-Action start');
  const w = { options: [{ label: '选项A', value: 'a' }, { label: '选项B', value: 'b' }] };
  assert.equal(toText(w, 'optionsText'), '选项A=a\n选项B=b');
});

test('fromText 解析选项与表单字段', () => {
  const w = {};
  fromText('选项A=a\n选项B=b', 'optionsText', w);
  assert.deepEqual(w.options, [{ label: '选项A', value: 'a' }, { label: '选项B', value: 'b' }]);

  const f = {};
  fromText('name=名称=示例\ncount=数量=2', 'fieldsText', f);
  assert.equal(f.fields.length, 2);
  assert.equal(f.fields[0].name, 'name');
  assert.equal(f.fields[0].default, '示例');
  assert.equal(f.fields[1].name, 'count');
  assert.equal(f.fields[1].default, '2');
});
