import { serveVideoTasks } from "./runner.ts";

// This process never loads the Pi host or any project code.
try {
	await serveVideoTasks(process.argv[2]);
} catch {
	// Profile paths, credentials and partial provider responses do not belong in detached logs.
	process.exitCode = 1;
}
