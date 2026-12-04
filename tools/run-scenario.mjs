// 场景演练入口：node tools/run-scenario.mjs [inputs.json] [--json] [--tcp]
// 默认直接读 inputs.json 在进程内实办两条回放分支 + 柜台能力核验；
// --tcp 时额外启动 tools/station.mjs 替身，经 TCP 分页读取全部数据流并把每步办理指令 submit 回终端。
import { readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { runScenario, summarizeChecks } from '../src/scenario.mjs';
import { startStation, readAllStreams, submitCommand } from '../src/station-client.mjs';

const DEFAULT_INPUT = fileURLToPath(new URL('../inputs.json', import.meta.url));
const DEFAULT_DEVICE = fileURLToPath(new URL('../inputs-device.json', import.meta.url));

function parseArgs(argv) {
  const flags = new Set();
  const positional = [];
  for (const arg of argv) {
    if (arg === '--json') flags.add('json');
    else if (arg === '--tcp') flags.add('tcp');
    else if (arg === '--help' || arg === '-h') flags.add('help');
    else positional.push(arg);
  }
  return { flags, file: positional[0] ? resolve(positional[0]) : DEFAULT_INPUT };
}

function printReport(report, tcpInfo) {
  const out = [];
  const log = (s = '') => out.push(s);
  log('════════════════════════════════════════════════════════════════');
  log(' 循环运输底架 · 本地返修 / 复借 / 押金办理 · 合成场景核验');
  log('════════════════════════════════════════════════════════════════');

  for (const branch of report.branches) {
    log('');
    log(`■ 分支 ${branch.case}`);
    log(`  ${branch.title}`);
    log('  —— 值班员实办流水 ——');
    for (const step of branch.trace) {
      const flag = step.error ? '✗' : '✓';
      log(`  ${flag} [${step.id}] ${step.label}`);
      if (step.error) log(`      ERROR ${step.error.code}: ${step.error.message}`);
    }
    const snap = branch.snapshot;
    log('  —— 原租约押金合同回读 ——');
    for (const c of snap.contracts) {
      const reqScope = c.requestedBinding ? [c.requestedBinding.frameId, ...(c.requestedBinding.parts ?? [])].filter(Boolean) : c.scope;
      const rebind = c.actualBinding ? `；实取绑定=[${c.actualBinding.scope.join(',')}]（最初申请=[${reqScope.join(',')}]）` : '';
      const verified = c.verifications.map((v) => `${v.item}@${v.at}`).join(' ');
      const released = c.releases.map((r) => `${r.amount}@${r.at}`).join(' ');
      const settled = c.settlement ? ` 结案:本次退 ${c.settlement.releasedNow}（累计 ${c.settlement.refund}）` : '';
      log(`  · ${c.id} 客户=${c.customer ?? '-'} 额=${c.amount} 状态=${c.status} 合约标的=[${c.scope.join(',')}]${rebind}`);
      log(`      查验归还: ${verified || '无'}${released ? `  局部释放: ${released}` : ''}${settled}`);
    }
    log('  —— 当前实物持有 ——');
    for (const [customer, items] of Object.entries(snap.holdings.customer)) {
      for (const h of items) {
        log(`  · 客户 ${customer} 持有 架体=${h.frameId} 附件=[${(h.parts ?? []).join(',') || '裸架'}] 租约=${h.loanId ?? h.visitId ?? '-'}`);
      }
    }
    for (const row of snap.holdings.repair) log(`  · 维修岗持有 ${row.id}（${row.lifecycle}，工单 ${row.maintenance?.id ?? '-'} 状态 ${row.maintenance?.status ?? '-'} 窗口 ${JSON.stringify(row.maintenance?.span ?? null)}）`);
    for (const row of snap.holdings.counter) log(`  · 柜台持有 ${row.id}（${row.lifecycle}）`);
    for (const row of snap.holdings.station) if (row.lifecycle !== 'stock' || true) log(`  · 站存 ${row.id}（${row.lifecycle}/${row.custody.type}）`);
    log('  —— 槽位复查（本体 / 插槽 / 附件代次） ——');
    for (const r of snap.slotRecheck) {
      log(`  · ${r.frameId}/${r.slot}: 当前=${r.current ? `${r.current.partId}@${r.current.sinceAt}(${r.current.proof}) gid=${r.current.gid}` : '空/无身份'} 压脚=${r.press ? `${r.press.seated ? '压紧' : '释放'}@${r.press.at}` : '无'} 乱序=${r.arrivalOrderInversion ? '是' : '否'}`);
      log(`      结论: ${r.conclusion}`);
      if (r.lateReportsQuarantined.length) log(`      隔离旧代次迟报: ${r.lateReportsQuarantined.map((x) => `${x.id ?? x.partId}(${x.partId}@${x.at},seq${x.seq})`).join('；')}`);
    }
    log('  —— 依旧等待 / 待办 ——');
    if (snap.waiting.length === 0) log('  · （无）');
    for (const w of snap.waiting) log(`  · [${w.kind}] ${JSON.stringify(w).slice(0, 220)}`);
    log('  —— 本分支断言 ——');
    for (const c of branch.checks) log(`  ${c.ok ? '✓ PASS' : '✗ FAIL'} ${c.id} ${c.name}${c.ok ? '' : `\n        详情: ${c.detail}`}`);
  }

  log('');
  log('■ 柜台办理能力核验（仅借架体 / 连替件借出 / 两决定分离）');
  for (const cap of report.capabilities) {
    for (const c of cap.checks) log(`  ${c.ok ? '✓ PASS' : '✗ FAIL'} ${c.id} ${c.name}${c.ok ? '' : `\n        详情: ${c.detail}`}`);
  }

  const summary = summarizeChecks(report);
  log('');
  log('════════════════════════════════════════════════════════════════');
  log(` 断言合计 ${summary.passed}/${summary.total} 通过${summary.failed ? `，失败 ${summary.failed}` : '，全部满足'}`);
  if (tcpInfo) {
    log(` TCP 来件接入: 主站 ${tcpInfo.mainPort} 读流=[${tcpInfo.streamsRead.join(',')}] 与资料一致=${tcpInfo.inputEqual}`);
    log(`               设备站 ${tcpInfo.devicePort} 读流=[${tcpInfo.deviceStreams.join(',')}]；submit 指令 ${report.tcpSubmissions?.count ?? 0} 条，终端回 receipt ${report.tcpSubmissions?.submissions.length ?? 0} 条，站端日志落包 ${tcpInfo.loggedPackets ?? '?'}`);
  }
  log('════════════════════════════════════════════════════════════════');
  return out.join('\n');
}

async function main() {
  const { flags, file } = parseArgs(process.argv.slice(2));
  if (flags.has('help')) {
    console.log('用法: node tools/run-scenario.mjs [inputs.json] [--json] [--tcp]');
    return;
  }
  const input = JSON.parse(await readFile(file, 'utf8'));

  let tcpInfo = null;
  let submit = null;
  let mainStation = null;
  let deviceStation = null;
  try {
    if (flags.has('tcp')) {
      mainStation = await startStation(file, 0);
      const arrayStreams = Object.keys(input).filter((k) => Array.isArray(input[k]));
      const tcpData = await readAllStreams(mainStation.port, arrayStreams);
      const inputEqual = arrayStreams.every((k) => {
        try { assert.deepStrictEqual(tcpData[k], input[k]); return true; } catch { return false; }
      });
      const deviceFile = DEFAULT_DEVICE;
      deviceStation = await startStation(deviceFile, 0);
      const deviceStreams = ['pressFoot', 'lateReports'];
      const deviceData = await readAllStreams(deviceStation.port, deviceStreams);
      submit = async (id, data) => submitCommand(mainStation.port, id, data);
      tcpInfo = {
        mainPort: mainStation.port, devicePort: deviceStation.port,
        streamsRead: arrayStreams, deviceStreams, inputEqual,
        deviceCounts: { pressFoot: deviceData.pressFoot.length, lateReports: deviceData.lateReports.length },
      };
    }

    const report = await runScenario(input, { submit, tcp: tcpInfo });

    if (flags.has('tcp') && mainStation) {
      // receipt 在终端 console.log 落包之后才返回；稍等父进程读行，统计站端实际记录。
      await new Promise((r) => setTimeout(r, 120));
      const ids = new Set(report.tcpSubmissions?.submissions.map((s) => s.id) ?? []);
      tcpInfo.loggedPackets = mainStation.lines.filter((l) => l.packet && ids.has(l.packet.id)).length;
    }

    if (flags.has('json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(printReport(report, tcpInfo));
    }

    if (!report.allPassed) process.exitCode = 1;
  } finally {
    mainStation?.stop();
    deviceStation?.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('场景运行失败：', error);
    process.exitCode = 1;
  });
}
