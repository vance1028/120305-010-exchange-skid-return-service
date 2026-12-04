# 循环运输底架的维修押金与现场部件认领

## 现场资料

kits 给架体和可拆位置。racks 的 presence 只说明有物，identified 表示物理扫描，boot 为工位独立代次。work 的 taken 和 installed 表示真实接手或补装。fees 的 frozen 描述已支付押金范围，返还要求见 contractScope。表内金额为演练单位。

transactions 中同一个部件的实际交付、返修和另一次安装从真实入件前后确定。费用的押金范围以合约标的为准，资料没有将部件费摊到其他客户。

## 本地终端

使用 Node.js 24，所有设备、工位及订单标识均为合成数据。启动将监听回环地址的临时端口，并输出含 port 的 JSON。需要固定本地端口时使用第二个参数。多个终端可以分别启动，可从下列现场资料拆分出各自所需的数据流。

    node tools/station.mjs inputs.json
    npm test

本地通讯使用 TCP 和逐行 UTF-8 JSON。按流名读取的请求包含 op=read、stream、cursor、size。游标是从 0 开始的数组位置，页长取 1 至 100。替身回复 kind=page、stream、next、end、records。一页读取未推进其他连接，游标不是业务时间。

送入替身的指令包含 op=submit、id 和 data。终端把收到的内容写到自己的标准输出，并回 kind=receipt 及原 id。收讫仅表示消息抵达终端，业务行为及设备结果由对应来件证明。

## 补办业务资料

visits 是客户已经确认的交付配置和最迟领取时点，canUse 给确实可相容的架体。fit-test 是某种配置在当前架上实证可用，拆卸请求只代表排班，removed 才表示部件实物离架。detachingWindows 内一次只处理一份架体，处理未结束时仍按原装实物核查。上一客户受保护的押金凭据以 previousReceipt 查原本结算范围；partialReleaseAllowed 允许查验实际归还的独立部分，不表示其他部件已归还。历史交付 tx2 用来核对实领发生后的处理。调配时可选 tx2 尚未发生的时间，分别用新交接来件实办。

decisionPrefix 是两条分支共同的实际观测。维修可由维修站实际接受后延迟，在未改期前不能同时借出已实上维修台的部件。replays 中后面择一回放的柜台记录，原历史 tx2 对应另一笔以旧规则真实交过的演练。actual-check、work-bench-start 与 picked-up 是当事岗位确证。押金结案只按原物和当前实际归还；改由其他架体实领时新的押金申请应绑定实取配置。

---

# 本地返修 / 复借 / 押金办理服务（实现）

零第三方依赖，仅用 Node.js 24 内置模块。上面的 `inputs.json` 是合成现场资料与双分支剧本；本仓库新增的服务把这些来件变成可实办、可回读、可断言的业务系统。

## 一键验证

```bash
npm test                 # 16 个测试：station 传输协议 + 领域不变量 + 双分支端到端 + HTTP + TCP 集成
npm run scenario         # 进程内实办两条 replays 分支 + 柜台能力核验，打印中文逐项回读，36 项断言全过退出码 0
npm run scenario:tcp     # 额外启动两个 station 替身：TCP 分页读全部数据流、逐条 submit 办理指令
npm run scenario:json    # 输出机器可读报告（含每条断言与终态 snapshot）
npm run serve            # 启动 HTTP 办理服务（默认回环临时端口，首行 stdout 输出 {"port":n}）
node tools/serve.mjs inputs.json 8787   # 固定端口
```

`node tools/run-scenario.mjs inputs.json [--json] [--tcp]` 也可直接运行；不带参数时默认读取仓库内 `inputs.json`。

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `src/engine.mjs` | 领域内核 `Service`：本体/插槽/附件代次、读头与压脚来件合并、退归、维修生命周期、租约受理/实领、押金局部清账/结案、冲突与可行性规划、`snapshot()` 逐项回读。所有办理追加不可变 `domainEvents` / `feeActions`。 |
| `src/world.mjs` | 用 `inputs.json` 构建两条分支共同的 t=20 基准世界（登记 kits/部件目录/合同/承诺/实证；按流内到达顺序接入 racks；注入压脚信号；办理 `decisionPrefix`）。 |
| `src/scenario.mjs` | 值班员实办脚本：`runBranchA`（reuse-complete-now）、`runBranchB`（inspect-part-as-agreed）、`runCapabilityChecks`（仅借架体/连替件/两决定分离/贪心拦截），汇总 36 项断言。 |
| `src/station-client.mjs` | `tools/station.mjs` 的 TCP 客户端：分页 `read`、`submit` 回执、启动替身并等待端口。 |
| `src/http-server.mjs` | 本地 JSON HTTP 服务（见下）。 |
| `src/device-feed.mjs` / `inputs-device.json` | 合成压脚检测信号（pf1–pf4）与旧工站迟报/绕回来件（lr1–lr2），用于设备防护核验；也可由第二个 station 进程按流读出。 |
| `tools/run-scenario.mjs` | 场景 CLI 与中文回读报告。 |
| `tools/serve.mjs` | HTTP 服务入口。 |
| `test/engine.test.mjs`、`test/scenario.test.mjs`、`test/http.test.mjs` | 规则级、双分支+TCP、HTTP 接口测试；`test/station.test.mjs` 为原有传输层测试，未改动。 |

