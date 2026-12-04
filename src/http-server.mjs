// 本地返修/复借/押金办理 HTTP 服务（Node 内置 http，零依赖）。
// 所有写操作走 Service 的同一套领域规则；设备来件与柜台事件都可 POST。
import { createServer } from 'node:http';
import { DomainError } from './engine.mjs';

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_000_000) throw new DomainError('BODY_TOO_LARGE', '请求体超过 2MB');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('BAD_JSON', '请求体不是合法 JSON');
  }
}

export function createHttpServer(service) {
  return createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(200, { ok: true, service: 'exchange-skid-return-service', clock: service.clock });
      }

      if (req.method === 'GET' && url.pathname === '/snapshot') {
        return send(200, service.snapshot());
      }

      const sectionMatch = url.pathname.match(/^\/(frames|parts|contracts|visits|loans|inspections|slot-recheck|holdings|fee-actions|waiting|availability|evidence)$/);
      if (req.method === 'GET' && sectionMatch) {
        const map = { 'slot-recheck': 'slotRecheck', 'fee-actions': 'feeConfirmations', evidence: 'evidenceCounts' };
        const key = map[sectionMatch[1]] ?? sectionMatch[1];
        const snap = service.snapshot();
        return send(200, { section: key, value: snap[key] });
      }

      if (req.method === 'GET' && url.pathname === '/occupancy') {
        const kind = url.searchParams.get('kind') ?? 'frame';
        const id = url.searchParams.get('id');
        if (!id) return send(400, { error: '需要 id 查询参数' });
        return send(200, service.occupancy(kind, id));
      }

      if (req.method === 'GET' && url.pathname === '/options') {
        const visitId = url.searchParams.get('visit');
        const at = Number(url.searchParams.get('at') ?? service.clock);
        if (!visitId) return send(400, { error: '需要 visit 查询参数' });
        return send(200, { visitId, at, options: service.optionsForVisit(visitId, at) });
      }

      if (req.method === 'POST' && url.pathname === '/events') {
        const body = await readJsonBody(req);
        const events = Array.isArray(body.events) ? body.events : [body];
        if (events.length === 0) return send(400, { error: '没有事件' });
        const applied = [];
        for (const event of events) applied.push(service.handleEvent(event));
        return send(200, { ok: true, applied, clock: service.clock });
      }

      if (req.method === 'POST' && url.pathname === '/device/reader') {
        const body = await readJsonBody(req);
        const records = Array.isArray(body.records) ? body.records : [body.record ?? body];
        return send(200, { ok: true, records: records.map((r) => service.ingestRack(r)) });
      }

      if (req.method === 'POST' && url.pathname === '/device/press') {
        const body = await readJsonBody(req);
        const records = Array.isArray(body.records) ? body.records : [body.record ?? body];
        return send(200, { ok: true, records: records.map((r) => service.ingestPress(r)) });
      }

      if (req.method === 'POST' && url.pathname === '/operations/loan') {
        const body = await readJsonBody(req);
        return send(200, service.acceptLoan(body));
      }

      if (req.method === 'POST' && url.pathname === '/operations/pickup') {
        const body = await readJsonBody(req);
        return send(200, service.pickupLoan(body));
      }

      if (req.method === 'POST' && url.pathname === '/operations/deposit/claim') {
        const body = await readJsonBody(req);
        return send(200, service.claimSettlement(body));
      }

      if (req.method === 'POST' && url.pathname === '/operations/deposit/partial') {
        const body = await readJsonBody(req);
        return send(200, service.releasePartial(body));
      }

      if (req.method === 'POST' && url.pathname === '/operations/reassemble') {
        const body = await readJsonBody(req);
        return send(200, service.mountPart(body));
      }

      if (req.method === 'POST' && url.pathname === '/operations/inspection') {
        const body = await readJsonBody(req);
        return send(200, service.addInspection(body));
      }

      return send(404, { error: `未找到路径 ${req.method} ${url.pathname}` });
    } catch (error) {
      if (error instanceof DomainError) {
        return send(error.code === 'BAD_JSON' || error.code.startsWith('BAD_') ? 400 : 409, { error: error.message, code: error.code, details: error.details });
      }
      console.error('[http]', error);
      return send(500, { error: error.message });
    }
  });
}
