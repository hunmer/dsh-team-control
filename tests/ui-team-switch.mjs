// tests/ui-team-switch.mjs — 同一 Lead 会话创建多个团队时，聊天框上方进度条
// 自动切到最新团队，并支持左右图标切换。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(here, '..', 'dsh-plugin-ui', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');

const hookSlots = new Map();
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useMemo: (fn) => fn(),
  useState: (initial) => {
    const site = (new Error().stack || '').split(String.fromCharCode(10))[2] || '';
    if (typeof initial === 'function') return [initial(), () => {}];
    if (!hookSlots.has(site)) hookSlots.set(site, initial);
    return [
      hookSlots.get(site),
      (next) => {
        hookSlots.set(site, typeof next === 'function' ? next(hookSlots.get(site)) : next);
      },
    ];
  },
  useRef: (initial) => ({ current: initial }),
  useEffect: (fn) => { fn(); },
};

const TEAM_OLD = { id: 'team_old', name: '旧团队' };
const TEAM_NEW = { id: 'team_new', name: '新团队' };
const TEAM_NEWEST = { id: 'team_newest', name: '最新团队' };
let leadTeams = [TEAM_NEW, TEAM_OLD]; // 新 → 旧
const members = [
  { id: 'm_old', teamId: 'team_old', name: 'old-member', agentSessionId: 'c_old', status: 'idle', blockers: [] },
  { id: 'm_new', teamId: 'team_new', name: 'new-member', agentSessionId: 'c_new', status: 'running', blockers: [] },
];
const requested = [];
const panels = [];
const storage = new Map();
let definition;

const sandbox = {
  window: {
    __ModuleLoader__: { load: (def) => { definition = def; } },
    innerWidth: 1280,
    innerHeight: 800,
    sessionStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
    },
  },
  document: {
    head: { appendChild: () => {} },
    getElementById: () => null,
    createElement: (tag) => ({ tag, id: '', textContent: '' }),
    querySelector: () => null,
  },
  console,
  fetch: async (url) => {
    const u = String(url);
    requested.push(u);
    const body = u.endsWith('/status')
      ? { members }
      : u.includes('/teams/by-lead/')
        ? { item: leadTeams[0] || null, items: leadTeams }
        : u.endsWith('/teams')
          ? { items: leadTeams.slice().reverse() } // 服务端升序（旧 → 新）
          : u.includes('/tasks?team=') || u.includes('/todos?team=') || u.includes('/events/history')
            ? { items: [] }
            : null;
    if (!body) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  },
  URLSearchParams,
  Promise,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  Date,
  Object,
  Array,
  String,
  JSON,
  Map,
  Set,
  Math,
};

vm.runInNewContext(source, sandbox, { filename: CLIENT });
assert.ok(definition && typeof definition.factory === 'function');
const plugin = definition.factory(() => React);

const registrations = [];
const services = {
  sessions: { subagentAddress: () => undefined },
  sidebarRight: {
    openResource: () => {},
    openTab: (kind) => { panels.push(kind); },
  },
};
const ctx = {
  get: (name) => services[name],
  getService: (name) => services[name],
  effect: (fn) => { fn(); return () => {}; },
  on: () => () => {},
  slots: {
    inject: (slot, cb) => { cb(); return () => {}; },
    register: (desc, component) => { registrations.push({ desc, component }); return () => {}; },
  },
  locale: {
    register: () => {},
    bind: () => (key, vars) => (vars ? key + '[' + Object.keys(vars).map((k) => vars[k]).join(',') + ']' : key),
  },
};
plugin.apply(ctx);
const barReg = registrations.find((r) => r.desc && r.desc.name === 'conversation.input.dock');
assert.ok(barReg, '应注册 conversation.input.dock');

