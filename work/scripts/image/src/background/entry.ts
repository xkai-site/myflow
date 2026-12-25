import { runImageWorker } from "./worker.ts";

if (!process.send || !process.argv[2]) process.exitCode = 1;
else await runImageWorker(process.argv[2]).catch(() => { process.exitCode = 1; });
