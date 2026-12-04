// 两条 replays 分支的“值班员实办脚本”与全量不变量核验。
// 分支一 reuse-complete-now：维修改期 29；D(v1) 改领已实证 frame 的 P9；E(v2) 按时领走 P7+Q2。
// 分支二 inspect-part-as-agreed：Q2 按约实上维修台；D 领 P9；E 接受 [30,40] 改期；
//   Q1@26 交回、p1@27 结案；Q2@27 实物离架、@28 检后交回复用；@30 复装+重新实证，E 在新窗口领走。
import { buildBaseEngine, createChecks } from './world.mjs';
import { LATE_REPORTS, PRESS_PACKETS } from './device-feed.mjs';

// E 的户外 [P7,Q2] 新押金合同金额（演练单位；inputs 未给 E 费用行，由服务在实办时按实取配置建立）。
export const V2_DEPOSIT_AMOUNT = 150;

function isOk(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

function findWork(input, id) {
  return (input.work ?? []).find((w) => w.id === id);
}

// ---------------------------------------------------------------- 分支一

export function runBranchA(input) {
  const svc = buildBaseEngine(input);
  const checks = createChecks();
  const trace = [];
  const step = (id, label, fn, command) => {
    let result;
    let error = null;
    try {
      result = fn();
    } catch (e) {
      error = e;
    }
    trace.push({ id, label, command, result: result ?? null, error: error ? { code: error.code, message: error.message } : null });
    if (error) throw error;
    return result;
  };

  // 共同决定之一：p1 组合押金此刻不能全额结案（Q1 未回），但允许对已查验的 P7 办局部清账。
  const partial = step('common-partial-p1', '原合同 p1：P7 已退归，先局部释放架体份额 100', () =>
    svc.releasePartial({ contractId: 'p1', items: ['P7'], amount: 100, at: 20, reason: 'P7 已于 t=12 实收回柜；Q1 仍在工地 yard-c，按 partialReleaseAllowed 只清已查验独立部分' }),
    { kind: 'partial-release', contractId: 'p1', items: ['P7'], amount: 100, at: 20 });
  checks.check('A-01 局部清账留痕', partial.amount === 100 && svc.contracts.get('p1').status === 'partial-released',
    `p1 releases=${JSON.stringify(svc.contracts.get('p1').releases)}`);

  // A-01 维修岗同意把 Q2 的拆检窗口改到 29（mayRescheduleUntil=29，含端点）。
  step('A-01-reschedule', '维修岗同意 Q2 排班改期至 29', () =>
    svc.handleEvent({ kind: 'agreed-reschedule', owner: 'bay', newStart: 29, at: 21 }),
    { kind: 'agreed-reschedule', owner: 'bay', newStart: 29, at: 21 });
  const q2 = svc.parts.get('Q2');
  checks.check('A-02 改期后维修未实领、Q2 仍在 P7 槽', q2.maintenance.status === 'rescheduled' && q2.maintenance.span[0] === 29 && q2.frameId === 'P7' && q2.lifecycle === 'mounted',
    `maintenance=${q2.maintenance.status} span=${JSON.stringify(q2.maintenance.span)} q2=${q2.lifecycle}/${q2.frameId}`);

  // A-02 D（v1，只要架体，接受 P9 替代）受理并于 22 实领 P9。
  step('A-02-loan-v1-P9', '柜台受理 v1/D：实取 P9 裸架（acceptedAlternates 含 P9）', () =>
    svc.handleEvent({ kind: 'loan-accepted', visit: 'v1', frame: 'P9', at: 21 }),
    { kind: 'loan-accepted', visit: 'v1', frame: 'P9', at: 21 });
  step('A-03-pickup-v1-P9', 'v1/D 实领 P9', () =>
    svc.handleEvent({ kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 }),
    { kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 });
  const p2 = svc.contracts.get('p2');
  const loanV1 = svc.loans.get('L-v1');
  checks.check('A-03 D 实持 P9 裸架，p2 押金改绑实取配置 [P9]',
    loanV1.status === 'picked-up' && loanV1.frameId === 'P9' && loanV1.parts.length === 0 &&
    p2.status === 'held' && p2.actualBinding.scope.join('+') === 'P9' && p2.requestedBinding.frameId === 'P7',
    `loan=${JSON.stringify({ f: loanV1.frameId, p: loanV1.parts, s: loanV1.status })} p2.actual=${JSON.stringify(p2.actualBinding?.scope)} requested=${JSON.stringify(p2.requestedBinding)}`);
  checks.check('A-04 P9 架体持有归 D', svc.frames.get('P9').custodian.customer === 'D' && svc.frames.get('P9').status === 'on-loan',
    JSON.stringify(svc.frames.get('P9').custodian));

  // A-04 E（v2，户外，只相容 P7）23 实领已实证的 P7+Q2（f-safe validUntil=29）。
  step('A-04-pickup-v2-P7Q2', '柜台实办 v2/E：P7 连唯一替件 Q2 出库（户外实证有效至 29）', () =>
    svc.handleEvent({ kind: 'picked-up', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 23 }),
    { kind: 'picked-up', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 23 });
  const loanV2 = svc.loans.get('L-v2');
  const p3 = svc.contracts.get('p-v2');
  checks.check('A-05 E 按时实持 P7+Q2，新押金 p-v2 绑定实取组合 [P7,Q2]',
    loanV2?.status === 'picked-up' && loanV2.parts.join('+') === 'Q2' && loanV2.pickedAt === 23 &&
    p3?.status === 'held' && p3.scope.join('+') === 'P7+Q2' && p3.amount === V2_DEPOSIT_AMOUNT,
    `L-v2=${JSON.stringify(loanV2 ? { s: loanV2.status, p: loanV2.parts, at: loanV2.pickedAt } : null)} p3=${p3 ? `${p3.id}:${p3.scope.join('+')}:${p3.amount}` : 'missing'}`);
  checks.check('A-06 Q2 占用回读为 E 的租约，而非维修台', svc.occupancy('part', 'Q2').occupied && svc.occupancy('part', 'Q2').customer === 'E' && svc.occupancy('part', 'Q2').by === 'loan',
    JSON.stringify(svc.occupancy('part', 'Q2')));

  // A-05 检后询问到达：Q2 已在客户处，只能排队等待，不得撤件。
  const taskAsk = step('A-05-after-inspection-asked', '维修/柜台对 Q2 提出检后安排（Q2 已随 E 出库）', () =>
    svc.handleEvent({ kind: 'after-inspection-asked', part: 'Q2', at: 25 }),
    { kind: 'after-inspection-asked', part: 'Q2', at: 25 });
  checks.check('A-07 检后询问登记为“等租约归还”，未撤回 E 已带走的 Q2',
    taskAsk.mode === 'wait-loan-return' && taskAsk.loanId === 'L-v2' && svc.parts.get('Q2').loanId === 'L-v2',
    JSON.stringify(taskAsk));

  // A-06 原附件 Q1 从工地实际交回。
  step('A-06-return-Q1', 'C 自 yard-c 实际交回原附件 Q1', () =>
    svc.handleEvent({ kind: 'returned', customer: 'C', part: 'Q1', from: 'yard-c', at: 26 }),
    { kind: 'returned', customer: 'C', part: 'Q1', from: 'yard-c', at: 26 });
  const p1 = svc.contracts.get('p1');
  checks.check('A-08 p1 组合两标的 [P7,Q1] 均有实际归还查验', p1.scope.join('+') === 'P7+Q1' && ['P7', 'Q1'].every((i) => p1.verifications.some((v) => v.item === i)),
    JSON.stringify(p1.verifications));

  // A-07 凭 C-original 凭据申请结案。
  const settlement = step('A-07-settle-p1', '凭 previousReceipt=C-original 办理 p1 押金结案', () =>
    svc.handleEvent({ kind: 'fee-settlement-claimed', customer: 'C', receipt: 'C-original', at: 27 }),
    { kind: 'fee-settlement-claimed', customer: 'C', receipt: 'C-original', at: 27 });
  checks.check('A-09 p1 结案：局部释放 100 + 本次结清 100 = 200，原 scope 不被改写',
    p1.status === 'settled' && settlement.releasedNow === 100 && settlement.previouslyReleased === 100 && settlement.refund === 200 && p1.scope.join('+') === 'P7+Q1',
    JSON.stringify({ status: p1.status, settlement }));
  checks.check('A-10 原合同结案不影响 D/E 两份新承诺及其押金',
    p2.status === 'held' && p2.actualBinding.scope.join('+') === 'P9' && p3.status === 'held' && p3.scope.join('+') === 'P7+Q2' &&
    svc.loans.get('L-v1').status === 'picked-up' && svc.loans.get('L-v2').status === 'picked-up',
    `p2=${p2.status}/${p2.actualBinding.scope.join('+')} p3=${p3.status}/${p3.scope.join('+')}`);

  // 旧工站迟报 / 绕回来件（分支一时间线里 Q2 已在 E 处）：只入证据，不改持有。
  for (const packet of LATE_REPORTS) svc.ingestRack({ ...packet });
  const recheck = svc.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap');
  checks.check('A-11 读头流乱序可识别（b3@8 在 b2@18 之后到达）且旧 Q1 扫描被隔离',
    recheck.arrivalOrderInversion && recheck.lateReportsQuarantined.some((r) => r.id === 'b3' && r.partId === 'Q1'),
    JSON.stringify({ inversion: recheck.arrivalOrderInversion, quarantined: recheck.lateReportsQuarantined }));
  checks.check('A-12 迟报不改变 Q2 归属（仍在 E 的 L-v2），也未产生任何新拆件出库',
    svc.parts.get('Q2').loanId === 'L-v2' && svc.parts.get('Q2').custody.customer === 'E' &&
    svc.domainEvents.filter((e) => e.type === 'part-removed' && e.at >= 23).length === 0,
    `Q2=${JSON.stringify({ loan: svc.parts.get('Q2').loanId, custody: svc.parts.get('Q2').custody })}`);

  const snap = svc.snapshot();
  checks.check('A-13 逐项回读齐备（架体/部件/合同/承诺/租约/槽复查/费用确认/等待）',
    ['frames', 'parts', 'contracts', 'visits', 'loans', 'slotRecheck', 'feeConfirmations', 'waiting', 'holdings'].every((k) => Array.isArray(snap[k]) || typeof snap[k] === 'object'),
    `sections=${Object.keys(snap).join(',')}`);
  checks.check('A-14 等待清单含 Q2 检后询问（等 E 归还），不含已结案 p1 欠件',
    snap.waiting.some((w) => w.kind === 'inspection-request' && w.partId === 'Q2' && w.mode === 'wait-loan-return') &&
    !snap.waiting.some((w) => w.kind === 'original-return-obligation' && w.itemId === 'Q1'),
    JSON.stringify(snap.waiting));

  return { case: 'reuse-complete-now', title: '安排一：另一架体先兑现 D，P7+Q2 保留给 E 按时领走，维修改期', trace, checks: checks.checks, snapshot: snap };
}

// ---------------------------------------------------------------- 分支二

export function runBranchB(input) {
  const svc = buildBaseEngine(input);
  const checks = createChecks();
  const trace = [];
  const step = (id, label, fn, command) => {
    let result;
    let error = null;
    try {
      result = fn();
    } catch (e) {
      error = e;
    }
    trace.push({ id, label, command, result: result ?? null, error: error ? { code: error.code, message: error.message } : null });
    if (error) throw error;
    return result;
  };

  step('common-partial-p1', '原合同 p1：P7 局部清账 100', () =>
    svc.releasePartial({ contractId: 'p1', items: ['P7'], amount: 100, at: 20, reason: '同分支一' }),
    { kind: 'partial-release', contractId: 'p1', items: ['P7'], amount: 100, at: 20 });

  // B-01 维修岗按约定实际开工（岗位确证）：Q2 硬阻断借出。
  step('B-01-bench-start', '维修站实领 Q2 并开工（work-bench-start@20）', () =>
    svc.handleEvent({ kind: 'work-bench-start', part: 'Q2', at: 20 }),
    { kind: 'work-bench-start', part: 'Q2', at: 20 });
  const blockedAt23 = svc.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 23);
  checks.check('B-01 Q2 已实上维修台，@23 试图给 E 办 P7+Q2 被硬阻断',
    !blockedAt23.ok && blockedAt23.errors.some((e) => e.code === 'PART_IN_REPAIR'),
    blockedAt23.errors.map((e) => e.code).join( ','));

  // B-02 D 仍由 P9 兑现（@22 实领）。
  step('B-02-pickup-v1-P9', 'v1/D 实领 P9', () =>
    svc.handleEvent({ kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 }),
    { kind: 'picked-up', visit: 'v1', frame: 'P9', at: 22 });
  checks.check('B-02 D 经 P9 兑现且 p2 绑定 [P9]',
    svc.loans.get('L-v1').status === 'picked-up' && svc.contracts.get('p2').actualBinding.scope.join('+') === 'P9',
    JSON.stringify(svc.contracts.get('p2').actualBinding));

  // B-03 E 接受改期窗口 [30,40]。
  step('B-03-delay-v2', 'E 接受延迟领取，新窗口 [30,40]', () =>
    svc.handleEvent({ kind: 'delay-accepted', visit: 'v2', newWindow: [30, 40], at: 23 }),
    { kind: 'delay-accepted', visit: 'v2', newWindow: [30, 40], at: 23 });
  checks.check('B-03 v2 状态 delayed 且窗口 [30,40]', svc.visits.get('v2').status === 'delayed' && JSON.stringify(svc.visits.get('v2').window) === JSON.stringify({ start: 30, end: 40 }),
    JSON.stringify(svc.visits.get('v2').window));

  // B-04 Q1 交回；B-05 p1 结案。
  step('B-04-return-Q1', 'C 交回 Q1@26', () => svc.handleEvent({ kind: 'returned', customer: 'C', part: 'Q1', from: 'yard-c', at: 26 }),
    { kind: 'returned', customer: 'C', part: 'Q1', at: 26 });
  const settlement = step('B-05-settle-p1', 'p1 凭原凭据结案@27', () =>
    svc.handleEvent({ kind: 'fee-settlement-claimed', customer: 'C', receipt: 'C-original', at: 27 }),
    { kind: 'fee-settlement-claimed', customer: 'C', receipt: 'C-original', at: 27 });
  checks.check('B-04 p1 同样按原 scope 结清 200，与 Q2 检修/重组装无关',
    svc.contracts.get('p1').status === 'settled' && settlement.refund === 200, `settlement=${settlement.id}`);

  // B-06 w7 removed@27 才是 Q2 实物离架确证；压脚 pf3 释放佐证。
  const w7 = findWork(input, 'w7');
  step('B-06-removed-Q2', '设备来件 w7：Q2@27 实物离架（removed，而非 removal-request）', () =>
    svc.handleEvent({ ...w7 }), { ...w7 });
  svc.ingestPress(PRESS_PACKETS[2]);
  const slotAfterRemove = svc.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap');
  checks.check('B-05 removed 后 P7/cap 当前代次清空，Q2 进入维修实物 custody',
    slotAfterRemove.current === null && svc.parts.get('Q2').frameId === null && svc.parts.get('Q2').lifecycle === 'bench' && svc.parts.get('Q2').maintenance.physicalRemoved === true,
    `slot.current=${JSON.stringify(slotAfterRemove.current)} q2=${svc.parts.get('Q2').lifecycle}`);
  checks.check('B-06 压脚释放信号已入槽位复查', slotAfterRemove.press?.seated === false && slotAfterRemove.press?.at === 27,
    JSON.stringify(slotAfterRemove.press));

  // 旧工站迟报在拆件之后抵达：不得复活槽位、不得令 Q2 重新出库。
  for (const packet of LATE_REPORTS) svc.ingestRack({ ...packet });
  const recheckLate = svc.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap');
  const lateObs = svc.rackEvidence.filter((r) => ['lr1', 'lr2'].includes(r.id));
  checks.check('B-07 旧工站迟报全部判为旧代次/旧信号隔离，槽位仍空',
    recheckLate.current === null && lateObs.every((r) => r.reconciliation?.stale === true) && recheckLate.physicalOccupancy === false,
    JSON.stringify({ current: recheckLate.current, recon: lateObs.map((r) => ({ id: r.id, action: r.reconciliation.action, stale: r.reconciliation.stale })), occ: recheckLate.physicalOccupancy }));
  const assessAfterRemove = svc.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 28);
  checks.check('B-08 拆件+迟报后任何 P7+Q2 出库尝试仍被拒（维修中且未复装）',
    !assessAfterRemove.ok && assessAfterRemove.errors.some((e) => ['PART_IN_REPAIR', 'PART_NOT_MOUNTED'].includes(e.code)),
    assessAfterRemove.errors.map((e) => e.code).join( ','));

  // B-08 检后交回：判可复用（after-inspection-received@28）。
  const wo = step('B-08-inspection-received', '维修检后交回 Q2，结论可复用@28', () =>
    svc.handleEvent({ kind: 'after-inspection-received', part: 'Q2', at: 28, verdict: 'reusable' }),
    { kind: 'after-inspection-received', part: 'Q2', at: 28 });
  const assessReleased = svc.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 28);
  checks.check('B-09 检后可复用只解除维修阻断；未复装前仍不能出库（PART_NOT_MOUNTED）',
    wo.status === 'released' && svc.parts.get('Q2').lifecycle === 'available' && !assessReleased.ok && assessReleased.errors.some((e) => e.code === 'PART_NOT_MOUNTED'),
    assessReleased.errors.map((e) => e.code).join( ','));

  // B-09 检后询问 → 值班员实际组装复借。
  const task = step('B-09-asked-reassemble', '柜台收到检后询问，发起组装复借', () =>
    svc.handleEvent({ kind: 'after-inspection-asked', part: 'Q2', at: 28 }),
    { kind: 'after-inspection-asked', part: 'Q2', at: 28 });

  // B-10 @30 复装 Q2（新附件代次）+ 压脚压紧 pf4 + 重新做 outdoor 实证（有效至 40，覆盖新窗口）。
  step('B-10-reassemble', '值班员/维修把 Q2 复装回 P7 cap（新代次 Q2#2），压脚压紧', () => {
    const mounted = svc.mountPart({ frameId: 'P7', slot: 'cap', partId: 'Q2', at: 30, source: 'reassembly-after-inspection' });
    svc.ingestPress(PRESS_PACKETS[3]);
    return mounted;
  }, { kind: 'reassembled', frame: 'P7', slot: 'cap', part: 'Q2', at: 30 });
  svc.addInspection({ id: 'f-safe-b2', frame: 'P7', parts: ['Q2'], profile: 'outdoor', at: 30, validUntil: 40, note: '检后复装重新实证 outdoor' });
  const recheckReassembled = svc.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap');
  checks.check('B-10 复装产生 Q2 新代次且压脚压紧，旧迟报未参与本次出库依据',
    recheckReassembled.current?.partId === 'Q2' && recheckReassembled.current.sinceAt === 30 && recheckReassembled.press?.seated === true,
    JSON.stringify({ current: recheckReassembled.current, press: recheckReassembled.press }));

  // B-11/B-12 在 [30,40] 窗口内受理并实领。
  step('B-11-loan-v2-delayed-window', '在改期窗口 [30,40] 内受理 v2：P7+Q2（新实证有效至 40）', () =>
    svc.handleEvent({ kind: 'loan-accepted', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 30 }),
    { kind: 'loan-accepted', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 30 });
  step('B-12-pickup-v2-in-window', 'E 于 @31 在新窗口内实领 P7+Q2', () =>
    svc.handleEvent({ kind: 'picked-up', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 31 }),
    { kind: 'picked-up', visit: 'v2', frame: 'P7', parts: ['Q2'], at: 31 });
  svc.resolveTask(task.id, 'done');

  const loanV2 = svc.loans.get('L-v2');
  const p3 = svc.contracts.get('p-v2');
  checks.check('B-11 E 在改期窗口内按时领走复装实证后的 P7+Q2，新押金绑定实取配置',
    loanV2.status === 'picked-up' && loanV2.pickedAt === 31 && loanV2.pickedAt >= 30 && loanV2.pickedAt <= 40 &&
    p3.scope.join('+') === 'P7+Q2' && p3.amount === V2_DEPOSIT_AMOUNT,
    `pickedAt=${loanV2.pickedAt} window=${JSON.stringify(svc.visits.get('v2').window)} p3=${p3?.scope.join('+')}`);
  const q2gens = svc.parts.get('Q2').generations.map((g) => `${g.at}:${g.via}:${g.stale ? 'stale' : 'live'}`);
  checks.check('B-12 Q2 代次链保留（@18 装→@27 拆→@30 复装新代次），身份始终是贴签 Q2',
    svc.parts.get('Q2').mountEpoch >= 2 && svc.parts.get('Q2').loanId === 'L-v2' && q2gens.some((g) => g.startsWith('18:')) && q2gens.some((g) => g.startsWith('30:')),
    JSON.stringify(q2gens));
  checks.check('B-13 分支二终态：D 持 P9、E 持 P7+Q2、p1 已结案、p2/p-v2 各自独立',
    svc.frames.get('P9').custodian.customer === 'D' && svc.frames.get('P7').custodian.customer === 'E' &&
    svc.contracts.get('p1').status === 'settled' && svc.contracts.get('p2').status === 'held' && p3.status === 'held',
    JSON.stringify({ P9: svc.frames.get('P9').custodian, P7: svc.frames.get('P7').custodian, p1: svc.contracts.get('p1').status }));

  const snap = svc.snapshot();
  checks.check('B-14 终态等待清单不再有 Q2 维修/改期欠件（v2 已领），仅留可查流水',
    !snap.waiting.some((w) => w.partId === 'Q2' && ['maintenance-in-bench', 'delayed-pickup-window'].includes(w.kind)),
    JSON.stringify(snap.waiting));
  return { case: 'inspect-part-as-agreed', title: '安排二：按约检件、D 改领 P9、E 改期；检后复装重新实证再复借', trace, checks: checks.checks, snapshot: snap };
}