const byId = {
  c_old: { id: 'c_old', parentId: 's1', origin: 'subagent', running: false },
  c_new: { id: 'c_new', parentId: 's1', origin: 'subagent', running: true },
  s1: { id: 's1', parentId: null, origin: 'user', running: true },
};
const useSessions = (selector) => selector({ byId });
const flatten = (node) => {
  if (node == null || node === false) return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (typeof node === 'object' && node.type) {
    if (typeof node.type === 'function') return flatten(node.type(node.props));
    return [node, ...node.children.flatMap(flatten)];
  }
  return [];
};
const byData = (node, attr, value) => flatten(node).filter((el) => el.props[attr] === value);
const first = (node, attr, value) => byData(node, attr, value)[0] || null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 先渲染一次让状态/effect 落地，等 sidecar 快照回来后再渲染读取卡片
const rerender = async () => {
  barReg.component({ sessionId: 's1', useSessions });
  await sleep(20);
  return barReg.component({ sessionId: 's1', useSessions });
};

// 首帧无快照不渲染；随后自动解析到最新团队（即使 by-lead 尚未返回，也从 /teams 取最新）
assert.equal(barReg.component({ sessionId: 's1', useSessions }), null, '首帧不渲染');
await sleep(20);
let bar = barReg.component({ sessionId: 's1', useSessions });
assert.ok(bar, '快照返回后渲染进度条');
assert.equal(bar.props['data-dsh-team-bar'], 'team_new', '默认显示最新团队');
assert.equal(first(bar, 'data-dsh-team-name', '').children.join(''), '新团队', '显示最新团队名');

// 等 by-lead 首次返回，确认拿到全量团队与最新团队，且只自动开一次编排页
await sleep(600);
assert.ok(requested.some((u) => u.includes('/api/teams/by-lead/s1')), '轮询 by-lead');
assert.deepEqual(panels, ['dsh-team:panel'], '首次解析自动打开编排页一次');
bar = barReg.component({ sessionId: 's1', useSessions });
assert.equal(bar.props['data-dsh-team-bar'], 'team_new', 'by-lead 返回后仍是最新团队');
const nav = first(bar, 'data-dsh-team-count', '2');
assert.ok(nav, '多团队时显示左右切换');
const prevBtn = first(bar, 'data-dsh-team-nav', 'prev');
const nextBtn = first(bar, 'data-dsh-team-nav', 'next');
assert.ok(prevBtn && nextBtn, '有左右图标按钮');

// 右箭头 → 旧团队
nextBtn.props.onClick();
bar = await rerender();
assert.equal(bar.props['data-dsh-team-bar'], 'team_old', '右箭头切到旧团队');
assert.equal(first(bar, 'data-dsh-team-name', '').children.join(''), '旧团队', '显示旧团队名');
assert.equal(byData(bar, 'data-dsh-team-chip', 'team_new:m_new').length, 0, '切换后不残留新团队成员');
assert.equal(byData(bar, 'data-dsh-team-chip', 'team_old:m_old').length, 1, '切换后显示旧团队成员');

// 左箭头 → 回到新团队
first(bar, 'data-dsh-team-nav', 'prev').props.onClick();
bar = await rerender();
assert.equal(bar.props['data-dsh-team-bar'], 'team_new', '左箭头切回新团队');

// 手动停在旧团队时又创建了第三个团队：下一轮轮询应自动切到最新
first(bar, 'data-dsh-team-nav', 'next').props.onClick();
bar = await rerender();
assert.equal(bar.props['data-dsh-team-bar'], 'team_old', '先停在旧团队');
leadTeams = [TEAM_NEWEST, TEAM_NEW, TEAM_OLD];
members.push({ id: 'm_newest', teamId: 'team_newest', name: 'newest-member', agentSessionId: 'c_newest', status: 'idle', blockers: [] });
await sleep(3200);
bar = await rerender();
assert.equal(bar.props['data-dsh-team-bar'], 'team_newest', '检测到新团队后自动切到最新');
assert.equal(first(bar, 'data-dsh-team-name', '').children.join(''), '最新团队', '显示最新团队名');
assert.ok(first(bar, 'data-dsh-team-count', '3'), '三个团队时仍显示切换按钮');

console.log('PASS ui-team-switch — 同会话多团队自动切最新 + 左右图标切换');
process.exit(0);
