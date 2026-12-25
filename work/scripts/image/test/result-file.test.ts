import assert from "node:assert/strict";
import { link, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkImageResult } from "../src/background/client.ts";
import { newImageTaskId } from "../src/background/protocol.ts";
import { saveGeneratedImages } from "../src/image-files.ts";
import { imageFixtures } from "./image-fixtures.ts";

async function fixture(t: TestContext, image: { data: string; mimeType: string } = imageFixtures.png) {
	const cwd = await mkdtemp(join(await realpath(tmpdir()), "image-result-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const record = { id: newImageTaskId(), cwd };
	const [output] = await saveGeneratedImages(cwd, "openai", "fixture", [image], undefined, record.id);
	checkImageResult(record, output);
	return { record, output };
}

test("result checks reject inconsistent metadata, control characters and missing files", async t => {
	const { record, output } = await fixture(t);
	for (const change of [{ bytes: output.bytes + 1 }, { mimeType: "image/jpeg" }, { kind: "vector" as const }]) {
		assert.throws(() => checkImageResult(record, { ...output, ...change }), /丢失或变更/);
	}
	assert.throws(() => checkImageResult(record, { ...output, path: `${output.path}\x1b.png` }), /Invalid image result path/);
	await rm(output.path);
	assert.throws(() => checkImageResult(record, output), /丢失或变更/);
});

test("another link to the file or a redirected output directory invalidates a result", async t => {
	const { record, output } = await fixture(t);
	const alias = join(record.cwd, "copy.png");
	await link(output.path, alias);
	assert.throws(() => checkImageResult(record, output), /丢失或变更/);
	await rm(alias);
	const directory = dirname(output.path);
	const moved = join(record.cwd, "moved");
	await rename(directory, moved);
	await symlink(moved, directory, process.platform === "win32" ? "junction" : "dir");
	assert.throws(() => checkImageResult(record, output), /丢失或变更/);
});

test("result checks revalidate GIF structure after a same-size replacement", async t => {
	const bytes = await readFile(new URL("./fixtures/native-two-frame.gif", import.meta.url));
	const { record, output } = await fixture(t, { data: bytes.toString("base64"), mimeType: "image/gif" });
	bytes[bytes.length - 1] = 0;
	await writeFile(output.path, bytes);
	assert.throws(() => checkImageResult(record, output), /丢失或变更/);
});
