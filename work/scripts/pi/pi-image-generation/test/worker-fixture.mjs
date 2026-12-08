import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const entry = fileURLToPath(new URL("../src/background/entry.ts", import.meta.url));
const preload = new URL("./background-fetch.mjs", import.meta.url).href;
const cp = require("node:child_process");

export function interceptWorker(origin, children = [], { stateFailure = false, loseReceipt = false, pauseDispatch = false, pauseProbe = false } = {}) {
	const original = cp.fork;
	cp.fork = (script, args, options) => {
		if (script !== entry) return original(script, args, options);
		const child = original(script, args, { ...options, execArgv: ["--import", preload], env: {
			...options.env, IMAGE_FIXTURE_ORIGIN: origin, ...(stateFailure ? { IMAGE_FIXTURE_STATE_FAILURE: "1" } : {}),
			...(pauseDispatch ? { IMAGE_FIXTURE_PAUSE_DISPATCH: "1" } : {}), ...(pauseProbe ? { IMAGE_FIXTURE_PAUSE_PROBE: "1" } : {}),
		} });
		if (loseReceipt) {
			const emit = child.emit;
			child.emit = function(event, ...values) {
				if (event === "message" && values[0]?.type === "receipt") return false;
				return emit.call(this, event, ...values);
			};
		}
		children.push(child);
		return child;
	};
	syncBuiltinESMExports();
	return () => { cp.fork = original; syncBuiltinESMExports(); };
}
