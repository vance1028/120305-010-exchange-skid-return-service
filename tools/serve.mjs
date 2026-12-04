// 启动本地办理服务：node tools/serve.mjs [inputs.json] [port]
// 默认监听 127.0.0.1 临时端口，首行 stdout 输出 {"port":n}（与 station 约定一致）。
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildBaseEngine } from '../src/world.mjs';
import { createHttpServer } from '../src/http-server.mjs';

async function main() {
  const [file = new URL('../inputs.json', import.meta.url).pathname, rawPort = '0'] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口必须是 0–65535 的整数');
  const input = JSON.parse(await readFile(file, 'utf8'));
  const service = buildBaseEngine(input);
  const server = createHttpServer(service);
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address().port;
    console.log(JSON.stringify({ port: actual }));
    console.error(`[serve] 返修/复借/押金服务已启动 http://127.0.0.1:${actual}  资料=${file}`);
    console.error('[serve] GET /snapshot  GET /waiting  GET /availability  POST /events');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
