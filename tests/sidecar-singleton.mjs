// tests/sidecar-singleton.mjs — 重复 sidecar 实例不得污染共享 team.db
// 回归：插件 isUp(1.5s) 超时误判 sidecar 已死 → spawn 第二个 up → 新实例在 listen 失败前
// 执行 recoverAll，把 running 成员标成 interrupted、任务回退 ready，表现为「自动调度被 sidecar 重启拦住」。
// ① 主 sidecar（动态端口）建 team + agent 成员 + 派发任务 → 成员 running
// ② 同 dataDir、同端口再起实例：必须启动失败（EADDRINUSE），且主实例现场不被改写
// ③ 同 dataDir、换端口再起实例：必须拒绝启动（E_ALREADY_RUNNING），仍不得碰 DB
import { runAc, mkTmp, startSidecar, sleep, assert, assertEqual, fs, path } from './lib/harness.mjs';

const AC = 'SIDECAR-SINGLETON';
const one = (r, key) => (r && typeof r === 'object' && r[key] ? r[key] : r);

runAc(AC, async () => {
  const tmp = mkTmp('dsh-team-singleton');
  let a = null;
  try {
    a = await startSidecar({ dataDir: tmp.dataDir, ws: tmp.ws });
    const api = a.api;

    const team = one(await api.post('/api/teams', { name: 'single', workspace: tmp.ws, maxMembers: 2 }), 'team');
    const alice = one(await api.post('/api/agents/register', { teamId: team.id, name: 'alice', sessionId: 'single-sess-1' }), 'member');
    const task = one(await api.post('/api/tasks', { teamId: team.id, subject: 't', plan: [] }), 'task');
    await sleep(400); // settle 窗口
    const disp = await api.post('/api/agents/dispatch', { teamId: team.id });
    assert(disp.dispatched, 'dispatch 派出任务');
    assertEqual((await api.get(`/api/members/${alice.id}`)).status, 'running', '派发后成员 running');

    // ================= ② 同端口重复实例（cmdUp 幂等返回，不碰 DB） =================
    let err2 = null;
    try {
      const b = await startSidecar({ dataDir: tmp.dataDir, ws: tmp.ws, port: a.port });
      await b.close();
    } catch (e) { err2 = String(e.message); }
    assert(err2 && /exited early code=0/.test(err2), `同端口重复实例应幂等退出（already-running）：${err2?.split('\n')[0]}`);
    await sleep(600);
    assertEqual((await api.get(`/api/members/${alice.id}`)).status, 'running', '同端口重复实例不得把成员标成 interrupted');
    assertEqual((await api.get(`/api/tasks/${task.id}`)).status, 'running', '同端口重复实例不得把任务回退为 ready');
    assertEqual((await api.get(`/api/events/history?team=${team.id}&limit=200`)).items.filter((e) => e.phase === 'recover').length, 0, '不得写 recover 事件');

    // ================= ③ 换端口重复实例（同一 data 目录） =================
    let err3 = null;
    try {
      const c = await startSidecar({ dataDir: tmp.dataDir, ws: tmp.ws });
      await c.close();
    } catch (e) { err3 = String(e.message); }
    assert(err3 && /exited early/.test(err3), `换端口实例应拒绝启动（E_ALREADY_RUNNING）：${err3?.split('\n')[0]}`);
    await sleep(400);
    assertEqual((await api.get(`/api/members/${alice.id}`)).status, 'running', '换端口重复实例不得把成员标成 interrupted');
    assertEqual((await api.get(`/api/events/history?team=${team.id}&limit=200`)).items.filter((e) => e.phase === 'recover').length, 0, '仍不得写 recover 事件');

    // ================= ④ 指针缺失时同端口实例：走 EADDRINUSE，仍不得 recoverAll =================
    fs.rmSync(path.join(tmp.dataDir, 'run', 'sidecar.json'), { force: true });
    let err4 = null;
    try {
      const d = await startSidecar({ dataDir: tmp.dataDir, ws: tmp.ws, port: a.port });
      await d.close();
    } catch (e) { err4 = String(e.message); }
    assert(err4 && /exited early/.test(err4), `指针缺失时同端口实例应 EADDRINUSE 失败：${err4?.split('\n')[0]}`);
    await sleep(600);
    assertEqual((await api.get(`/api/members/${alice.id}`)).status, 'running', 'EADDRINUSE 退出前不得把成员标成 interrupted');
    assertEqual((await api.get(`/api/events/history?team=${team.id}&limit=200`)).items.filter((e) => e.phase === 'recover').length, 0, '也不得写 recover 事件');

    // 收尾：让成员回报 done，避免 finally 里 sidecar 关闭时留下在途任务
    await api.post('/api/agents/report', { sessionId: 'single-sess-1', taskId: task.id, status: 'done', summary: 'ok' });
    return '同端口/换端口重复实例均被拒，在途成员保持 running，0 条 recover 事件';
  } finally {
    if (a) await a.close();
    tmp.cleanup();
  }
});
