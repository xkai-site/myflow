import assert from "node:assert/strict";
import test from "node:test";
import { parseVideoCommand } from "../src/command.ts";

test("生成选项不能把后续选项或分隔符当作独立值", () => {
	for (const option of ["--model", "--request-id", "--image", "--param"]) {
		for (const tail of ["", "=", ' ""', " -- cat", " --future=value -- cat", " --request-id ID --model happyhorse-1.1-t2v -- cat"]) {
			assert.throws(() => parseVideoCommand(`/video t2v ${option}${tail}`), { message: `${option} requires a value` });
		}
	}
});

test("单值选项不能重复，参数键也不能重复", () => {
	for (const option of ["--model", "--request-id"]) {
		assert.throws(() => parseVideoCommand(`/video t2v ${option} first ${option}=second -- cat`), { message: `Duplicate ${option}` });
	}
	assert.throws(() => parseVideoCommand("/video t2v --param duration=5 --param=duration=6 -- cat"), /Duplicate parameter: duration/u);
});

test("保留重复图片和不同参数、引号和转义，以及分隔符后的提示词", () => {
	assert.deepEqual(parseVideoCommand(String.raw`/video r2v --model=sample --request-id ID --image "first frame.png" --image second\ frame.png --image=--third.png --param duration=5 --param=label="a=b \"c\"" -- cat --request-id --`), {
		operation: "generate", task: "r2v", model: "sample", requestId: "ID",
		images: ["first frame.png", "second frame.png", "--third.png"],
		parameters: { duration: "5", label: 'a=b "c"' },
		prompt: "cat --request-id --",
	});
});