// ---------------------------------------------------------------- 柜台能力核验

export function runCapabilityChecks(input) {
  const checks = createChecks();

  // C0：默认严格模式下，把唯一 P7+Q2 给 D 的贪心安排会被冲突防护拦下，且不产生租约。
  {
    const eng = buildBaseEngine(input);
    const attempt = isOk(() => eng.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: ['Q2'], at: 21 }));
    const code = attempt.error?.code;
    const conflict = attempt.error?.details?.errors?.some((e) => e.code === 'ALLOCATION_CONFLICT');
    checks.check('CAP-01 贪心把 P7+唯一替件给 D 时默认拦截并指出 v2 冲突',
      !attempt.ok && code === 'LOAN_NOT_FEASIBLE' && conflict && eng.visits.get('v1').status === 'requested' && eng.loans.size === 0,
      `code=${code} conflict=${conflict}`);
  }

  // C1：值班员实办“仅借架体”——当场把槽上 Q2 拆下留站，P7 裸架给 D；冲突经显式确认受理。
  {
    const eng = buildBaseEngine(input);
    const res = isOk(() => eng.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: [], at: 21, unlistedMounted: 'remove', acknowledgeConflict: true }));
    checks.check('CAP-02 仅借架体可实办：未列入的在册 Q2 被实物拆下',
      res.ok && eng.parts.get('Q2').frameId === null && eng.slotRecheck().find((r) => r.frameId === 'P7' && r.slot === 'cap').current === null,
      res.ok ? 'Q2 removed from P7' : res.error.message);
    eng.cancelMaintenance({ part: 'Q2', at: 21, reason: '仅借 P7 的柜台办理使原维修排班失去对象，排班取消另排' });
    eng.pickupLoan({ visitId: 'v1', at: 22 });
    const loan = eng.loans.get('L-v1');
    const q2occ = eng.occupancy('part', 'Q2');
    const p7occ = eng.occupancy('frame', 'P7');
    const v2options = eng.optionsForVisit('v2', 22);
    const v2optionSummary = v2options.map((o) => ({ f: o.frameId, p: o.parts, ok: o.ok, codes: o.errors.map((e) => e.code) }));
    checks.check('CAP-03 D 实持 P7 裸架（押金绑定 [P7]），后来领件方回读可见 Q2 未被占用、P7 已被 D 占用',
      loan.status === 'picked-up' && loan.parts.length === 0 && eng.contracts.get('p2').actualBinding.scope.join('+') === 'P7' &&
      q2occ.occupied === false && p7occ.occupied === true && p7occ.custodian.customer === 'D',
      `Q2=${JSON.stringify(q2occ)} P7=${JSON.stringify(p7occ)}`);
    checks.check('CAP-04 该选择的下游影响可查：v2 户外配置在 @22 无可行选项（P7 在 D 手、Q2 未复装未实证）',
      v2options.length > 0 && v2options.every((o) => !o.ok) && res.value.assessment.conflicts.some((c) => c.visitId === 'v2'),
      JSON.stringify(v2optionSummary));
  }

  // C2：值班员也可实办“连替件借出”——P7+Q2 一起给 D，押金绑定实取组合，后续领件方看到 Q2 被占用。
  {
    const eng = buildBaseEngine(input);
    const res = isOk(() => eng.acceptLoan({ visitId: 'v1', frameId: 'P7', parts: ['Q2'], at: 21, acknowledgeConflict: true }));
    eng.pickupLoan({ visitId: 'v1', at: 22 });
    const loan = eng.loans.get('L-v1');
    const p2 = eng.contracts.get('p2');
    const q2occ = eng.occupancy('part', 'Q2');
    const v2options = eng.optionsForVisit('v2', 22);
    const v2summary = v2options.map((o) => ({ f: o.frameId, p: o.parts, codes: o.errors.map((e) => e.code) }));
    checks.check('CAP-05 连替件借出可实办：D 持 P7+Q2，p2 押金改绑 [P7,Q2]',
      res.ok && loan.status === 'picked-up' && loan.parts.join('+') === 'Q2' && p2.actualBinding.scope.join('+') === 'P7+Q2',
      `loan=${JSON.stringify(loan.parts)} p2=${JSON.stringify(p2.actualBinding?.scope)}`);
    checks.check('CAP-06 后来的 E 回读得到“Q2 已被 D 的租约占用”，且 v2 按原期限无合规户外配置',
      q2occ.occupied && q2occ.customer === 'D' && q2occ.loanId === 'L-v1' && v2options.every((o) => !o.ok),
      `Q2=${JSON.stringify(q2occ)} v2=${JSON.stringify(v2summary)}`);
  }

  // C3：t=20 两个决定分离——p1 不能结案，但 v1 经 P9 可借、v2 唯一合规配置是 P7+Q2、P9 不能户外。
  {
    const eng = buildBaseEngine(input);
    const claim = isOk(() => eng.claimSettlement({ customer: 'C', receipt: 'C-original', at: 20 }));
    const viaP9 = eng.assessAllocation('v1', { frameId: 'P9', parts: [] }, 20);
    const outdoorP7Q2 = eng.assessAllocation('v2', { frameId: 'P7', parts: ['Q2'] }, 20);
    const outdoorP9 = eng.assessAllocation('v2', { frameId: 'P9', parts: [] }, 20);
    checks.check('CAP-07 决定分离：@20 p1 缺 Q1 不可结案（DEPOSIT_NOT_CLOSABLE）',
      !claim.ok && claim.error.code === 'DEPOSIT_NOT_CLOSABLE' && claim.error.details.missing.includes('Q1'),
      claim.ok ? 'unexpected settled' : claim.error.code);
    checks.check('CAP-08 @20 架体租约 v1 可经 P9 办理；v2 户外仅 P7+Q2 实证有效，P9 裸架不满足 outdoor',
      viaP9.ok && outdoorP7Q2.ok && !outdoorP9.ok && outdoorP9.errors.some((e) => e.code === 'PROFILE_NOT_VERIFIED'),
      `v1P9=${viaP9.ok} v2P7Q2=${outdoorP7Q2.ok} v2P9=${outdoorP9.errors.map((e) => e.code).join(',')}`);
  }

  return { id: 'counter-capability', title: '柜台两种实物要求（仅借架体 / 连替件借出）与决定分离核验', checks: checks.checks };
}

// ---------------------------------------------------------------- 总报告

export async function runScenario(input, options = {}) {
  const branchA = runBranchA(input);
  const branchB = runBranchB(input);
  const capability = runCapabilityChecks(input);
  const checks = [...branchA.checks, ...branchB.checks, ...capability.checks];
  const report = {
    schema: 'exchange-skid-scenario-report/v1',
    generatedAt: new Date().toISOString(),
    branches: [branchA, branchB],
    capabilities: [capability],
    checks,
    allPassed: checks.every((c) => c.ok),
  };
  if (typeof options.submit === 'function') {
    const submissions = [];
    for (const branch of report.branches) {
      for (const step of branch.trace) {
        const id = `scenario-${branch.case}-${step.id}`;
        const receipt = await options.submit(id, step.command);
        submissions.push({ id, receipt });
      }
    }
    report.tcpSubmissions = { count: submissions.length, submissions };
  }
  if (options.tcp) report.tcp = options.tcp;
  return report;
}

export function summarizeChecks(report) {
  const passed = report.checks.filter((c) => c.ok).length;
  return { total: report.checks.length, passed, failed: report.checks.length - passed };
}
