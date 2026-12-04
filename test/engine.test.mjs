import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Service } from '../src/engine.mjs';
import { buildBaseEngine } from '../src/world.mjs';
import { LATE_REPORTS } from '../src/device-feed.mjs';

const fixture = fileURLToPath(new URL('../inputs.json', import.meta.url));
const input = JSON.parse(await readFile(fixture, 'utf8'));
const recheckP7Cap = (svc) => svc.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap');

test('读头乱序/断线补传按本体-插槽-代次合并：旧 Q1 扫描后到不回退当前 Q2', () => {
  const svc = buildBaseEngine(input);
  const r = recheckP7Cap(svc);
  assert.equal(r.current.partId, 'Q2');
  assert.equal(r.current.sinceAt, 18);
  assert.equal(r.current.proof, 'label-scan+counter');
  assert.equal(r.arrivalOrderInversion, true);
  assert.ok(r.lateReportsQuarantined.some((x) => x.id === 'b3' && x.partId === 'Q1'));
  const b1 = svc.rackEvidence.find((x) => x.id === 'b1');
  assert.equal(b1.readerKind, 'presence');
  assert.equal(b1.reconciliation.action, 'occupancy-only');
  assert.equal(b1.reconciliation.identityProven, false);
  // presence 有物不能证明 C 的原件 Q1 已归还
  assert.ok(!svc.contracts.get('p1').verifications.some((v) => v.item === 'Q1'));
  assert.ok(svc.deriveWaiting().some((w) => w.kind === 'original-return-obligation' && w.itemId === 'Q1'));
});

test('压脚检测只证明机械就位/释放，不证明附件身份', () => {
  const svc = new Service();
  svc.registerKit({ id: 'K1', slots: ['cap'] });
  svc.registerPart({ id: 'X1', appearanceGroup: 'cap-cover' });
  svc.ingestPress({ frame: 'K1', slot: 'cap', seated: true, at: 5, pressure: 10 });
  const r = svc.slotRecheck()[0];
  assert.equal(r.current, null);
  assert.equal(r.identityProven, false);
  assert.equal(r.press.seated, true);
  svc.ingestPress({ frame: 'K1', slot: 'cap', seated: false, at: 9, pressure: 0 });
  assert.equal(svc.slotRecheck()[0].press.seated, false);
});

test('已拆件之后的旧工站迟报不得复活槽位或令已拆件重新出库', () => {
  const svc = buildBaseEngine(input);
  svc.benchStart({ part: 'Q2', at: 20 });
  svc.confirmRemoved({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 27 });
  for (const packet of LATE_REPORTS) svc.ingestRack({ ...packet });
  const r = recheckP7Cap(svc);
  assert.equal(r.current, null);
  assert.equal(r.physicalOccupancy, false);
  assert.ok(svc.rackEvidence.filter((e) => ['lr1', 'lr2'].includes(e.id)).every((e) => e.reconciliation.stale === true));
  const assessment = svc.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 28);
  assert.equal(assessment.ok, false);
  assert.ok(assessment.errors.some((e) => ['PART_IN_REPAIR', 'PART_NOT_MOUNTED'].includes(e.code)));
  assert.throws(
    () => svc.acceptLoan({ visitId: 'v2', frameId: 'P7', parts: ['Q2'], at: 28 }),
    (e) => e.code === 'LOAN_NOT_FEASIBLE',
  );
});

test('能否借出与原组合押金能否结案是两个独立决定，p1 只按原 scope 追查', () => {
  const svc = buildBaseEngine(input);
  assert.throws(
    () => svc.claimSettlement({ customer: 'C', receipt: 'C-original', at: 20 }),
    (e) => e.code === 'DEPOSIT_NOT_CLOSABLE' && e.details.missing.includes('Q1'),
  );
  assert.ok(svc.assessAllocation('v1', { frameId: 'P9', parts: [] }, 20).ok);
  assert.ok(svc.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 20).ok);
  const p9outdoor = svc.assessAllocation('v2', { frameId: 'P9', parts: [] }, 20);
  assert.equal(p9outdoor.ok, false);
  assert.ok(p9outdoor.errors.some((e) => e.code === 'PROFILE_NOT_VERIFIED'));
  // Q1 实际交回后凭原凭据结案
  svc.receivePartReturn({ customer: 'C', part: 'Q1', at: 26, from: 'yard-c' });
  const settlement = svc.claimSettlement({ customer: 'C', receipt: 'C-original', at: 27 });
  assert.equal(settlement.refund, 200);
  assert.equal(svc.contracts.get('p1').status, 'settled');
  assert.deepEqual(svc.contracts.get('p1').scope, ['P7', 'Q1']);
});

