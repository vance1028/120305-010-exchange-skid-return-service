// 对接 tools/station.mjs 的本地 TCP 协议：逐行 UTF-8 JSON。
// read：op=read/stream/cursor/size，游标是从 0 开始的数组位置；
// submit：op=submit/id/data，回 kind=receipt（收讫仅表示抵达终端）。
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export const STATION_PROGRAM = fileURLToPath(new URL('../tools/station.mjs', import.meta.url));

export function spawnStation(file, port = 0) {
  const child = spawn(process.execPath, [STATION_PROGRAM, file, String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  const listeners = new Set();
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let value = null;
    try { value = JSON.parse(line); } catch { value = { raw: line }; }
    lines.push(value);
    for (const fn of listeners) fn(value);
  });
  child.stderr.on('data', (chunk) => { child.stderrLines = (child.stderrLines ?? '') + chunk.toString(); });
  child.on('error', (err) => { child.spawnError = err; });
  return {
    child,
    lines,
    onLine(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    stop() {
      rl.close();
      child.kill();
    },
    exited: once(child, 'exit'),
  };
}

/** 启动替身并等待首行 {port}。 */
export async function startStation(file, port = 0, { timeoutMs = 8000 } = {}) {
  const station = spawnStation(file, port);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const portLine = station.lines.find((l) => l && typeof l.port === 'number');
    if (portLine) return { ...station, port: portLine.port };
    if (station.child.exitCode != null) {
      throw new Error(`station 进程提前退出：${station.child.stderrLines ?? ''}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  station.stop();
  throw new Error('等待 station 端口输出超时');
}

function request(port, payload, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('station 应答超时')));
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      rl.close();
      socket.destroy();
      fn(value);
    };
    rl.on('line', (line) => {
      try { finish(resolve, JSON.parse(line)); } catch (e) { finish(reject, e); }
    });
    socket.on('error', (err) => finish(reject, err));
    socket.write(JSON.stringify(payload) + '\n');
  });
}

/** 按游标分页读完整个流。 */
export async function readStream(port, stream, { size = 100, maxPages = 1000 } = {}) {
  const records = [];
  let cursor = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const reply = await request(port, { op: 'read', stream, cursor, size });
    if (reply.error) throw new Error(`读流 ${stream} 失败：${reply.error}`);
    if (reply.kind !== 'page') throw new Error(`读流 ${stream} 收到非 page 应答：${JSON.stringify(reply)}`);
    records.push(...reply.records);
    cursor = reply.next;
    if (reply.end) return { records, cursor };
  }
  throw new Error(`读流 ${stream} 页数超限`);
}

export async function readAllStreams(port, names) {
  const out = {};
  for (const name of names) out[name] = (await readStream(port, name)).records;
  return out;
}

/** 向替身提交一条指令，返回 receipt。 */
export async function submitCommand(port, id, data) {
  const reply = await request(port, { op: 'submit', id, data });
  if (reply.error) throw new Error(`submit ${id} 失败：${reply.error}`);
  if (reply.kind !== 'receipt' || reply.id !== id) throw new Error(`submit ${id} 回执异常：${JSON.stringify(reply)}`);
  return reply;
}