## 关键规则如何落地

1. **三层身份与代次**：`frames`（本体 P7/P8/P9，插槽 schema 来自 kits）→ 每槽 `chain`（观测与里程碑）→ 附件安装代次 `gid`（如 `G:P7:cap:Q2:1`、复装后 `G:P7:cap:Q2:2#e2`）。`presence` 只写“有物/占用未知”，永不指派部件；`identified` 扫描按业务时间 `at` 与权威状态 `stateAt` 合并：后到的旧时间戳扫描（b3 Q1@8 在 b2 Q2@18 之后到达；removed@27 后抵达的 lr1 Q2@20）一律进 `lateReportsQuarantined`，不回退当前代次、不复活已拆空槽位。同一 Q2 检后复装同槽是**新代次**，但部件身份始终是贴签 Q2。
2. **外观相同件**：Q1（C 原合同 `p1.scope=[P7,Q1]` 的承诺原件）与 Q2（从 P8 `w1 taken` 拆出的唯一替件）同属 `appearanceGroup=cap-cover`、`lookAlikeWith` 互指；只有 `identified` 贴签扫描与柜台权威确认能证明当前是哪件。压脚信号只佐证机械压紧/释放。
3. **两个独立决定**：t=20 时 `assessAllocation('v1'→P9)` 可行，而 `claimSettlement(p1, receipt=C-original)` 因 `missing=[Q1]` 抛 `DEPOSIT_NOT_CLOSABLE`。退架 `tx1/actual-receipt@12` 的 `observed=["P7"]` 只核销架体标的，Q1 自动挂 `original-return-obligation`（直至 @26 实际交回）。
4. **局部清账不波及新租约**：p1 在 @20 凭 `partialReleaseAllowed` 对已查验的 P7 先释放 100（演练等额分摊）；Q1@26 交回后 @27 凭 `C-original` 结案，本次退剩余 100、累计 200，`scope` 永不被重组装或新客户改写。分支一中 E@23 已带走 P7+Q2，@25 的检后询问登记为 `wait-loan-return` 任务，系统不会从 E 处撤件。
5. **户外配置实证绑定当前架体**：`f-safe` 实证 `P7+[Q2]/outdoor` 有效至 29；`p9-base` 只有 `P9+[]/frame` 有效至 30。`assessAllocation` 对 `needs` 中的 `outdoor` 要求存在时间有效的、帧与部件集合完全匹配的实证，且随件必须确实装在该架上（`PART_NOT_MOUNTED`）。因此 v2/E（`canUse=["P7"]`、latestAt 28）的唯一合规即时配置是 P7+Q2；P9 不能顶替户外。
6. **冲突因果判定与两种合规安排**：`#crossConflicts` 只在“对方在无本笔占用时本有可行配置、被本笔占用后才无可行项”时报 `ALLOCATION_CONFLICT`。
   - 安排一 `reuse-complete-now`：@21 维修把 Q2 排班 `agreed-reschedule newStart=29`（受 `mayRescheduleUntil=29` 约束，未开工才可改期）；D/v1 受理并 @22 实领**P9 裸架**，p2 押金从申请 `[P7]` 改绑实取 `[P9]`；E/v2 @23 实领 **P7+Q2**（实证覆盖），服务自动建立绑定实取组合 `[P7,Q2]` 的新押金合同 `p-v2`（演练额 150）。
   - 安排二 `inspect-part-as-agreed`：@20 `work-bench-start` 后 Q2 进入维修硬阻断（@23 试办 v2 得 `PART_IN_REPAIR`）；D 仍 @22 领 P9；E @23 `delay-accepted newWindow=[30,40]`；Q1@26 回、p1@27 结；`w7 removed@27` + 压脚释放才证明 Q2 实物离架（`removal-request`/w6 只是排班）；@28 `after-inspection-received` 判可复用（仅解除维修阻断，未复装仍 `PART_NOT_MOUNTED`）；@30 复装（新代次）+ 压脚压紧 + 新户外实证 `f-safe-b2`（有效至 40）；E @31 在窗口内实领。
   - 柜台能力核验另跑三条独立引擎：贪心把 P7+Q2 给 D 默认被拦且不落租约；值班员显式确认后可**仅借 P7 裸架**（系统先把槽上 Q2 实物拆下留站并取消排班）或**连替件借出**（p2 改绑 `[P7,Q2]`）；`GET /occupancy` 让后来的领件方逐项看到 Q2/P7 是否被占用。