test('维修实领硬阻断依赖件借出；未开工可改期放行；已开工不可改期', () => {
  const started = buildBaseEngine(input);
  started.benchStart({ part: 'Q2', at: 20 });
  assert.ok(started.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 23).errors.some((e) => e.code === 'PART_IN_REPAIR'));
  const rescheduled = buildBaseEngine(input);
  rescheduled.rescheduleMaintenance({ part: 'Q2', newStart: 29, at: 21 });
  assert.equal(rescheduled.parts.get('Q2').maintenance.status, 'rescheduled');
  assert.ok(rescheduled.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 23).ok);
  const tooLate = buildBaseEngine(input);
  tooLate.benchStart({ part: 'Q2', at: 20 });
  assert.throws(() => tooLate.rescheduleMaintenance({ part: 'Q2', newStart: 29, at: 21 }), (e) => e.code === 'WORK_ALREADY_STARTED');
  // 改期不得超过 mayRescheduleUntil=29
  const limit = buildBaseEngine(input);
  assert.throws(() => limit.rescheduleMaintenance({ part: 'Q2', newStart: 30, at: 21 }), (e) => e.code === 'RESCHEDULE_LIMIT');
});

test('仅借架体（先拆替件）与连替件借出都能实办，占用与下游影响可逐项回读', () => {
  // 仅借架体：Q2 当场拆下留站，冲突显式确认后办理
  const frameOnly = buildBaseEngine(input);
  const result = frameOnly.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: [], at: 21, unlistedMounted: 'remove', acknowledgeConflict: true });
  frameOnly.cancelMaintenance({ part: 'Q2', at: 21, reason: '仅借 P7' });
  frameOnly.pickupLoan({ visitId: 'v1', at: 22 });
  assert.deepEqual(frameOnly.loans.get('L-v1').parts, []);
  assert.equal(frameOnly.parts.get('Q2').frameId, null);
  assert.equal(frameOnly.occupancy('part', 'Q2').occupied, false);
  assert.equal(frameOnly.occupancy('frame', 'P7').custodian.customer, 'D');
  assert.ok(result.assessment.conflicts.some((c) => c.visitId === 'v2'));
  assert.ok(frameOnly.optionsForVisit('v2', 22).every((o) => !o.ok));

  // 连替件借出：P7+Q2 给 D，押金绑定实取组合，E 回读看到 Q2 被占用
  const withPart = buildBaseEngine(input);
  withPart.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: ['Q2'], at: 21, acknowledgeConflict: true });
  withPart.pickupLoan({ visitId: 'v1', at: 22 });
  assert.deepEqual(withPart.loans.get('L-v1').parts, ['Q2']);
  assert.equal(withPart.occupancy('part', 'Q2').customer, 'D');
  assert.equal(withPart.contracts.get('p2').actualBinding.scope.join('+'), 'P7+Q2');
  assert.ok(withPart.optionsForVisit('v2', 22).every((o) => !o.ok));

  // 默认严格模式拦截贪心安排，且不落任何租约
  const greedy = buildBaseEngine(input);
  assert.throws(
    () => greedy.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: ['Q2'], at: 21 }),
    (e) => e.code === 'LOAN_NOT_FEASIBLE' && e.details.errors.some((x) => x.code === 'ALLOCATION_CONFLICT'),
  );
  assert.equal(greedy.loans.size, 0);
  assert.equal(greedy.visits.get('v1').status, 'requested');
});

test('p2 押金从申请 [P7] 改绑实取 [P9]，原申请范围保留可查', () => {
  const svc = buildBaseEngine(input);
  svc.handleEvent({ kind: 'loan-accepted', visit: 'v1', frame: 'P9', at: 21 });
  svc.handleEvent({ kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 });
  const p2 = svc.contracts.get('p2');
  assert.equal(p2.status, 'held');
  assert.deepEqual(p2.actualBinding.scope, ['P9']);
  assert.deepEqual(p2.requestedBinding, { frameId: 'P7', parts: [] });
  assert.ok(svc.feeActions.some((f) => f.type === 'deposit-rebound-to-actual-config'));
});

test('同一件绕回同槽建立新代次；判不可复用则隔离禁止装架', () => {
  const loop = buildBaseEngine(input);
  loop.benchStart({ part: 'Q2', at: 20 });
  loop.confirmRemoved({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 27 });
  loop.completeInspection({ part: 'Q2', at: 28, verdict: 'reusable' });
  assert.equal(recheckP7Cap(loop).current, null);
  loop.mountPart({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 30, source: 'reassembly' });
  const r = recheckP7Cap(loop);
  assert.equal(r.current.partId, 'Q2');
  assert.equal(r.current.sinceAt, 30);
  assert.ok(loop.parts.get('Q2').mountEpoch >= 2);

  const condemned = buildBaseEngine(input);
  condemned.benchStart({ part: 'Q2', at: 20 });
  condemned.confirmRemoved({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 27 });
  condemned.completeInspection({ part: 'Q2', at: 28, verdict: 'condemned' });
  assert.equal(condemned.parts.get('Q2').lifecycle, 'condemned');
  assert.throws(() => condemned.mountPart({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 29 }), (e) => e.code === 'PART_CONDEMNED');
  assert.ok(condemned.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 29).errors.some((e) => e.code === 'PART_CONDEMNED'));
});

test('snapshot 是 JSON 安全的逐项回读，含全部必备区段', () => {
  const svc = buildBaseEngine(input);
  const snap = svc.snapshot();
  assert.ok(JSON.stringify(snap).length > 1000);
  for (const key of ['frames', 'parts', 'contracts', 'visits', 'loans', 'slotRecheck', 'feeConfirmations', 'waiting', 'holdings', 'availability', 'evidenceCounts']) {
    assert.ok(key in snap, `缺少回读区段 ${key}`);
  }
});
