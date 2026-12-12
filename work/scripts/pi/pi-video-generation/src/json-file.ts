import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

const MAX_DOCUMENT_BYTES = 1024 * 1024;

// The caller has checked the descriptor and bounded its size. One extra byte detects growth.
export async function readSizedText(file: FileHandle, size: number, label: string): Promise<string> {
	const data = Buffer.alloc(size + 1);
	let total = 0;
	while (total < data.length) {
		const { bytesRead } = await file.read(data, total, data.length - total);
		if (!bytesRead) break;
		total += bytesRead;
	}
	if (total !== size) throw new Error(`${label} changed during read`);
	return data.toString("utf8", 0, total);
}

// Config and legacy task files share a 1 MiB limit. Private receipts have stricter open and ownership checks.
export async function readOptionalDocument(filePath: string, label: string): Promise<string | undefined> {
	let file: FileHandle;
	try {
		file = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
		if (stat.size > MAX_DOCUMENT_BYTES) throw new Error(`${label} exceeds 1 MB`);
		return await readSizedText(file, stat.size, label);
	} finally {
		await file.close();
	}
}
