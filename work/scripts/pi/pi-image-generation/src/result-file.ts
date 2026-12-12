import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { validateAnimatedGif, type GifMetadata } from "./gif.ts";
import { SVG_MAX_BYTES, validateStaticSvg } from "./svg.ts";
import path from "node:path";
import { detectImage, MAX_OUTPUT_BYTES } from "./image-files.ts";

const EXTENSIONS: Record<string, readonly string[]> = {
	"image/png": [".png"], "image/jpeg": [".jpg", ".jpeg"], "image/webp": [".webp"],
	"image/bmp": [".bmp"], "image/svg+xml": [".svg"], "image/gif": [".gif"],
};

export function matchesResultType(filePath: string, mimeType: string, kind?: string): boolean {
	return Object.hasOwn(EXTENSIONS, mimeType) && EXTENSIONS[mimeType].includes(path.extname(filePath).toLowerCase()) &&
		(kind === undefined || (kind === "vector" && mimeType === "image/svg+xml") || (kind === "animation" && mimeType === "image/gif"));
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
	return b.isFile() && !b.isSymbolicLink() && b.nlink === a.nlink && sameIdentity(a, b) &&
		a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ""; }

type ImageRead = "link" | "full";

function readImageBytes(fd: number, size: number, mode: ImageRead): Buffer {
	// detectImage 最长需要 WebP 的 12 字节签名；完整读取时多探测一字节，拒绝文件增长。
	const length = mode === "link" ? Math.min(size, 12) : size;
	const buffer = Buffer.alloc(mode === "link" ? length : length + 1);
	let count = 0;
	while (count < buffer.length) {
		const read = readSync(fd, buffer, count, buffer.length - count, null);
		if (!read) break;
		count += read;
	}
	if (count !== length) throw new Error("stored image changed while reading");
	return buffer.subarray(0, count);
}

export function readCheckedImage(filePath: string, mimeType: string, expectedBytes?: number) {
	return readValidated(filePath, mimeType, "full", expectedBytes);
}

// 签名只能用来确认链接，不能交给预览组件作为图片正文。
export function checkImageLink(filePath: string, mimeType: string) {
	const { gif } = readValidated(filePath, mimeType, "link");
	return { gif, bytes: undefined };
}

function readValidated(filePath: string, mimeType: string, mode: ImageRead, expectedBytes?: number): { bytes: Buffer; gif?: GifMetadata } {
	const output = path.dirname(filePath), root = path.dirname(path.dirname(output));
	if (!samePath(output, path.join(root, ".pi", "generated-images"))) throw new Error("stored image directory mismatch");
	// Mirror the writer's project/.pi/generated-images layout. Ancestors of the
	// project may be canonical OS aliases; the project and both managed dirs may not be symlinks/junctions.
	const directories = [root, path.join(root, ".pi"), output].map(directory => {
		const stats = lstatSync(directory, { bigint: true });
		if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("stored image directory is not a regular directory (symbolic links refused)");
		return { directory, stats, real: realpathSync(directory) };
	});
	for (const item of directories) {
		if (!samePath(item.real, path.resolve(directories[0].real, path.relative(root, item.directory)))) throw new Error("stored image directory resolves outside the project");
	}
	const expectedReal = path.join(directories[2].real, path.basename(filePath));
	const before = lstatSync(filePath, { bigint: true });
	if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Error("stored image must be a regular file without links");
	if (expectedBytes !== undefined && Number(before.size) !== expectedBytes) throw new Error("stored image size changed");
	const maximum = mimeType === "image/svg+xml" ? SVG_MAX_BYTES : MAX_OUTPUT_BYTES;
	if (before.size < 1n || before.size > BigInt(maximum)) throw new Error("stored image exceeds preview size limit");
	if (!samePath(realpathSync(filePath), expectedReal)) throw new Error("stored image resolves outside the generated directory");
	// O_NOFOLLOW/O_NONBLOCK are effective on platforms that provide them. The
	// lstat/fstat and post-read path checks remain required (notably on Windows).
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!sameFile(before, fstatSync(fd, { bigint: true }))) throw new Error("stored image changed before reading");
		const structured = mimeType === "image/svg+xml" || mimeType === "image/gif";
		const bytes = readImageBytes(fd, Number(before.size), structured ? "full" : mode);
		let gif: GifMetadata | undefined;
		if (mimeType === "image/svg+xml") validateStaticSvg(bytes);
		else if (mimeType === "image/gif") gif = validateAnimatedGif(bytes);
		else if (detectImage(bytes)?.mimeType !== mimeType) throw new Error("stored image format mismatch");
		if (!sameFile(before, fstatSync(fd, { bigint: true })) || !sameFile(before, lstatSync(filePath, { bigint: true })) ||
			!samePath(realpathSync(filePath), expectedReal)) throw new Error("stored image changed during validation");
		for (const item of directories) {
			const current = lstatSync(item.directory, { bigint: true });
			if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(item.stats, current) || !samePath(realpathSync(item.directory), item.real)) {
				throw new Error("stored image directory changed during validation");
			}
		}
		return { bytes, gif };
	} finally { closeSync(fd); }
}
