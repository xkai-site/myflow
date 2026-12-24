import assert from "node:assert/strict";
import test from "node:test";
import { defaultModelKey, parseImageCommand, resolveImageCommand, usageText } from "../src/command.ts";
import { validateImageConfig } from "../src/model-config.ts";
import { validateInputImages } from "../src/image-files.ts";
import { buildOpenAICodexRequest } from "../src/openai-codex-images.ts";

import { getModel, getProvider, readTestConfig } from "./config-helpers.ts";

const config = await readTestConfig();
const key = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account" } })).toString("base64url")}.signature`;
const png = { data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64"), mimeType: "image/png" };

test("legacy command selectors and current request defaults", () => {
	for (const model of config.models.filter((model) => model.enabled !== false)) {
		const parsed = parseImageCommand(`/image ${model.key} "a cat"`, config);
		assert.equal(parsed.modelKey, model.key);
		const command = resolveImageCommand(parsed, model, 0, config);
		const options = { ...command, apiKey: key, images: [], baseUrl: "https://chatgpt.com/backend-api/codex" };
		const request = buildOpenAICodexRequest(options);
		assert.equal(request.body.model, model.id);
		assert.equal(command.size, model.size.generate.default);
	}
	assert.equal(defaultModelKey(config.providers), "openai-flare-26");
	assert.throws(() => defaultModelKey([]), /No image account/);
	assert.throws(() => defaultModelKey([...config.providers, { ...config.providers[0], id: "another" }]), /Multiple image accounts/);
});

test("retired selectors are not prompts, even when the original catalog is gone", () => {
	for (const key of ["wan", "wan-pro", "qwen", "wan2.7-image", "wan2.7-image-pro"]) {
		assert.throws(() => parseImageCommand(`/image ${key} --request-id abc -- cat`, config), /retired/);
		assert.equal(parseImageCommand(`/image -- ${key} cat`, config).prompt, `${key} cat`);
	}
	assert.equal(parseImageCommand("/image openai wan cat", config).prompt, "wan cat");
	assert.doesNotMatch(usageText(config), /qwen|\bwan\b|Token Plan/i);
});

test("GPT Image 2.5 commands serialize generation/edit parameters from the actual config", () => {
	for (const selector of ["openai-sunburst", "openai-flare"]) {
		const model = config.models.find((m) => m.key === selector)!;
		assert.ok(usageText(config).includes(model.name));
		for (const quality of ["auto", "low", "medium", "high", "xhigh", "max"]) {
			for (const images of [[], [png]]) {
				const parsed = parseImageCommand(`/image ${selector} --size 1536x864 --quality ${quality} a cat`, config);
				assert.equal(parsed.modelKey, selector);
				const command = resolveImageCommand(parsed, model, images.length, config);
				const request = buildOpenAICodexRequest({ ...command, apiKey: key, baseUrl: "https://chatgpt.com/backend-api/codex", images });
				assert.equal(request.url, `https://chatgpt.com/backend-api/codex/images/${images.length ? "edits" : "generations"}`);
				assert.equal(request.body.model, model.id);
				assert.equal(request.body.quality, quality);
				assert.equal(request.body.size, "1536x864");
				assert.equal(request.body.n, 1);
				assert.equal(request.headers.get("chatgpt-account-id"), "synthetic-account");
				assert.equal(request.headers.get("Authorization"), `Bearer ${key}`);
				assert.deepEqual(request.body.images, images.length ? [{ image_url: `data:image/png;base64,${png.data}` }] : undefined);
			}
		}
	}
	for (const quality of ["xhigh", "max"]) {
		const parsed = parseImageCommand(`/image openai --quality ${quality} cat`, config);
		assert.throws(() => resolveImageCommand(parsed, getModel(config, "openai"), 0, config), /quality/i);
	}
});

test("disabled models are recognized as selectors but rejected, never silently sent as default-model prompts", () => {
	const fixture = structuredClone(config);
	const model = { ...structuredClone(getModel(fixture, "openai")), key: "disabled-test-model", id: "disabled-test-id", name: "Disabled test model", enabled: false };
	fixture.models.push(model);
	const validated = validateImageConfig(fixture);
	const parsed = parseImageCommand(`/image ${model.key} cat`, validated);
	assert.equal(parsed.modelKey, model.key);
	assert.equal(parsed.prompt, "cat");
	assert.throws(() => resolveImageCommand(parsed, model, 0, validated), /disabled/);
	assert.match(usageText(validated).split("\n").find((line) => line.includes(model.key))!, /已禁用/);
});

test("GPT Image 2.6 complexity defaults and explicit values reach both request endpoints", () => {
	for (const selector of ["openai-sunburst-26", "openai-flare-26"]) {
		const model = config.models.find((m) => m.key === selector)!;
		for (const complexity of [undefined, "low", "medium", "high"]) {
			for (const quality of ["auto", "low", "medium", "high", "xhigh", "max"]) {
				for (const images of [[], [png]]) {
					const text = `/image ${selector} --size 1536x864 --quality=${quality}${complexity ? ` --complexity ${complexity}` : ""} cat`;
					const parsed = parseImageCommand(text, config);
					const command = resolveImageCommand(parsed, model, images.length, config);
					const request = buildOpenAICodexRequest({ ...command, apiKey: key, baseUrl: "https://chatgpt.com/backend-api/codex", images });
					assert.equal(request.body.model, model.id);
					assert.equal(request.body.complexity, complexity ?? "high");
					assert.equal(request.body.quality, quality);
					assert.equal(request.body.size, "1536x864");
					assert.equal(request.url.endsWith(images.length ? "/edits" : "/generations"), true);
				}
			}
		}
		assert.equal(parseImageCommand(`/image ${selector} --complexity=low cat`, config).complexity, "low");
		assert.throws(() => resolveImageCommand({ prompt: "cat", help: false, complexity: "max" }, model, 0, config), /Complexity/);
	}
	for (const model of config.models.filter((m) => !m.complexity)) {
		assert.throws(() => resolveImageCommand({ prompt: "cat", help: false, complexity: "low" }, model, 0, config), /not supported/);
		const command = resolveImageCommand({ prompt: "cat", help: false }, model, 0, config);
		assert.equal("complexity" in buildOpenAICodexRequest({ ...command, apiKey: key, baseUrl: "https://chatgpt.com/backend-api/codex", images: [] }).body, false);
	}
	for (const option of ["--complexity", "--complexity="]) assert.throws(() => parseImageCommand(`/image ${option}`, config), /requires/);
	assert.equal(parseImageCommand("/image -- --complexity=low", config).prompt, "--complexity=low");
});

test("value options reject missing values without consuming the next flag or delimiter", () => {
	for (const flag of ["--request-id", "--size", "--quality", "--complexity", "--format", "--background", "--frame-count", "--frame-duration-ms", "--image", "--markup"]) {
		for (const suffix of ["", "=", " --request-id ID --quality high -- cat", " -- cat", " -h"]) {
			assert.throws(() => parseImageCommand(`/image openai ${flag}${suffix}`, config), { message: new RegExp(`^${flag} requires `) });
		}
	}
});

test("single-value options cannot repeat, while reference paths and literal prompt options are preserved", () => {
	for (const [flag, value] of Object.entries({
		"--request-id": "ID", "--size": "auto", "--quality": "high", "--complexity": "low", "--format": "png",
		"--background": "opaque", "--frame-count": "2", "--frame-duration-ms": "200", "--markup": "layer.png",
	})) {
		assert.throws(() => parseImageCommand(`/image openai ${flag} ${value} ${flag}=${value} -- cat`, config),
			{ message: new RegExp(`^${flag} must not be repeated$`) });
	}
	const parsed = parseImageCommand('/image openai --request-id ID --quality=high --image "first image.png" --image=second.png -- --request-id literal --quality low --', config);
	assert.equal(parsed.requestId, "ID");
	assert.equal(parsed.quality, "high");
	assert.deepEqual(parsed.referencePaths, ["first image.png", "second.png"]);
	assert.equal(parsed.prompt, "--request-id literal --quality low --");
});

test("help describes the wizard, positioning, configured defaults and RPC complexity", () => {
	const help = usageText(config);
	for (const model of config.models) {
		assert.ok(help.includes(model.key)); assert.ok(help.includes(model.name));
		if (model.description) assert.ok(help.includes(model.description));
	}
	assert.match(help, /默认模型：OpenAI Codex → openai-flare-26/);
	assert.match(help, /--complexity VALUE/);
	assert.match(help, /--settings/);
	assert.match(help, /Escape/);
	assert.doesNotMatch(help, /[·•]/);
	assert.doesNotThrow(() => usageText());
});

test("direct OpenAI adapter preserves the default quality", () => {
	const legacy = getModel(config, "openai");
	const request = buildOpenAICodexRequest({ apiKey: key, baseUrl: "https://chatgpt.com/backend-api", model: legacy.id, size: "auto", images: [], prompt: "cat" });
	assert.equal(request.body.quality, "auto");
});

test("config-only model upgrade/addition changes parsing, request and validation", () => {
	const changed = structuredClone(config);
	const model = getModel(changed, "openai");
	model.key = "future"; model.id = "future-image-id"; model.name = "Future Image";
	model.prompt.maxChars = 10; model.inputImages.maximum = 1; model.inputImages.maxBytes = 8;
	model.quality!.options.push({ value: "ultra", label: "Ultra" }); model.quality!.default = "ultra";
	model.size.generate.default = "1024x1024";
	getProvider(changed, "openai").defaultModel = "future";
	changed.models.push({ ...structuredClone(model), key: "future-2", id: "future-image-id-2", name: "Second Future" });
	const validated = validateImageConfig(changed);
	assert.match(usageText(validated), /Second Future/);
	const parsed = parseImageCommand("/image future cat", validated);
	const command = resolveImageCommand(parsed, getModel(validated, "future"), 1, validated);
	assert.equal(command.quality, "ultra");
	assert.equal(command.size, "1024x1024");
	const request = buildOpenAICodexRequest({ ...command, apiKey: key, baseUrl: "https://chatgpt.com/backend-api/codex", images: [png] });
	assert.equal(request.body.model, "future-image-id");
	assert.equal(request.body.quality, "ultra");
	assert.throws(() => resolveImageCommand(parsed, model, 2, validated), /at most 1/);
	assert.throws(() => resolveImageCommand({ ...parsed, prompt: "longer than ten" }, model, 0, validated), /10 characters/);
	validateInputImages([png], model.inputImages);
	assert.throws(() => validateInputImages([png], { ...model.inputImages, maxBytes: 7 }), /size limit|byte limit/);
	assert.throws(() => validateInputImages([png], { ...model.inputImages, mimeTypes: ["image/jpeg"] }), /MIME/);
	assert.equal(parseImageCommand("/image future-2 cat", validated).modelKey, "future-2");
});

test("task, quality, prompt, reference and CLI validation", () => {
	const model = getModel(config, "openai");
	const parsed = parseImageCommand("/image openai --size=auto cat", config);
	assert.throws(() => resolveImageCommand({ ...parsed, quality: "high" }, { ...model, quality: undefined }, 0, config), /not supported/);
	assert.throws(() => resolveImageCommand(parsed, model, 17, config), /at most 16/);
	assert.throws(() => resolveImageCommand(parsed, { ...model, tasks: ["generate"] }, 1, config), /does not support edit/);
	assert.throws(() => resolveImageCommand({ ...parsed, size: "4096x4096" }, model, 1, config), /constraints/);
	assert.throws(() => parseImageCommand("/image --quality", config), /requires/);
	assert.throws(() => parseImageCommand("/image --api-key=never-echo", config), (error: Error) => !error.message.includes("never-echo"));
	assert.throws(() => parseImageCommand('/image "unclosed', config), /unterminated/);
});
