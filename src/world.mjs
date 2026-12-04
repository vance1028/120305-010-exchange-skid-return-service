// 从 inputs.json 构建两条回放分支共同的基准世界（decisionPrefix 时刻 t≈20）。
import { Service } from './engine.mjs';
import { PART_CATALOG, PRESS_PACKETS } from './device-feed.mjs';

/**
 * @param {object} input 解析后的 inputs.json（或经 TCP 读回的同构数据流）
 * @param {object} opts
 * @param {boolean} [opts.press=true] 是否注入合成压脚信号
 * @param {number[]} [opts.pressIndexes] 选用的压脚记录下标（默认基础两条 pf1/pf2）
 */
export function buildBaseEngine(input, opts = {}) {
  const service = new Service({ station: input.station ?? null });

  for (const kit of input.kits ?? []) service.registerKit(kit);
  for (const part of PART_CATALOG) service.registerPart(part);
  for (const fee of input.fees ?? []) service.registerContract(fee);
  for (const visit of input.visits ?? []) service.registerVisit(visit);
  for (const cert of input.wholeFrameInspection ?? []) service.addInspection(cert);

  // 搬运读头流严格按流内（游标/到达）顺序接入：b1 presence@14、b2 identified Q2@18、
  // b3 identified Q1@8（旧扫描后到）。代次合并在引擎内完成，不能按数组顺序“最后一条覆盖”。
  for (const rack of input.racks ?? []) service.ingestRack(rack);

  // work 流中的真实来历（无独立 at 的链路线索只做来源留痕；w6 拆卸排班登记）。
  for (const w of input.work ?? []) {
    if (w.kind === 'taken') {
      service.recordProvenance({ partId: w.part, frameId: w.frame, at: null, text: `work ${w.id}：Q2 等件从 ${w.frame} 被维修站领走（to=${w.to}），承担当前实物维护` });
    } else if (w.kind === 'returned') {
      service.recordProvenance({ partId: w.part, at: null, text: `work ${w.id}：${w.part} 从 ${w.from} 退回（工地留存），实际交回时刻见柜台来件` });
    } else if (w.kind === 'available') {
      service.recordProvenance({ frameId: w.frame, at: w.at, text: `work ${w.id}：${w.frame}（part=${w.part ?? 'null'}）处于 available` });
    } else if (w.kind === 'removal-request') {
      service.requestRemoval({ frameId: w.frame, slot: w.slot, partId: w.part, at: w.at, source: `work:${w.id}` });
    }
    // w2 installed / w4 fit-test 与 decisionPrefix、wholeFrameInspection 同源，由权威事件/实证登记处理；
    // w7 removed 只在“按约定检件”分支的时间线中作为实物离架确证使用。
  }

  // 压脚检测：基础机械就位信号（只佐证压紧，不证明身份）。
  if (opts.press !== false) {
    const indexes = opts.pressIndexes ?? [0, 1];
    for (const i of indexes) {
      const packet = PRESS_PACKETS[i];
      if (packet) service.ingestPress(packet);
    }
  }

  // 两条分支共同的实际观测（decisionPrefix 按资料给出的顺序办理）。
  for (const event of input.decisionPrefix ?? []) service.handleEvent(event);

  return service;
}

/** 采集一组断言的小工具。 */
export function createChecks() {
  const checks = [];
  return {
    checks,
    check(id, name, condition, detail = '') {
      checks.push({ id, name, ok: Boolean(condition), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
      return Boolean(condition);
    },
    get allPassed() {
      return checks.every((c) => c.ok);
    },
  };
}
