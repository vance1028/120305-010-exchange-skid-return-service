// 循环运输底架：返修 / 复借 / 押金办理领域内核（零依赖，纯 Node ESM）。
//
// 核心不变量：
//  1. 搬运读头的 presence 只证明“槽里有物”，identified + 贴签扫描才证明附件身份；
//     设备换位、断线补传、同槽绕回只追加/关闭“本体-插槽-附件代次”，旧时间戳的
//     迟报不得回退当前代次，更不得让已拆件重新出库。
//  2. “能否借出”与“原组合押金能否结案”是两个独立决定；押金始终按原合同
//     contractScope 与 previousReceipt 追查，不被重新组装或新客户实领改变。
//  3. 维修站实际接件（work-bench-start）后，依赖该件的借出必须阻断；只有检后
//     交回可复用或判不可复用，才继续后续借出/费用处理。
//  4. 新租约的押金绑定“实取配置”（架体 + 实际随架附件），而不是最初申请配置。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

const sameSet = (a = [], b = []) => {
  const x = [...a].map(String).sort();
  const y = [...b].map(String).sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

export class Service {
  constructor(options = {}) {
    this.stationConfig = options.station ?? null;
    this.clock = 0;
    /** @type {Map<string, any>} 架体本体（id 与 kits 定义同名，合成世界共 P7/P8/P9） */
    this.frames = new Map();
    /** @type {Map<string, any>} 附件实物（Q1 原件 / Q2 同外观替件） */
    this.parts = new Map();
    /** @type {Map<string, any>} 押金合同 */
    this.contracts = new Map();
    /** @type {Map<string, any>} 客户已接受的到访承诺 */
    this.visits = new Map();
    /** @type {Map<string, any>} 实办租约 */
    this.loans = new Map();
    /** 整架/配置实证记录（fit-test / wholeFrameInspection） */
    this.inspections = [];
    this.rackEvidence = [];
    this.pressEvidence = [];
    /** 不可变领域事件流水（每项办理都留痕） */
    this.domainEvents = [];
    /** 已作的费用确认（逐项可查） */
    this.feeActions = [];
    /** 等待任务 / 等待部件 */
    this.tasks = [];
    this._seq = 0;
  }

  nextId(prefix) {
    this._seq += 1;
    return `${prefix}-${this._seq}`;
  }

  emit(type, payload = {}) {
    const record = { seq: this.domainEvents.length + 1, type, at: payload.at ?? this.clock, ...payload };
    this.domainEvents.push(record);
    if (typeof record.at === 'number' && Number.isFinite(record.at) && record.at > this.clock) {
      this.clock = record.at;
    }
    return record;
  }

  requireFrame(frameId) {
    const frame = this.frames.get(frameId);
    if (!frame) throw new DomainError('UNKNOWN_FRAME', `未知架体：${frameId}`, { frameId });
    return frame;
  }

  requireSlot(frame, slotName) {
    const slot = frame.slots[slotName];
    if (!slot) throw new DomainError('UNKNOWN_SLOT', `架体 ${frame.id} 没有插槽 ${slotName}`, {
      frameId: frame.id, slot: slotName, known: Object.keys(frame.slots),
    });
    return slot;
  }

  requirePart(partId) {
    const part = this.parts.get(partId);
    if (!part) throw new DomainError('UNKNOWN_PART', `未知附件：${partId}`, { partId });
    return part;
  }

  requireVisit(visitId) {
    const visit = this.visits.get(visitId);
    if (!visit) throw new DomainError('UNKNOWN_VISIT', `未知到访/租约：${visitId}`, { visitId });
    return visit;
  }

  requireContract(contractId) {
    const contract = this.contracts.get(contractId);
    if (!contract) throw new DomainError('UNKNOWN_CONTRACT', `未知押金合同：${contractId}`, { contractId });
    return contract;
  }

  // ---------------------------------------------------------------- 注册资料

  registerKit(kit) {
    const slots = {};
    for (const name of kit.slots ?? []) {
      slots[name] = {
        frameId: kit.id,
        name,
        readerSignals: [],
        pressHistory: [],
        chain: [],
        currentAttachment: null, // {gid,partId,sinceAt,proof,boot,sourceSeq,scans:[]}
        physicalOccupancy: false,
        stateAt: 0,
        removalRequest: null,
        epoch: 0,
      };
    }
    this.frames.set(kit.id, {
      id: kit.id,
      kitId: kit.id,
      slots,
      location: 'depot',
      custodian: { type: 'depot' },
      status: 'available',
      notes: [],
    });
    this.emit('kit-registered', { frameId: kit.id, slots: kit.slots ?? [] });
    return this.frames.get(kit.id);
  }

  registerPart(part) {
    this.parts.set(part.id, {
      id: part.id,
      label: part.label ?? part.id,
      appearanceGroup: part.appearanceGroup ?? 'generic',
      lookAlikeWith: part.lookAlikeWith ?? [],
      role: part.role ?? 'attachment',
      originFrame: part.originFrame ?? null,
      lifecycle: 'stock', // stock|mounted|removed|bench|available|on-loan|condemned|returned
      frameId: null,
      slot: null,
      custody: { type: 'station' },
      loanId: null,
      maintenance: null,
      mountEpoch: 0,
      generations: [],
      history: [],
    });
    this.emit('part-registered', { partId: part.id, appearanceGroup: part.appearanceGroup });
    return this.parts.get(part.id);
  }

  registerContract(c) {
    this.contracts.set(c.id, {
      id: c.id,
      kind: c.kind ?? 'deposit', // frozen|asked|...
      customer: c.customer ?? null,
      amount: c.amount ?? 0,
      status: c.kind === 'asked' ? 'asked' : 'held',
      scope: [...(c.contractScope ?? c.scope ?? [])],
      scopeNote: c.scopeNote ?? null,
      receipt: c.previousReceipt ?? c.receipt ?? null,
      partialReleaseAllowed: !!c.partialReleaseAllowed,
      reservation: c.reservation ?? null,
      requestedBinding: c.frame ? { frameId: c.frame, parts: (c.contractScope ?? []).filter((x) => x !== c.frame) } : null,
      actualBinding: null,
      verifications: [], // {item,at,via,ref}
      releases: [], // {at,items,amount,reason}
      settlement: null,
      feeActions: [],
      source: c.source ?? 'inputs',
    });
    return this.requireContract(c.id);
  }

  registerVisit(v) {
    this.visits.set(v.id, {
      id: v.id,
      customer: v.customer,
      needs: [...(v.needs ?? [])],
      latestAt: v.latestAt ?? null,
      accepted: !!v.accepted,
      canUse: [...(v.canUse ?? [])],
      canWaitUntil: v.canWaitUntil ?? null,
      acceptedAlternates: [...(v.acceptedAlternates ?? [])],
      physicalArrival: v.physicalArrival ?? null,
      acceptsDelayOffer: !!v.acceptsDelayOffer,
      requestedAt: v.at ?? null,
      status: 'requested', // requested|allocated|picked-up|delayed|completed
      window: null, // {start,end} 改期后的可领取窗口
      delayHistory: [],
      allocation: null,
      loanId: null,
      depositContractId: this.#contractForReservation(v.id)?.id ?? null,
      notes: [],
    });
    return this.requireVisit(v.id);
  }

  #contractForReservation(visitId) {
    for (const c of this.contracts.values()) if (c.reservation === visitId) return c;
    return null;
  }

  addInspection(cert) {
    const parts = Array.isArray(cert.parts) ? [...cert.parts] : cert.part != null ? [cert.part] : [];
    const record = {
      id: cert.id ?? this.nextId('cert'),
      frameId: cert.frame ?? cert.frameId,
      parts,
      profile: cert.profile ?? 'frame',
      at: cert.at ?? this.clock,
      validUntil: cert.validUntil ?? null,
      result: cert.result ?? 'valid',
      note: cert.note ?? null,
    };
    this.inspections.push(record);
    this.emit('inspection-recorded', record);
    return record;
  }

  recordProvenance(note) {
    if (note.partId && this.parts.has(note.partId)) {
      this.requirePart(note.partId).history.push({ at: note.at ?? null, text: note.text });
    }
    if (note.frameId && this.frames.has(note.frameId)) {
      this.requireFrame(note.frameId).notes.push({ at: note.at ?? null, text: note.text });
    }
    this.emit('provenance-noted', note);
    return note;
  }

  // ------------------------------------------------------------ 设备来件接入

  /**
   * 搬运读头来件。rec.kind = 'presence'（早期读头，仅有物）或
   * 'identified'（新版读头 + 贴签身份）。流内到达顺序由 seq 保留；
   * rec.at 是业务时间，可能因断线补传而小于已处理代次。
   */
  ingestRack(rec) {
    const seq = this.rackEvidence.length + 1;
    const obs = {
      seq,
      id: rec.id ?? null,
      source: 'handling-reader',
      readerKind: rec.kind === 'identified' ? 'identified' : 'presence',
      boot: rec.boot ?? null,
      frameId: rec.frame,
      slot: rec.slot,
      partId: rec.part ?? null,
      at: Number.isFinite(rec.at) ? rec.at : null,
      note: rec.note ?? null,
      arrivalOrder: seq,
    };
    this.rackEvidence.push(obs);
    const frame = this.requireFrame(obs.frameId);
    const slot = this.requireSlot(frame, obs.slot);
    slot.readerSignals.push(obs);

    if (obs.readerKind === 'presence') {
      slot.chain.push({ kind: 'presence-signal', seq, at: obs.at, boot: obs.boot, proven: null, partId: null, note: obs.note });
      obs.reconciliation = this.#reconcilePresence(slot, obs);
    } else {
      obs.reconciliation = this.#reconcileScan(slot, obs);
    }
    this.emit('reader-report', { seq, frameId: obs.frameId, slot: obs.slot, readerKind: obs.readerKind, partId: obs.partId, at: obs.at, boot: obs.boot, reconciliation: obs.reconciliation.action });
    return obs;
  }

  #reconcilePresence(slot, obs) {
    const cur = slot.currentAttachment;
    const olderThanState = obs.at != null && slot.stateAt != null && obs.at < slot.stateAt;
    const stale = !!(cur && obs.at != null && cur.sinceAt != null && obs.at < cur.sinceAt) || olderThanState;
    if (stale) {
      // 旧工站断线补传 / 同槽绕回的有物信号：业务时间早于最近权威状态变更（如 removed@27），
      // 只入历史代次，不得把已拆空的槽重新标成有物。
      slot.chain.push({ kind: 'presence-signal-stale', seq: obs.seq, at: obs.at, boot: obs.boot, proven: null, partId: null, note: obs.note });
      return { action: 'quarantine-old-presence', identityProven: false, stale: true, conclusion: `旧时间戳有物信号 ${obs.at} 早于槽位权威状态 ${slot.stateAt}，归入历史，不改变当前实物` };
    }
    if (!cur) {
      // 没有任何身份代次：有物信号只能建立“占用未知”，绝不能指派给承诺原件。
      slot.physicalOccupancy = true;
      return { action: 'occupancy-only', identityProven: false, stale: false, conclusion: '槽内有物，但无贴签身份，不能证明是 Q1 或任何承诺原件' };
    }
    return { action: 'corroborate-current', identityProven: false, stale: false, currentPart: cur.partId, conclusion: `有物信号与当前代次 ${cur.partId} 相容，但本身不证明身份` };
  }

  #reconcileScan(slot, obs) {
    const cur = slot.currentAttachment;
    const olderThanState = obs.at != null && slot.stateAt != null && obs.at < slot.stateAt;
    if ((cur && obs.at != null && cur.sinceAt != null && obs.at < cur.sinceAt) || olderThanState) {
      // 断线补传 / 旧工站迟报：扫描的是更早的附件代次（例如 t=8 的 Q1 在 t=18 的 Q2 之后到达；
      // 或 removed@27 之后才抵达的 Q2@20 旧扫描）。只入历史，绝不回退/复活当前代次。
      const record = {
        kind: 'scan-generation',
        gid: null,
        partId: obs.partId,
        at: obs.at,
        boot: obs.boot,
        proof: 'label-scan',
        seq: obs.seq,
        stale: true,
        supersededBy: cur?.gid ?? `authoritative-state@${slot.stateAt}`,
      };
      slot.chain.push(record);
      const part = this.parts.get(obs.partId);
      if (part) part.generations.push({ gid: null, frameId: slot.frameId, slot: slot.name, at: obs.at, via: 'late-scan', stale: true });
      return { action: 'quarantine-old-generation', stale: true, supersededBy: record.supersededBy, conclusion: `迟来扫描 ${obs.partId}@${obs.at} 属于更早代次，不得回退当前状态或让已拆件重新出库` };
    }
    if (cur && cur.partId === obs.partId) {
      // 同一安装代次的后续贴签扫描（设备换位、多次读头）只是新证据，不新建代次、不移动起点。
      const observation = { kind: 'scan-observation', gid: cur.gid, partId: obs.partId, at: obs.at, boot: obs.boot, proof: 'label-scan', seq: obs.seq, stale: false };
      slot.chain.push(observation);
      cur.scans ??= [];
      cur.scans.push({ seq: obs.seq, at: obs.at, boot: obs.boot });
      cur.lastScanAt = obs.at;
      if (cur.proof === 'label-scan') cur.proof = 'label-scan+reader';
      slot.physicalOccupancy = true;
      return { action: 'corroborate-generation', gid: cur.gid, conclusion: `贴签扫描 ${obs.partId} 与当前代次 ${cur.gid} 一致，追加为该代次证据` };
    }
    slot.epoch += 1;
    const gid = `G:${slot.frameId}:${slot.name}:${obs.partId}:${slot.epoch}`;
    const gen = { kind: 'scan-generation', gid, partId: obs.partId, at: obs.at, boot: obs.boot, proof: 'label-scan', seq: obs.seq, stale: false, endedAt: null };
    slot.chain.push(gen);
    slot.currentAttachment = { gid, partId: obs.partId, sinceAt: obs.at, proof: 'label-scan', boot: obs.boot, sourceSeq: obs.seq, scans: [{ seq: obs.seq, at: obs.at, boot: obs.boot }] };
    slot.physicalOccupancy = true;
    if (obs.at != null) slot.stateAt = Math.max(slot.stateAt, obs.at);
    const part = this.parts.get(obs.partId);
    if (part) part.generations.push({ gid, frameId: slot.frameId, slot: slot.name, at: obs.at, via: 'reader-scan' });
    return { action: 'advance-generation', gid, conclusion: `贴签扫描实证新的附件代次 ${gid}（${obs.partId}）` };
  }

  /** 压脚检测：只证明机械压紧/释放，不证明附件身份。 */
  ingestPress(rec) {
    const ev = {
      seq: this.pressEvidence.length + 1,
      source: 'press-foot',
      id: rec.id ?? null,
      frameId: rec.frame,
      slot: rec.slot,
      seated: !!rec.seated,
      pressure: rec.pressure ?? null,
      at: Number.isFinite(rec.at) ? rec.at : null,
      boot: rec.boot ?? null,
      note: rec.note ?? null,
    };
    this.pressEvidence.push(ev);
    const frame = this.requireFrame(ev.frameId);
    const slot = this.requireSlot(frame, ev.slot);
    slot.pressHistory.push(ev);
    slot.press = ev;
    this.emit('press-foot', { seq: ev.seq, frameId: ev.frameId, slot: ev.slot, seated: ev.seated, at: ev.at });
    return ev;
  }

  // ------------------------------------------------------------ 本体/插槽/代次操作

  requestRemoval(req) {
    const frame = this.requireFrame(req.frameId);
    const slot = this.requireSlot(frame, req.slot);
    slot.removalRequest = { at: req.at ?? this.clock, partId: req.partId ?? slot.currentAttachment?.partId ?? null, source: req.source ?? 'counter', status: 'requested' };
    this.emit('removal-requested', { frameId: frame.id, slot: slot.name, partId: slot.removalRequest.partId, at: slot.removalRequest.at, note: '拆卸请求只代表排班，removed 才证明实物离架' });
    return slot.removalRequest;
  }

  /** 权威装件：建立新的附件代次（同一件绕回同槽也是新代次）。 */
  mountPart(opts) {
    const { frameId, slot: slotName = 'cap', partId, at = this.clock, source = 'counter', boot = null } = opts;
    const frame = this.requireFrame(frameId);
    const slot = this.requireSlot(frame, slotName);
    const part = this.requirePart(partId);
    if (part.loanId) throw new DomainError('PART_ON_LOAN', `附件 ${partId} 正随租约 ${part.loanId} 在客户处，不能装架`, { partId, loanId: part.loanId });
    if (part.lifecycle === 'condemned') throw new DomainError('PART_CONDEMNED', `附件 ${partId} 已判不可复用，禁止装架出库`, { partId });
    if (part.maintenance && part.maintenance.status === 'started') {
      throw new DomainError('PART_IN_REPAIR', `附件 ${partId} 已实上维修台（工单 ${part.maintenance.id}），检后交回前不得装架借出`, {
        partId, workOrder: part.maintenance.id,
      });
    }
    // 同一代次的重复权威确认（例如读头扫描与柜台 actually-mounted 同时证明）只合并。
    const cur = slot.currentAttachment;
    if (cur && cur.partId === partId && cur.sinceAt === at && cur.proof !== 'counter-confirmation') {
      cur.proof = 'label-scan+counter';
      cur.confirmedBy = source;
      if (part.mountEpoch === 0) part.mountEpoch = 1; // 柜台权威确认对应 Q2 的第一次安装代次
      this.#syncPartMounted(part, frame, slot, cur.gid, at);
      this.emit('part-mounted-confirmed', { frameId, slot: slotName, partId, gid: cur.gid, at, source });
      return { gid: cur.gid, merged: true };
    }
    if (cur) {
      cur.endedAt = at;
      cur.endReason = 'superseded-by-mount';
    }
    slot.epoch += 1;
    part.mountEpoch += 1;
    const gid = `G:${frameId}:${slotName}:${partId}:${slot.epoch}#e${part.mountEpoch}`;
    const gen = { kind: 'mount-generation', gid, partId, at, boot, proof: source, seq: null, stale: false, endedAt: null };
    slot.chain.push(gen);
    slot.currentAttachment = { gid, partId, sinceAt: at, proof: source, boot, sourceSeq: null };
    slot.physicalOccupancy = true;
    slot.stateAt = Math.max(slot.stateAt, at);
    this.#syncPartMounted(part, frame, slot, gid, at);
    frame.status = frame.status === 'on-loan' ? frame.status : 'assembly';
    this.emit('part-mounted', { frameId, slot: slotName, partId, gid, at, source, generation: part.mountEpoch });
    return { gid, generation: part.mountEpoch };
  }

  #syncPartMounted(part, frame, slot, gid, at) {
    part.lifecycle = 'mounted';
    part.frameId = frame.id;
    part.slot = slot.name;
    part.custody = { type: 'frame', id: frame.id };
    part.generations.push({ gid, frameId: frame.id, slot: slot.name, at, via: 'mount' });
  }

  /** 只有 removed / 实物离架确证才清空插槽当前代次。 */
  confirmRemoved(opts) {
    const { frameId, slot: slotName = 'cap', partId, at = this.clock, source = 'device-removed' } = opts;
    const frame = this.requireFrame(frameId);
    const slot = this.requireSlot(frame, slotName);
    const cur = slot.currentAttachment;
    const targetPartId = partId ?? cur?.partId;
    if (!targetPartId) throw new DomainError('NOTHING_TO_REMOVE', `架体 ${frameId} ${slotName} 没有在册附件`, { frameId, slot: slotName });
    if (partId && cur && cur.partId !== partId) {
      throw new DomainError('REMOVE_IDENTITY_MISMATCH', `离架确证部件 ${partId} 与槽内当前代次 ${cur.partId} 不一致`, {
        expected: cur.partId, reported: partId,
      });
    }
    if (cur) {
      cur.endedAt = at;
      cur.endReason = 'physically-removed';
    }
    slot.chain.push({ kind: 'removal-milestone', at, partId: targetPartId, source, gid: cur?.gid ?? null });
    slot.currentAttachment = null;
    slot.physicalOccupancy = false;
    slot.stateAt = Math.max(slot.stateAt, at);
    if (slot.removalRequest) slot.removalRequest.status = 'removed';
    const part = this.requirePart(targetPartId);
    part.frameId = null;
    part.slot = null;
    if (part.maintenance && part.maintenance.status === 'started') {
      part.lifecycle = 'bench';
      part.custody = { type: 'repair', owner: part.maintenance.owner ?? 'bay' };
      part.maintenance.physicalRemoved = true;
      part.maintenance.removedAt = at;
    } else {
      part.lifecycle = 'available';
      part.custody = { type: 'station' };
    }
    this.emit('part-removed', { frameId, slot: slotName, partId: targetPartId, at, source });
    return { frameId, slot: slotName, partId: targetPartId, at };
  }

  // ------------------------------------------------------------ 柜台来件：退归

  /** 客户退架：只按实际 observed 认定收到的东西；observed 之外的原合同部件继续挂欠。 */
  receiveFrameReturn(e) {
    const { customer, frame: frameId, observed = [], at = this.clock, ref = null } = e;
    const frame = this.requireFrame(frameId);
    frame.location = 'counter';
    frame.custodian = { type: 'counter', customer };
    frame.status = 'available';
    const receivedParts = asArray(observed).filter((x) => x !== frameId);
    this.emit('frame-returned', { customer, frameId, observed: asArray(observed), at, ref });

    for (const contract of this.contracts.values()) {
      if (contract.customer !== customer) continue;
      if (contract.scope.includes(frameId) && !contract.verifications.some((v) => v.item === frameId)) {
        contract.verifications.push({ item: frameId, at, via: 'frame-return', ref: ref ?? e.id ?? null });
        this.feeActions.push({ id: this.nextId('fee'), type: 'scope-item-verified', contractId: contract.id, item: frameId, at, via: 'frame-return' });
      }
      // 合同组合里的部件若不在本次实际 observed 中，不视为归还（继续等待）。
      for (const item of contract.scope) {
        if (item === frameId) continue;
        if (receivedParts.includes(item) && !contract.verifications.some((v) => v.item === item)) {
          this.#verifyContractItem(contract, item, at, 'frame-return-observed', ref);
        }
      }
    }
    for (const pid of receivedParts) this.receivePartReturn({ customer, part: pid, at, from: 'with-frame', scanned: true });
    return this.snapshot().frames.find((f) => f.id === frameId);
  }

  /** 客户把原附件（如留在工地的 Q1）实际交回柜台；贴签/来件证明身份。 */
  receivePartReturn(e) {
    const { customer, part: partId, at = this.clock, from = 'yard', scanned = true } = e;
    const part = this.requirePart(partId);
    part.lifecycle = 'returned';
    part.frameId = null;
    part.slot = null;
    part.custody = { type: 'counter', customer, from };
    part.history.push({ at, text: `附件 ${partId} 由 ${customer} 自 ${from} 实际交回${scanned ? '（贴签/来件身份）' : ''}` });
    this.emit('part-returned', { customer, partId, from, at, scanned });
    for (const contract of this.contracts.values()) {
      if (contract.customer !== customer) continue;
      if (contract.scope.includes(partId) && !contract.verifications.some((v) => v.item === partId)) {
        this.#verifyContractItem(contract, partId, at, scanned ? 'part-return-scan' : 'part-return', e.id ?? null);
      }
    }
    return part;
  }

  #verifyContractItem(contract, item, at, via, ref) {
    contract.verifications.push({ item, at, via, ref });
    this.feeActions.push({ id: this.nextId('fee'), type: 'scope-item-verified', contractId: contract.id, item, at, via });
  }

  // ------------------------------------------------------------ 维修岗

  reserveMaintenance(e) {
    const { part: partId, span = [null, null], owner = 'bay', at = this.clock, mayRescheduleUntil = null } = e;
    const part = this.requirePart(partId);
    const id = `WO-${partId}`;
    part.maintenance = {
      id, owner, status: 'reserved', // reserved|rescheduled|started|released|condemned|cancelled
      originalSpan: [...span], span: [...span], mayRescheduleUntil,
      at, startedAt: null, completedAt: null, physicalRemoved: false, removedAt: null, requests: [],
    };
    this.emit('maintenance-reserved', { workOrder: id, partId, owner, span, mayRescheduleUntil, at });
    return part.maintenance;
  }

  /** 维修站实际接受后可改期；未实上维修台前改期把窗口让给已实证出库的租约。 */
  rescheduleMaintenance(e) {
    const partId = e.part ?? this.#findReservedBayPart(e.owner ?? 'bay');
    const part = this.requirePart(partId);
    const m = part.maintenance;
    if (!m) throw new DomainError('NO_MAINTENANCE', `部件 ${partId} 没有维修排班`, { partId });
    if (m.status === 'started') throw new DomainError('WORK_ALREADY_STARTED', `工单 ${m.id} 已实际开工，不能改期；只能按检后流程继续`, { workOrder: m.id });
    const newStart = e.newStart ?? e.newStartAt;
    if (newStart == null) throw new DomainError('BAD_REQUEST', '改期需要 newStart');
    if (newStart < (e.at ?? this.clock)) throw new DomainError('BAD_RESCHEDULE', '新开始时间不能早于当前办理时间', { newStart });
    if (m.mayRescheduleUntil != null && newStart > m.mayRescheduleUntil) {
      throw new DomainError('RESCHEDULE_LIMIT', `改期开始 ${newStart} 超过可改期上限 ${m.mayRescheduleUntil}`, { newStart, limit: m.mayRescheduleUntil });
    }
    const duration = this.stationConfig?.detachingDuration ?? (m.span[1] != null && m.span[0] != null ? m.span[1] - m.span[0] : 8);
    m.status = 'rescheduled';
    m.rescheduledTo = newStart;
    m.span = [newStart, newStart + duration];
    this.emit('maintenance-rescheduled', { workOrder: m.id, partId, newStart, span: m.span, at: e.at ?? this.clock });
    return m;
  }

  #findReservedBayPart(owner) {
    for (const p of this.parts.values()) {
      if (p.maintenance && (p.maintenance.status === 'reserved' || p.maintenance.status === 'rescheduled') && p.maintenance.owner === owner) return p.id;
    }
    throw new DomainError('NO_RESERVATION', `工位 ${owner} 没有待改期的维修预约`);
  }

  /** 维修站实领待检部件：从此刻起该件只承担当前实物维护，依赖它的借出被硬阻断。 */
  benchStart(e) {
    const part = this.requirePart(e.part);
    const m = part.maintenance;
    if (!m) {
      // 允许没有预先 reservation 的直接开工（岗位确证本身即受理）。
      part.maintenance = { id: `WO-${part.id}`, owner: e.owner ?? 'bay', status: 'started', originalSpan: null, span: null, mayRescheduleUntil: null, at: e.at ?? this.clock, startedAt: e.at ?? this.clock, completedAt: null, physicalRemoved: false, requests: [] };
    } else {
      if (m.status === 'started') return m;
      if (m.status === 'released' || m.status === 'condemned') throw new DomainError('WORK_CLOSED', `工单 ${m.id} 已结束`, { status: m.status });
      m.status = 'started';
      m.startedAt = e.at ?? this.clock;
    }
    part.lifecycle = 'maintenance';
    part.custody = { type: 'repair', owner: m.owner ?? 'bay' };
    this.emit('work-bench-started', { workOrder: m.id, partId: part.id, at: e.at ?? this.clock, note: '维修岗实领，依赖该件的借出/费用继续被阻断' });
    return m;
  }

  /** 检后交回（可复用）或判不可复用——只有这两种终态才放行依赖件的后续处理。 */
  completeInspection(e) {
    const part = this.requirePart(e.part);
    const m = part.maintenance;
    if (!m) throw new DomainError('NO_MAINTENANCE', `部件 ${part.id} 没有维修工单`);
    const verdict = e.verdict === 'condemned' ? 'condemned' : 'reusable';
    m.status = verdict === 'condemned' ? 'condemned' : 'released';
    m.completedAt = e.at ?? this.clock;
    m.verdict = verdict;
    if (verdict === 'condemned') {
      part.lifecycle = 'condemned';
      part.custody = { type: 'quarantine', reason: 'inspection-condemned' };
    } else {
      part.lifecycle = 'available';
      part.frameId = null;
      part.slot = null;
      part.custody = { type: 'station' };
    }
    this.emit('inspection-completed', { workOrder: m.id, partId: part.id, verdict, at: m.completedAt });
    return m;
  }

  cancelMaintenance(e) {
    const part = this.requirePart(e.part);
    if (part.maintenance) {
      part.maintenance.status = 'cancelled';
      part.maintenance.cancelReason = e.reason ?? null;
    }
    this.emit('maintenance-cancelled', { partId: part.id, at: e.at ?? this.clock, reason: e.reason ?? null });
  }

  /** 检后询问/后续安排：在借客户的件只排队等待，绝不能从已带走的客户处撤回。 */
  requestAfterInspection(e) {
    const part = this.requirePart(e.part);
    const task = {
      id: this.nextId('task'),
      kind: 'after-inspection-asked',
      partId: part.id,
      at: e.at ?? this.clock,
      status: 'open',
      mode: part.loanId ? 'wait-loan-return' : 'reassemble-reloan',
      loanId: part.loanId,
      note: e.note ?? (part.loanId ? `Q2 已随租约 ${part.loanId} 被客户带走，检后安排只能等其归还，不得撤件` : '检后要求组装复借'),
    };
    this.tasks.push(task);
    if (part.maintenance) part.maintenance.requests.push(task.id);
    this.emit('after-inspection-asked', { ...task });
    return task;
  }

  resolveTask(taskId, result = 'done') {
    const task = this.tasks.find((t) => t.id === taskId);
    if (task) {
      task.status = result;
      task.resolvedAt = this.clock;
    }
    this.emit('task-resolved', { taskId, result });
    return task;
  }

  delayVisit(e) {
    const visit = this.requireVisit(e.visit);
    const [start, end] = e.newWindow ?? e.newWindow ?? [];
    if (end == null) throw new DomainError('BAD_WINDOW', '改期需要 newWindow=[start,end]');
    visit.window = { start, end };
    visit.status = 'delayed';
    visit.delayHistory.push({ at: e.at ?? this.clock, window: [start, end], reason: e.reason ?? 'maintenance-as-agreed' });
    this.emit('visit-delay-accepted', { visitId: visit.id, newWindow: [start, end], at: e.at ?? this.clock });
    return visit;
  }

  // ------------------------------------------------------------ 押金

  /** 局部清账：对已查验的合同独立标的先释放部分押金；合同仍按原 scope 追踪。 */
  releasePartial(e) {
    const contract = this.requireContract(e.contractId);
    if (!contract.partialReleaseAllowed) throw new DomainError('PARTIAL_NOT_ALLOWED', `合同 ${contract.id} 不允许部分释放`, { contractId: contract.id });
    const items = asArray(e.items);
    for (const item of items) {
      if (!contract.verifications.some((v) => v.item === item)) {
        throw new DomainError('ITEM_NOT_VERIFIED', `标的 ${item} 尚未实际查验归还，不能局部释放`, { contractId: contract.id, item });
      }
    }
    const amount = e.amount ?? 0;
    const released = contract.releases.reduce((s, r) => s + r.amount, 0);
    if (released + amount > contract.amount + 1e-9) throw new DomainError('RELEASE_EXCEEDS_DEPOSIT', '累计释放超过押金总额', { contractId: contract.id, released, amount, total: contract.amount });
    const action = { id: this.nextId('fee'), type: 'partial-release', contractId: contract.id, customer: contract.customer, items, amount, at: e.at ?? this.clock, reason: e.reason ?? null };
    contract.releases.push({ at: action.at, items, amount, reason: e.reason ?? null });
    contract.feeActions.push(action);
    this.feeActions.push(action);
    if (contract.scope.every((i) => contract.verifications.some((v) => v.item === i))) contract.status = 'settled';
    else contract.status = 'partial-released';
    this.emit('deposit-partial-release', action);
    return action;
  }

  /** 凭 previousReceipt 对原合同做结案：只认原物与当前实际归还，与重组装/新租约无关。 */
  claimSettlement(e) {
    const { customer, receipt, at = this.clock, contractId = null } = e;
    let contract = contractId ? this.contracts.get(contractId) : null;
    if (!contract && receipt) contract = [...this.contracts.values()].find((c) => c.receipt === receipt);
    if (!contract && customer) contract = [...this.contracts.values()].find((c) => c.customer === customer && c.kind === 'frozen');
    if (!contract) throw new DomainError('CONTRACT_NOT_FOUND', `找不到凭据 ${receipt ?? contractId} 对应的原押金合同`);
    const verified = new Set(contract.verifications.map((v) => v.item));
    const missing = contract.scope.filter((i) => !verified.has(i));
    const alreadyReleased = contract.releases.reduce((s, r) => s + r.amount, 0);
    const remaining = contract.amount - alreadyReleased;
    const claim = { id: this.nextId('fee'), type: 'settlement-claim', contractId: contract.id, customer, receipt: contract.receipt, at, missing: [...missing] };
    if (missing.length) {
      claim.result = 'not-closable';
      this.feeActions.push(claim);
      contract.feeActions.push(claim);
      this.emit('settlement-claimed-blocked', claim);
      throw new DomainError('DEPOSIT_NOT_CLOSABLE', `合同 ${contract.id} 组合标的仍有 ${missing.join(',')} 未实际归还，押金不能结案`, {
        contractId: contract.id, missing, verified: [...verified],
      });
    }
    const settlement = {
      id: this.nextId('fee'),
      type: 'settlement',
      contractId: contract.id,
      customer: contract.customer,
      receipt: contract.receipt,
      at,
      scope: [...contract.scope],
      verifiedItems: [...verified],
      totalAmount: contract.amount,
      previouslyReleased: alreadyReleased,
      releasedNow: remaining,
      refund: contract.amount,
    };
    contract.status = 'settled';
    contract.settlement = settlement;
    contract.feeActions.push(claim, settlement);
    this.feeActions.push(claim, settlement);
    this.emit('deposit-settled', settlement);
    return settlement;
  }

  // ------------------------------------------------------------ 租约 / 出库

  /** 评估一笔配置能否出库（不修改状态）。 */
  assessAllocation(visitId, allocation, at = this.clock, opts = {}) {
    const visit = this.requireVisit(visitId);
    const frameId = allocation.frameId ?? allocation.frame;
    const parts = asArray(allocation.parts);
    const extraFrames = opts.extra?.frames ?? new Set();
    const extraParts = opts.extra?.parts ?? new Set();
    const errors = [];
    const warnings = [];

    const win = visit.window ?? { start: null, end: visit.latestAt };
    if (win.start != null && at < win.start) errors.push({ code: 'OUTSIDE_WINDOW', message: `办理时间 ${at} 早于允许窗口起点 ${win.start}` });
    if (win.end != null && at > win.end) errors.push({ code: 'OUTSIDE_WINDOW', message: `办理时间 ${at} 晚于最迟领取 ${win.end}` });

    if (!visit.canUse.includes(frameId)) {
      errors.push({ code: 'FRAME_NOT_COMPATIBLE', message: `架体 ${frameId} 不在到访 ${visit.id} 实证相容清单 ${visit.canUse.join('/')}`, frameId });
    }
    const frame = this.frames.get(frameId);
    if (!frame) errors.push({ code: 'UNKNOWN_FRAME', message: `未知架体 ${frameId}` });
    else {
      if (frame.status === 'on-loan' && frame.custodian?.type === 'customer') {
        errors.push({ code: 'FRAME_ON_LOAN', message: `架体 ${frameId} 已在客户 ${frame.custodian.id ?? frame.custodian.customer} 处` });
      }
      if (extraFrames.has(frameId)) errors.push({ code: 'RESOURCE_CONSUMED', message: `架体 ${frameId} 已被另一笔安排占用` });
    }

    for (const pid of parts) {
      const part = this.parts.get(pid);
      if (!part) { errors.push({ code: 'UNKNOWN_PART', message: `未知附件 ${pid}` }); continue; }
      if (part.loanId) errors.push({ code: 'PART_ON_LOAN', message: `附件 ${pid} 已随租约 ${part.loanId} 借出` });
      if (part.lifecycle === 'condemned') errors.push({ code: 'PART_CONDEMNED', message: `附件 ${pid} 已判不可复用` });
      if (part.maintenance && part.maintenance.status === 'started') errors.push({ code: 'PART_IN_REPAIR', message: `附件 ${pid} 在维修台工单 ${part.maintenance.id} 中，检后交回前不得出库` });
      if (extraParts.has(pid)) errors.push({ code: 'RESOURCE_CONSUMED', message: `附件 ${pid} 已被另一笔安排占用` });
      if (!part.frameId || part.frameId !== frameId) {
        errors.push({ code: 'PART_NOT_MOUNTED', message: `附件 ${pid} 当前不在架体 ${frameId} 上（${part.frameId ? `在 ${part.frameId}/${part.slot}` : '为站存/检后未复装'}），须先组装并实证` });
      } else if (part.slot && frame && !frame.slots[part.slot]) errors.push({ code: 'SLOT_MISMATCH', message: `架体 ${frameId} 没有插槽 ${part.slot}` });
    }

    // 架体上当前在册、但本笔租约未包含的附件：必须显式选择“拆下”或“随件借出”。
    if (frame) {
      const mounted = [...this.parts.values()].filter((p) => p.frameId === frameId && p.lifecycle === 'mounted');
      for (const p of mounted) {
        if (!parts.includes(p.id)) {
          warnings.push({ code: 'MOUNTED_PART_NOT_IN_LOAN', partId: p.id, slot: p.slot, message: `架体 ${frameId} 的 ${p.slot} 槽上有 ${p.id}（${p.appearanceGroup} 同外观件），本笔仅借架体时须先拆下或显式连替件借出` });
        }
      }
    }

    // 配置所需的实证 profile（如 outdoor 只认当前架上实证过的配置与有效期）。
    for (const need of visit.needs) {
      if (need === 'frame') continue;
      const cert = this.inspections.find((c) => c.profile === need && c.frameId === frameId && sameSet(c.parts, parts) && (c.validUntil == null || c.validUntil >= at));
      if (!cert) {
        const anyCert = this.inspections.find((c) => c.profile === need && c.frameId === frameId);
        errors.push({
          code: 'PROFILE_NOT_VERIFIED',
          message: `需求 ${need} 的配置 ${frameId}[${parts.join('+') || '裸架'}] 没有在 ${at} 有效内的实证记录${anyCert ? `；现有实证为 ${anyCert.frameId}[${anyCert.parts.join('+') || '裸架'}] 有效至 ${anyCert.validUntil}` : ''}`,
          profile: need,
        });
      }
    }

    let conflicts = [];
    if (!opts.dryRun) conflicts = this.#crossConflicts(visit, { frameId, parts }, at);
    if (conflicts.length && !opts.acknowledgeConflict) {
      errors.push({ code: 'ALLOCATION_CONFLICT', message: '该安排会使另一笔已接受承诺无法按时兑现', conflicts });
    }
    return { ok: errors.length === 0, errors, warnings, conflicts, config: { frameId, parts: [...parts] } };
  }

  #crossConflicts(currentVisit, alloc, at) {
    const conflicts = [];
    for (const other of this.visits.values()) {
      if (other.id === currentVisit.id) continue;
      if (['picked-up', 'completed'].includes(other.status)) continue;
      if (other.loanId && this.loans.get(other.loanId)?.status === 'picked-up') continue;
      // 因果判定：对方在没有本笔占用时必须本有可行配置；若它已因维修/到期等原因不可行，
      // 则本笔分配（例如 D 改领 P9）不是冲突致因，不应被拦截。
      const baseline = this.optionsForVisit(other.id, at);
      if (!baseline.some((o) => o.ok)) continue;
      const options = this.optionsForVisit(other.id, at, { frames: new Set([alloc.frameId]), parts: new Set(alloc.parts) });
      if (!options.some((o) => o.ok)) {
        conflicts.push({ visitId: other.id, customer: other.customer, latestAt: other.latestAt, needs: other.needs, options: options.map((o) => ({ frameId: o.frameId, parts: o.parts, ok: o.ok, blockers: o.errors.map((e) => e.code) })) });
      }
    }
    return conflicts;
  }

  /** 枚举一笔到访在当前（或假想占用）状态下的全部候选配置及可行性。 */
  optionsForVisit(visitId, at = this.clock, extra = { frames: new Set(), parts: new Set() }) {
    const visit = this.requireVisit(visitId);
    const configs = [[]];
    for (const need of visit.needs) {
      for (const cert of this.inspections) {
        if (cert.profile !== need) continue;
        if (!visit.canUse.includes(cert.frameId)) continue;
        if (cert.validUntil != null && cert.validUntil < at) continue;
        configs.push([...cert.parts]);
      }
    }
    for (const fid of visit.canUse) {
      const frame = this.frames.get(fid);
      if (!frame) continue;
      const mountedParts = [...new Set(Object.values(frame.slots).map((s) => s.currentAttachment?.partId).filter(Boolean))];
      if (mountedParts.length) configs.push(mountedParts);
    }
    const seen = new Set();
    const out = [];
    for (const parts of configs) {
      const key = [...parts].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      for (const frameId of visit.canUse) {
        const assessment = this.assessAllocation(visitId, { frameId, parts }, at, { dryRun: true, extra });
        out.push({ frameId, parts: [...parts], ok: assessment.ok, errors: assessment.errors, warnings: assessment.warnings });
      }
    }
    return out;
  }

  plan(at = this.clock) {
    return [...this.visits.values()].map((v) => ({
      visitId: v.id, customer: v.customer, status: v.status, needs: v.needs, latestAt: v.latestAt,
      window: v.window, options: this.optionsForVisit(v.id, at),
    }));
  }

  /** 值班员/后来领件方查询：某附件/架体当前是否被占用、被谁占用。 */
  occupancy(kind, id) {
    if (kind === 'part') {
      const p = this.requirePart(id);
      if (p.loanId) {
        const loan = this.loans.get(p.loanId);
        return { id, kind: 'part', occupied: true, by: 'loan', loanId: p.loanId, customer: loan?.customer ?? null, status: loan?.status ?? null };
      }
      if (p.maintenance && ['started', 'reserved', 'rescheduled'].includes(p.maintenance.status)) {
        return { id, kind: 'part', occupied: true, by: 'repair-reservation', workOrder: p.maintenance.id, maintenanceStatus: p.maintenance.status, span: p.maintenance.span };
      }
      if (p.lifecycle === 'condemned') return { id, kind: 'part', occupied: true, by: 'quarantine' };
      return { id, kind: 'part', occupied: false, by: p.custody.type, location: p.custody, lifecycle: p.lifecycle };
    }
    const f = this.requireFrame(id);
    if (f.status === 'on-loan') return { id, kind: 'frame', occupied: true, by: 'loan', custodian: f.custodian };
    return { id, kind: 'frame', occupied: false, by: f.custodian.type, location: f.location };
  }

  acceptLoan(opts) {
    const { visitId, frameId, parts = [], at = this.clock, acknowledgeConflict = false, unlistedMounted = 'error', depositAmount = null } = opts;
    const visit = this.requireVisit(visitId);
    const assessment = this.assessAllocation(visitId, { frameId, parts }, at, { acknowledgeConflict });
    if (!assessment.ok) {
      throw new DomainError('LOAN_NOT_FEASIBLE', `租约 ${visitId} 配置 ${frameId}[${parts.join('+') || '裸架'}] 不能办理`, { errors: assessment.errors });
    }
    // 仅借架体且槽上有未列入的在册替件：按值班员选择先实物拆下（留痕），再办架体借出。
    const unlisted = assessment.warnings.filter((w) => w.code === 'MOUNTED_PART_NOT_IN_LOAN');
    if (unlisted.length && unlistedMounted === 'remove') {
      for (const w of unlisted) {
        this.confirmRemoved({ frameId, slot: this.requirePart(w.partId).slot, partId: w.partId, at, source: 'counter-frame-only-handover' });
      }
    } else if (unlisted.length && unlistedMounted === 'include') {
      parts.push(...unlisted.map((w) => w.partId));
    } else if (unlisted.length) {
      throw new DomainError('UNLISTED_MOUNTED_PART', '槽上存在未纳入租约的在册附件，须选择拆下（unlistedMounted:"remove"）或连替件借出（"include"）', { unlisted });
    }

    const loanId = `L-${visitId}`;
    let loan = this.loans.get(loanId);
    if (loan && loan.status === 'picked-up') throw new DomainError('LOAN_ALREADY_PICKED', `到访 ${visitId} 已实领`, { loanId });
    loan = {
      id: loanId, visitId, customer: visit.customer, frameId, parts: [...parts],
      acceptedAt: at, pickedAt: null, status: 'accepted',
      depositContractId: null, conflictAck: acknowledgeConflict, handover: null,
    };
    this.loans.set(loanId, loan);
    visit.status = 'allocated';
    visit.allocation = { frameId, parts: [...parts], at, loanId };
    visit.loanId = loanId;

    // 新的押金申请绑定实取配置；若该到访已有 asked 合同（如 p2/reservation=v1），改绑实际配置。
    let contract = this.#contractForReservation(visitId) ?? (visit.depositContractId ? this.contracts.get(visit.depositContractId) : null);
    const actualScope = [frameId, ...parts];
    if (!contract) {
      contract = this.registerContract({
        id: `p-${visitId}`, kind: 'held', customer: visit.customer, amount: depositAmount ?? opts.defaultDepositAmount ?? 150,
        contractScope: actualScope, source: 'created-at-loan',
      });
      this.feeActions.push({ id: this.nextId('fee'), type: 'deposit-application-created', contractId: contract.id, customer: visit.customer, scope: actualScope, amount: contract.amount, at });
    } else {
      const requestedScope = contract.scope ? [...contract.scope] : actualScope;
      contract.requestedBinding = { frameId: contract.requestedBinding?.frameId ?? contract.frame ?? requestedScope[0], parts: requestedScope.slice(1) };
      contract.actualBinding = { scope: actualScope, at, loanId };
      contract.scope = actualScope; // 押金标的以实取配置为准；原申请范围保留在 requestedBinding
      contract.status = 'held';
      contract.reservation = visitId;
      this.feeActions.push({ id: this.nextId('fee'), type: 'deposit-rebound-to-actual-config', contractId: contract.id, customer: visit.customer, requestedScope, actualScope, at });
    }
    loan.depositContractId = contract.id;
    visit.depositContractId = contract.id;
    this.emit('loan-accepted', { loanId, visitId, customer: visit.customer, frameId, parts: [...parts], at, depositContractId: contract.id, conflictAck: acknowledgeConflict });
    return { loan, assessment, contract };
  }

  /** 柜台实领交接：把架体与随架附件的当前持有移交给客户，并以实际交接配置为准。 */
  pickupLoan(opts) {
    const { visitId, at = this.clock, observedParts = null, frameId = null } = opts;
    const visit = this.requireVisit(visitId);
    let loan = visit.loanId ? this.loans.get(visit.loanId) : null;
    if (!loan) {
      // 回放里可能只有 picked-up 来件：按到访可相容配置与来件 observed 实办受理。
      const allocFrame = frameId ?? visit.allocation?.frameId ?? visit.canUse[0];
      const allocParts = observedParts ?? visit.allocation?.parts ?? [];
      const accepted = this.acceptLoan({ visitId, frameId: allocFrame, parts: allocParts, at });
      loan = accepted.loan;
    }
    if (frameId && loan.frameId !== frameId) {
      throw new DomainError('PICKUP_FRAME_MISMATCH', `实领架体 ${frameId} 与受理配置 ${loan.frameId} 不一致`, { loanId: loan.id });
    }
    const actualParts = observedParts ?? loan.parts;
    loan.parts = [...actualParts];
    loan.status = 'picked-up';
    loan.pickedAt = at;
    loan.handover = { at, frameId: loan.frameId, parts: [...actualParts], evidence: opts.evidence ?? 'counter-handover' };

    const frame = this.requireFrame(loan.frameId);
    frame.status = 'on-loan';
    frame.location = `customer:${loan.customer}`;
    frame.custodian = { type: 'customer', customer: loan.customer, loanId: loan.id };
    for (const pid of actualParts) {
      const part = this.requirePart(pid);
      part.lifecycle = 'on-loan';
      part.loanId = loan.id;
      part.custody = { type: 'customer', customer: loan.customer, loanId: loan.id };
      if (!part.frameId) { part.frameId = loan.frameId; part.slot = part.slot ?? this.#slotOfPartRequest(pid); }
    }
    visit.status = 'picked-up';
    this.emit('picked-up', { loanId: loan.id, visitId, customer: loan.customer, frameId: loan.frameId, parts: [...actualParts], at });
    return loan;
  }

  #slotOfPartRequest(partId) {
    for (const f of this.frames.values()) {
      for (const s of Object.values(f.slots)) if (s.currentAttachment?.partId === partId) return s.name;
    }
    return 'cap';
  }

  /** 通用事件入口：接受 inputs.json / 设备 / 柜台的逐行 JSON 来件。 */
  handleEvent(e) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new DomainError('BAD_EVENT', '事件必须是对象');
    switch (e.kind) {
      case 'actual-receipt':
      case 'frame-return':
        return this.receiveFrameReturn(e);
      case 'actually-mounted':
      case 'mount':
        return this.mountPart({ frameId: e.frame, slot: e.slot ?? 'cap', partId: e.part, at: e.at, source: e.kind === 'actually-mounted' ? 'counter-confirmation' : e.source ?? 'counter' });
      case 'actual-check':
        this.emit('actual-check', { frameId: e.frame, profile: e.profile, at: e.at, note: e.note ?? null });
        return { checked: e.frame, profile: e.profile, at: e.at };
      case 'maintenance-reservation':
        return this.reserveMaintenance(e);
      case 'loan-request':
        return this.emit('loan-requested', { visitId: e.visit, at: e.at ?? this.clock });
      case 'agreed-reschedule':
        return this.rescheduleMaintenance(e);
      case 'loan-accepted':
        return this.acceptLoan({ visitId: e.visit, frameId: e.frame, parts: e.parts ?? [], at: e.at ?? this.clock, acknowledgeConflict: !!e.acknowledgeConflict, unlistedMounted: e.unlistedMounted ?? 'error', depositAmount: e.depositAmount ?? null });
      case 'picked-up':
        return this.pickupLoan({ visitId: e.visit, at: e.at ?? this.clock, observedParts: e.parts ?? null, frameId: e.frame ?? null });
      case 'work-bench-start':
        return this.benchStart(e);
      case 'after-inspection-received':
        return this.completeInspection(e);
      case 'after-inspection-asked':
        return this.requestAfterInspection(e);
      case 'delay-accepted':
        return this.delayVisit(e);
      case 'returned':
      case 'part-return':
        return this.receivePartReturn(e);
      case 'fee-settlement-claimed':
        return this.claimSettlement(e);
      case 'removed':
        return this.confirmRemoved({ frameId: e.frame ?? e.frameId, slot: e.slot ?? 'cap', partId: e.part ?? e.partId, at: e.at ?? this.clock, source: e.source ?? 'device-removed' });
      case 'reassembled':
        return this.mountPart({ frameId: e.frame, slot: e.slot ?? 'cap', partId: e.part, at: e.at, source: 'reassembly' });
      case 'press-foot':
        return this.ingestPress(e);
      case 'reader-report':
        return this.ingestRack(e);
      default:
        throw new DomainError('UNKNOWN_EVENT_KIND', `未识别的来件类型：${e.kind}`, { kind: e.kind });
    }
  }

  // ------------------------------------------------------------ 逐项回读

  slotRecheck() {
    const rows = [];
    for (const frame of this.frames.values()) {
      for (const slot of Object.values(frame.slots)) {
        const scans = slot.readerSignals.filter((r) => r.readerKind === 'identified');
        const arrivals = slot.readerSignals;
        let inversion = false;
        for (let i = 1; i < arrivals.length; i += 1) {
          if (arrivals[i].at != null && arrivals[i - 1].at != null && arrivals[i].seq > arrivals[i - 1].seq && arrivals[i].at < arrivals[i - 1].at) inversion = true;
        }
        const lateScans = scans.filter((s) => s.reconciliation?.stale);
        const pressLatest = slot.press ? { at: slot.press.at, seated: slot.press.seated, pressure: slot.press.pressure, boot: slot.press.boot } : null;
        rows.push({
          frameId: frame.id, slot: slot.name,
          current: slot.currentAttachment ? {
            gid: slot.currentAttachment.gid, partId: slot.currentAttachment.partId,
            sinceAt: slot.currentAttachment.sinceAt, proof: slot.currentAttachment.proof, boot: slot.currentAttachment.boot,
          } : null,
          physicalOccupancy: slot.physicalOccupancy,
          identityProven: !!slot.currentAttachment,
          latestPresence: slot.readerSignals.filter((r) => r.readerKind === 'presence').slice(-1)[0]?.at ?? null,
          press: pressLatest,
          generationChain: slot.chain.map((g) => ({ kind: g.kind, gid: g.gid ?? null, partId: g.partId ?? null, at: g.at ?? null, boot: g.boot ?? null, proof: g.proof ?? null, stale: !!g.stale, endedAt: g.endedAt ?? null, source: g.source ?? null })),
          arrivalOrderInversion: inversion,
          lateReportsQuarantined: lateScans.map((s) => ({ id: s.id, partId: s.partId, at: s.at, seq: s.seq, supersededBy: s.reconciliation?.supersededBy })),
          removalRequest: slot.removalRequest,
          conclusion: this.#slotConclusion(slot, inversion),
        });
      }
    }
    return rows;
  }

  #slotConclusion(slot, inversion) {
    if (slot.currentAttachment) {
      return `当前代次 ${slot.currentAttachment.partId}（${slot.currentAttachment.proof}，自 ${slot.currentAttachment.sinceAt}）；${inversion ? '流内存在乱序/补传，已按代次时间合并；' : ''}压脚${slot.press ? (slot.press.seated ? '压紧' : '释放') : '无信号'}`;
    }
    if (slot.physicalOccupancy) return '槽位有物但无有效身份代次：presence/压脚不能证明承诺原件已归还';
    return '槽位为空（无在册附件代次）';
  }

  deriveWaiting() {
    const waiting = [];
    for (const c of this.contracts.values()) {
      const verified = new Set(c.verifications.map((v) => v.item));
      for (const item of c.scope) {
        if (!verified.has(item) && c.kind === 'frozen') {
          waiting.push({ kind: 'original-return-obligation', contractId: c.id, customer: c.customer, itemId: item, since: c.verifications[0]?.at ?? null, receipt: c.receipt, note: `原合同 ${c.receipt} 组合标的 ${item} 仍未实际交回，押金沿原合同追查` });
        }
      }
    }
    for (const p of this.parts.values()) {
      const m = p.maintenance;
      if (m && (m.status === 'reserved' || m.status === 'rescheduled')) {
        waiting.push({ kind: 'maintenance-scheduled', partId: p.id, workOrder: m.id, status: m.status, span: m.span, owner: m.owner });
      }
      if (m && m.status === 'started') {
        waiting.push({ kind: 'maintenance-in-bench', partId: p.id, workOrder: m.id, startedAt: m.startedAt, physicalRemoved: m.physicalRemoved });
      }
    }
    for (const t of this.tasks) if (t.status === 'open') waiting.push({ kind: 'inspection-request', taskId: t.id, partId: t.partId, at: t.at, mode: t.mode, loanId: t.loanId ?? null });
    for (const v of this.visits.values()) {
      if (v.status === 'delayed' && v.window) waiting.push({ kind: 'delayed-pickup-window', visitId: v.id, customer: v.customer, window: v.window, needs: v.needs });
    }
    return waiting;
  }

  snapshot() {
    const holdings = { customer: {}, repair: [], yard: [], station: [], counter: [] };
    for (const loan of this.loans.values()) {
      if (loan.status === 'picked-up') {
        holdings.customer[loan.customer] ??= [];
        holdings.customer[loan.customer].push({ loanId: loan.id, visitId: loan.visitId, frameId: loan.frameId, parts: loan.parts, pickedAt: loan.pickedAt });
      }
    }
    for (const p of this.parts.values()) {
      const row = { id: p.id, lifecycle: p.lifecycle, frameId: p.frameId, slot: p.slot, custody: p.custody, loanId: p.loanId, appearanceGroup: p.appearanceGroup, lookAlikeWith: p.lookAlikeWith, maintenance: p.maintenance ? { id: p.maintenance.id, status: p.maintenance.status, span: p.maintenance.span, rescheduledTo: p.maintenance.rescheduledTo ?? null, verdict: p.maintenance.verdict ?? null } : null };
      if (p.custody.type === 'repair') holdings.repair.push(row);
      else if (p.custody.type === 'yard') holdings.yard.push(row);
      else if (p.custody.type === 'customer' || p.loanId) { /* 已在 customer holdings 的 parts 中体现 */ }
      else if (p.custody.type === 'counter') holdings.counter.push(row);
      else holdings.station.push(row);
    }
    for (const f of this.frames.values()) {
      if (f.custodian?.type === 'customer') {
        holdings.customer[f.custodian.customer] ??= [];
        if (!holdings.customer[f.custodian.customer].some((h) => h.frameId === f.id && h.loanId === f.custodian.loanId)) {
          holdings.customer[f.custodian.customer].push({ frameId: f.id, loanId: f.custodian.loanId, parts: [...Object.values(f.slots).map((s) => s.currentAttachment?.partId).filter(Boolean)] });
        }
      }
    }
    return {
      clock: this.clock,
      frames: [...this.frames.values()].map((f) => ({
        id: f.id, kitId: f.kitId, location: f.location, status: f.status, custodian: f.custodian,
        slots: Object.values(f.slots).map((s) => ({ name: s.name, current: s.currentAttachment ? { ...s.currentAttachment } : null, physicalOccupancy: s.physicalOccupancy, press: s.press ? { at: s.press.at, seated: s.press.seated } : null })),
      })),
      parts: [...this.parts.values()].map((p) => ({ id: p.id, appearanceGroup: p.appearanceGroup, lookAlikeWith: p.lookAlikeWith, originFrame: p.originFrame, lifecycle: p.lifecycle, frameId: p.frameId, slot: p.slot, custody: p.custody, loanId: p.loanId, maintenance: p.maintenance ? { id: p.maintenance.id, status: p.maintenance.status, span: p.maintenance.span, rescheduledTo: p.maintenance.rescheduledTo ?? null, verdict: p.maintenance.verdict ?? null } : null, generations: p.generations })),
      contracts: [...this.contracts.values()].map((c) => ({ ...c })),
      visits: [...this.visits.values()].map((v) => ({ ...v })),
      loans: [...this.loans.values()].map((l) => ({ ...l })),
      inspections: [...this.inspections],
      slotRecheck: this.slotRecheck(),
      holdings,
      feeConfirmations: [...this.feeActions],
      waiting: this.deriveWaiting(),
      availability: this.plan(),
      evidenceCounts: { racks: this.rackEvidence.length, press: this.pressEvidence.length, domainEvents: this.domainEvents.length },
    };
  }
}