7. **维修闸门与迟报防护**：`reserved` 排班是软提示；`started`（维修岗实领）后任何含该件的借出被拒；`released+reusable` 回到站存但须重新组装+实证才能出库；`condemned` 永久隔离、禁止装架。旧工站迟报只进证据历史，不能令已拆件重新出库（有专门测试与 B-07/B-08 断言）。
8. **逐项回读**：`GET /snapshot`（或 CLI 报告）返回 `frames / parts / contracts / visits / loans / inspections / slotRecheck / holdings(客户/维修/柜台/站存) / feeConfirmations / waiting / availability / evidenceCounts`，全部 JSON 安全；`GET /waiting` 可查依旧等待的欠件、维修工单、检后任务与改期窗口。

## HTTP API（`npm run serve` 后）

```bash
curl -s http://127.0.0.1:<port>/health
curl -s http://127.0.0.1:<port>/snapshot                 # 全量逐项回读
curl -s http://127.0.0.1:<port>/slot-recheck              # 槽位/代次/迟报隔离复查
curl -s "http://127.0.0.1:<port>/occupancy?kind=part&id=Q2"
curl -s "http://127.0.0.1:<port>/options?visit=v2&at=23"   # 某承诺的全部候选配置与阻断原因
curl -s -X POST http://127.0.0.1:<port>/events -H 'content-type: application/json' \
  -d '{"kind":"picked-up","visit":"v1","frame":"P9","at":22}'
curl -s -X POST http://127.0.0.1:<port>/device/reader -H 'content-type: application/json' \
  -d '{"record":{"kind":"identified","boot":"s2","frame":"P7","slot":"cap","part":"Q2","at":18}}'
curl -s -X POST http://127.0.0.1:<port>/device/press -H 'content-type: application/json' \
  -d '{"record":{"frame":"P7","slot":"cap","seated":true,"at":18,"pressure":12.4}}'
curl -s -X POST http://127.0.0.1:<port>/operations/loan -H 'content-type: application/json' \
  -d '{"visitId":"v1","frameId":"P9","parts":[],"at":21}'
curl -s -X POST http://127.0.0.1:<port>/operations/deposit/claim -H 'content-type: application/json' \
  -d '{"customer":"C","receipt":"C-original","at":27}'
```

`POST /events` 接受与 `inputs.json` 回放同名的事件种类（`actual-receipt / actually-mounted / actual-check / maintenance-reservation / loan-request / agreed-reschedule / loan-accepted / picked-up / work-bench-start / after-inspection-received / after-inspection-asked / delay-accepted / returned / fee-settlement-claimed / removed / reassembled`），也接受批量 `{"events":[...]}`。业务冲突返回 HTTP 409 与 `{code,message,details}`（如 `ALLOCATION_CONFLICT`、`PART_IN_REPAIR`、`DEPOSIT_NOT_CLOSABLE`、`PART_NOT_MOUNTED`）。

## 与 station 替身的端到端关系

`npm run scenario:tcp` 会：启动 `tools/station.mjs inputs.json`（回环临时端口），用 `src/station-client.mjs` 按游标分页读回 9 个数组流并与本地资料 `deepStrictEqual`；再启动一个服务 `inputs-device.json` 的替身读取压脚/迟报流；随后在经 TCP 读回的数据上跑同一套双分支办理，并把脚本中 20 个办理步骤以 `op=submit` 逐条送回主站、收到 `receipt`，站端 stdout 的 `{packet}` 留痕数量在报告末尾核对为 20/20。收讫只代表抵达终端，业务结果全部由领域内核的来件规则与 36 项断言证明。
