// Refuse DNS in the network fixture: a broken worker must not reach a real provider.
// The loopback proxy and TLS server use literal addresses and the real fetch stack.
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const lookup = dns.lookup;
dns.lookup = (hostname, ...args) => {
	if (hostname === "127.0.0.1") return lookup(hostname, ...args);
	appendFileSync(path.join(process.argv[2], "fixture-blocked-dns"), "blocked\n");
	queueMicrotask(() => args.at(-1)(Object.assign(new Error("Non-loopback lookup blocked by test fixture"), { code: "ENOTFOUND" })));
};
syncBuiltinESMExports();
