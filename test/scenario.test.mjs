import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runScenario } from '../src/scenario.mjs';
import { startStation, readAllStreams, submitCommand } from '../src/station-client.mjs';

const fixture = fileURLToPath(new URL('../inputs.json', import.meta.url));
const deviceFixture = fileURLToPath(new URL('../inputs-device.json', import.meta.url));
const input = JSON.parse(await readFile(fixture, 'utf8'));

test('两条合规安排与柜台能力核验的全部断言通过，终态可逐项回读', async () => {
  const report = await runScenario(input);
  const failed = report.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], failed.map((f) => `${f.id} ${f.name} :: ${f.detail}`).join('\n'));
  assert.equal(report.allPassed, true);
  assert.equal(report.checks.length, 36);
  assert.equal(report.branches.length, 2);

  const [a, b] = report.branches.map((branch) => branch.snapshot);

  // 分支一：D 持 P9；E 持 P7+Q2；p1 结清 200；p2 绑 P9；p-v2 绑 P7+Q2。
  assert.equal(a.frames.find((f) => f.id === 'P9').custodian.customer, 'D');
  assert.equal(a.frames.find((f) => f.id === 'P7').custodian.customer, 'E');
  const p1a = a.contracts.find((c) => c.id === 'p1');
  assert.equal(p1a.status, 'settled');
  assert.equal(p1a.settlement.refund, 200);
  assert.deepEqual(p1a.scope, ['P7', 'Q1']);
  const p2a = a.contracts.find((c) => c.id === 'p2');
  assert.deepEqual(p2a.actualBinding.scope, ['P9']);
  const p3a = a.contracts.find((c) => c.id === 'p-v2');
  assert.deepEqual(p3a.scope, ['P7', 'Q2']);
  assert.ok(a.holdings.customer.E.some((h) => h.frameId === 'P7' && h.parts.includes('Q2')));
  assert.ok(a.waiting.some((w) => w.kind === 'inspection-request' && w.mode === 'wait-loan-return'));

  // 分支二：E 在 [30,40] 内 @31 领走复装实证后的 P7+Q2；Q2 有两段安装代次。
  assert.equal(b.frames.find((f) => f.id === 'P9').custodian.customer, 'D');
  assert.equal(b.frames.find((f) => f.id === 'P7').custodian.customer, 'E');
  const loanV2B = b.loans.find((l) => l.id === 'L-v2');
  assert.equal(loanV2B.status, 'picked-up');
  assert.ok(loanV2B.pickedAt >= 30 && loanV2B.pickedAt <= 40);
  const q2b = b.parts.find((p) => p.id === 'Q2');
  assert.ok(q2b.generations.some((g) => g.at === 18 && g.via !== 'late-scan'));
  assert.ok(q2b.generations.some((g) => g.at === 30));
  const slotB = b.slotRecheck.find((r) => r.frameId === 'P7' && r.slot === 'cap');
  assert.equal(slotB.current.partId, 'Q2');
  assert.equal(slotB.current.sinceAt, 30);
  assert.equal(b.contracts.find((c) => c.id === 'p1').status, 'settled');
});

test('TCP 接入：经 station 分页读回全部数据流，办理指令逐条 submit 并收 receipt', { timeout: 30000 }, async (t) => {
  const station = await startStation(fixture, 0);
  t.after(() => station.stop());
  const names = Object.keys(input).filter((k) => Array.isArray(input[k]));
  const tcpData = await readAllStreams(station.port, names);
  for (const name of names) assert.deepEqual(tcpData[name], input[name], `TCP 流 ${name} 与资料不一致`);

  const deviceStation = await startStation(deviceFixture, 0);
  t.after(() => deviceStation.stop());
  const deviceData = await readAllStreams(deviceStation.port, ['pressFoot', 'lateReports']);
  assert.equal(deviceData.pressFoot.length, 4);
  assert.equal(deviceData.lateReports.length, 2);

  const report = await runScenario({ ...input, ...tcpData }, {
    submit: async (id, data) => submitCommand(station.port, id, data),
  });
  assert.equal(report.allPassed, true);
  assert.equal(report.tcpSubmissions.count, 20);
  for (const submission of report.tcpSubmissions.submissions) {
    assert.equal(submission.receipt.kind, 'receipt');
    assert.equal(submission.receipt.id, submission.id);
  }
  // 替身把每条 submit 包写入自己的 stdout（终端留痕）。
  await new Promise((resolve) => setTimeout(resolve, 120));
  const loggedIds = new Set(station.lines.filter((l) => l.packet).map((l) => l.packet.id));
  for (const submission of report.tcpSubmissions.submissions) assert.ok(loggedIds.has(submission.id), `站端未记录 ${submission.id}`);
});
