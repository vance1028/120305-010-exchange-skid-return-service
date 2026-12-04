import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildBaseEngine } from '../src/world.mjs';
import { createHttpServer } from '../src/http-server.mjs';

const input = JSON.parse(await readFile(fileURLToPath(new URL('../inputs.json', import.meta.url)), 'utf8'));

async function withServer(fn) {
  const service = buildBaseEngine(input);
  const server = createHttpServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, service);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('HTTP 健康检查与逐项回读区段', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.clock, 20);
    const snap = await fetch(`${base}/snapshot`).then((r) => r.json());
    assert.ok(snap.contracts.some((c) => c.id === 'p1'));
    assert.ok(snap.visits.some((v) => v.id === 'v2'));
    const waiting = await fetch(`${base}/waiting`).then((r) => r.json());
    assert.ok(Array.isArray(waiting.value));
    const occ = await fetch(`${base}/occupancy?kind=part&id=Q1`).then((r) => r.json());
    assert.equal(occ.id, 'Q1');
    assert.equal(occ.occupied, false); // Q1 尚在工地，不在任何站内占用
  });
});

test('HTTP 端到端办理：v1→P9、v2→P7+Q2、Q1 交回、p1 结案', async () => {
  await withServer(async (base, service) => {
    const post = (path, body) => fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    let res = await post('/events', { kind: 'loan-accepted', visit: 'v1', frame: 'P9', at: 21 });
    assert.equal(res.status, 200);
    res = await post('/events', { kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 });
    assert.equal(res.status, 200);

    res = await post('/events', { kind: 'picked-up', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 23 });
    assert.equal(res.status, 200);

    res = await post('/events', { kind: 'returned', customer: 'C', part: 'Q1', at: 26, from: 'yard-c' });
    assert.equal(res.status, 200);

    res = await post('/events', { kind: 'fee-settlement-claimed', customer: 'C', receipt: 'C-original', at: 27 });
    assert.equal(res.status, 200);

    assert.equal(service.contracts.get('p1').status, 'settled');
    assert.equal(service.contracts.get('p2').actualBinding.scope.join('+'), 'P9');
    assert.equal(service.contracts.get('p-v2').scope.join('+'), 'P7+Q2');
    const q2 = await fetch(`${base}/occupancy?kind=part&id=Q2`).then((r) => r.json());
    assert.equal(q2.occupied, true);
    assert.equal(q2.customer, 'E');

    // 未知事件类型返回结构化 409
    res = await post('/events', { kind: 'not-a-real-event' });
    assert.equal(res.status, 409);
    const errorBody = await res.json();
    assert.equal(errorBody.code, 'UNKNOWN_EVENT_KIND');

    // 不存在的路径 404
    res = await fetch(`${base}/no-such-route`);
    assert.equal(res.status, 404);
  });
});

test('HTTP 设备来件接入与贪心冲突拦截', async () => {
  await withServer(async (base) => {
    let res = await fetch(`${base}/device/press`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ record: { frame: 'P7', slot: 'cap', seated: true, at: 20, pressure: 9.2, boot: 'pf-test' } }),
    });
    assert.equal(res.status, 200);
    const snap = await fetch(`${base}/slot-recheck`).then((r) => r.json());
    const p7cap = snap.value.find((r) => r.frameId === 'P7' && r.slot === 'cap');
    assert.equal(p7cap.press.seated, true);

    // 严格模式下贪心分配被拒（409 + 错误码），服务状态不变
    res = await fetch(`${base}/operations/loan`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ visitId: 'v1', frameId: 'P7', parts: ['Q2'], at: 21 }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'LOAN_NOT_FEASIBLE');
    assert.ok(body.details.errors.some((e) => e.code === 'ALLOCATION_CONFLICT'));

    // 读头批量来件也可接入
    res = await fetch(`${base}/device/reader`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ kind: 'presence', boot: 's9', frame: 'P8', slot: 'cap', at: 21 }] }),
    });
    assert.equal(res.status, 200);
    const p8 = await fetch(`${base}/slot-recheck`).then((r) => r.json());
    const p8cap = p8.value.find((r) => r.frameId === 'P8' && r.slot === 'cap');
    assert.ok(p8cap.generationChain.some((g) => g.kind === 'presence-signal' && g.boot === 's9'));
    assert.equal(p8cap.current, null); // presence 不证明身份
  });
});
