import { interceptWorker } from "./worker-fixture.mjs";

// 仅阻止 Worker 解析外部域名，保留真实代理、TLS 和请求处理。
interceptWorker("loopback-only");
await import("../src/cli.ts");
