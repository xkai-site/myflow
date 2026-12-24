import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultModelKey, parseImageCommand, usageText } from "../src/command.ts";
import { normalizeModelSize, parseImageConfig, readImageConfig, sizeForTask, validateImageConfig } from "../src/model-config.ts";

import { getModel, getProvider, readTestConfig } from "./config-helpers.ts";

const config = await readTestConfig();

test("shipped config preserves current models and defaults", () => {
	const legacy = getModel(config, "openai");
	assert.equal(config.models.length, 5);
	assert.ok(config.models.every(m => m.provider === "openai" && m.enabled !== false));
	assert.equal(legacy.id, "gpt-image-2");
	assert.equal(legacy.prompt.maxChars, 32000);
	assert.equal(legacy.inputImages.maximum, 16);
	assert.equal(legacy.inputImages.maxBytes, 15728622);
	assert.equal(legacy.inputImages.maxDataUrlLength, 20971520);
	assert.equal(normalizeModelSize(sizeForTask(legacy, "generate")), "auto");
	assert.equal(legacy.quality?.default, "auto");
	assert.deepEqual(legacy.quality?.options.map((o) => o.value), ["auto", "low", "medium", "high"]);
	assert.deepEqual(config.providers, [
		{ id: "openai", name: "OpenAI Codex", adapter: "openai-codex-images", auth: { type: "provider", providerId: "openai-codex" }, defaultModel: "openai-flare-26" },
	]);
});

test("GPT Image 2.5 models are enabled with configured quality and dimension rules", () => {
	const added = ["openai-sunburst", "openai-flare"].map((key) => config.models.find((m) => m.key === key)!);
	assert.deepEqual(added.map((m) => m.key), ["openai-sunburst", "openai-flare"]);
	assert.deepEqual(added.map((m) => m.id), ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]);
	for (const model of added) {
		assert.equal(model.provider, "openai");
		assert.notEqual(model.enabled, false);
		assert.deepEqual(model.tasks, ["generate", "edit"]);
		assert.deepEqual(model.prompt, getModel(config, "openai").prompt);
		assert.deepEqual(model.inputImages, getModel(config, "openai").inputImages);
		assert.equal(model.quality?.default, "auto");
		assert.deepEqual(model.quality?.options.map((o) => o.value), ["auto", "low", "medium", "high", "xhigh", "max"]);
		for (const task of model.tasks) {
			const policy = sizeForTask(model, task);
			assert.equal(normalizeModelSize(policy), "auto");
			for (const size of ["1024x1024", "1536x1024", "1024x1536", "1536x864", "1024x640", "3840x2160"]) {
				assert.equal(normalizeModelSize(policy, size), size);
			}
			for (const size of ["1000x1000", "16x16", "4096x1024", "3072x3072", "3072x768"]) {
				assert.throws(() => normalizeModelSize(policy, size), /constraints/);
			}
		}
	}
});

test("legacy catalog entries are ignored without rewriting the catalog or routing their aliases", () => {
	const legacy = {
		...config,
		providers: [{ id: "old-account", adapter: "ali-wan-images", defaultModel: "old-default" }, ...config.providers],
		models: [{ provider: "qwen", key: "wan" }, { provider: "old-account", key: "custom-key" }, ...config.models],
	};
	const original = structuredClone(legacy);
	const parsed = validateImageConfig(legacy);
	assert.deepEqual(legacy, original);
	assert.deepEqual(parsed.models, config.models);
	assert.deepEqual(parsed.providers, config.providers);
	assert.equal(usageText(parsed), usageText(config));
	for (const key of ["old-default", "custom-key"]) {
		assert.throws(() => parseImageCommand(`/image ${key} cat`, parsed), /retired/);
	}
	assert.equal(parseImageCommand("/image openai cat", parsed).modelKey, "openai");
	assert.throws(() => validateImageConfig({ ...legacy, models: [...legacy.models, { provider: "unknown" }] }));
});

test("retired default disables inference without disabling explicit Codex models", () => {
	const raw = structuredClone(config);
	getProvider(raw, "openai").defaultModel = "wan-pro";
	const parsed = validateImageConfig(raw);
	assert.throws(() => defaultModelKey(parsed.providers), /retired/);
	assert.equal(parseImageCommand("/image openai cat", parsed).modelKey, "openai");
	assert.doesNotMatch(usageText(parsed), /wan-pro/);
});

test("a retired-only catalog does not invent a replacement provider or default", () => {
	const parsed = parseImageConfig(JSON.stringify({ version: 1,
		providers: [{ id: "qwen", adapter: "ali-wan-images", defaultModel: "wan" }],
		models: [{ provider: "qwen", key: "wan" }],
	}));
	assert.deepEqual(parsed.providers, []);
	assert.deepEqual(parsed.models, []);
	assert.doesNotMatch(usageText(parsed), /默认模型：/);
});

test("either GPT Image 2.5 model can be configured as the OpenAI default", () => {
	for (const key of ["openai-sunburst", "openai-flare"]) {
		const next = structuredClone(config);
		next.providers.find((provider) => provider.id === "openai")!.defaultModel = key;
		assert.equal(validateImageConfig(next).providers.find((provider) => provider.id === "openai")!.defaultModel, key);
	}
});

test("dimension boundaries and edit-specific policies", () => {
	const openai = structuredClone(getModel(config, "openai"));
	assert.equal(normalizeModelSize(sizeForTask(openai, "edit"), "1024x1024"), "1024x1024");
	assert.throws(() => normalizeModelSize(openai.size.generate, "1000x1000"), /constraints/);
	assert.throws(() => normalizeModelSize(openai.size.generate, "16x16"), /constraints/);
	assert.throws(() => normalizeModelSize(openai.size.generate, "1024*1024"));
	openai.size.edit = { default: "auto", options: [{ value: "auto", label: "自动" }] };
	assert.throws(() => normalizeModelSize(sizeForTask(openai, "edit"), "1024x1024"));
	assert.equal(normalizeModelSize(sizeForTask(openai, "generate"), "1024X1024"), "1024x1024");
});

test("JSONC permits comments/trailing commas, rejects duplicate properties and syntax without echo", () => {
	const text = JSON.stringify(config).replace('"version":1', '/* version */ "version":1');
	assert.deepEqual(parseImageConfig(text.replace(/}$/, ",}")), config);
	assert.throws(() => parseImageConfig(text.replace('"version":1', '"version":1,"version":1')), /duplicate property/);
	try { parseImageConfig('{"secret":"never-echo-me" INVALID}'); assert.fail(); }
	catch (error) { assert.match((error as Error).message, /line.*column/); assert.doesNotMatch((error as Error).message, /never-echo-me/); }
});

test("schema rejects unknown fields, duplicate models, bad auth/defaults/references/ranges", () => {
	const mutations = [
		(c: any) => { c.apiKey = "never-echo-me"; },
		(c: any) => { c.models.push(getModel(c, "openai")); },
		(c: any) => { getModel(c, "openai").provider = "missing"; },
		(c: any) => { getProvider(c, "openai").defaultModel = "missing"; },
		(c: any) => { getModel(c, getProvider(c, "openai").defaultModel!).enabled = false; },
		(c: any) => { getModel(c, "openai").enabled = "false"; },
		(c: any) => { getProvider(c, "openai").auth.providerId = "other-oauth"; },
		(c: any) => { getModel(c, "openai").quality.default = "missing"; },
		(c: any) => { getModel(c, "openai").size.generate.custom.maxPixels = 1; },
		(c: any) => { getModel(c, "openai").inputImages.mimeTypes = ["image/svg+xml"]; },
		(c: any) => { c.providers[0].auth.type = "api-key"; },
		(c: any) => { c.providers[0].auth.env = "PRIVATE"; },
		(c: any) => { c.providers[0].adapter = "unsupported"; },
		(c: any) => { c.models[0].size.generate.custom.separator = "*"; },
	];
	for (const mutate of mutations) {
		const next = structuredClone(config); mutate(next);
		assert.throws(() => validateImageConfig(next));
	}
});

test("GPT Image 2.6 catalog has independent positioning and supported parameters", () => {
	for (const [key, id, description] of [
		["openai-sunburst-26", "gpt-image-2.6-sunburst", "精细创作与精确编辑"],
		["openai-flare-26", "gpt-image-2.6-flare", "快速生成与日常迭代"],
	]) {
		const model = config.models.find((m) => m.key === key)!;
		assert.ok(model);
		assert.equal(model.id, id);
		assert.equal(model.description, description);
		assert.equal(model.enabled, true);
		assert.deepEqual(model.tasks, ["generate", "edit"]);
		assert.equal(model.prompt.maxChars, 32000);
		assert.equal(model.inputImages.maximum, 16);
		assert.equal(model.inputImages.maxBytes, 15728622);
		assert.equal(model.inputImages.maxDataUrlLength, 20971520);
		assert.deepEqual(model.quality?.options.map((o) => o.value), ["auto", "low", "medium", "high", "xhigh", "max"]);
		assert.equal(model.quality?.default, "auto");
		assert.deepEqual(model.complexity?.options.map((o) => o.value), ["low", "medium", "high"]);
		assert.equal(model.complexity?.default, "high");
		for (const task of model.tasks) {
			const policy = sizeForTask(model, task);
			assert.equal(policy.default, "auto");
			for (const size of ["1024x1024", "1536x1024", "1024x1536", "1536x864", "3840x2160"]) assert.equal(normalizeModelSize(policy, size), size);
			for (const size of ["1000x1000", "16x16", "4096x1024", "3072x3072", "3072x768"]) assert.throws(() => normalizeModelSize(policy, size));
		}
	}
	assert.equal(config.models.find((m) => m.key === "openai-sunburst")!.description, "上代精细生成与编辑");
	assert.equal(config.models.find((m) => m.key === "openai-flare")!.description, "上代快速生成");
	assert.ok(config.models.filter((m) => !m.key.endsWith("-26")).every((m) => m.complexity === undefined));
});

test("optional positioning/complexity schema stays strict and backwards compatible", () => {
	const legacy = structuredClone(config);
	for (const model of legacy.models) { delete model.description; delete model.complexity; }
	assert.doesNotThrow(() => validateImageConfig(legacy));
	for (const description of ["", "  ", "a\nb", "a\rb", "a\tb", "a\u001bb", "a·b", "a•b", "a\u2028b", 42]) {
		const next: any = structuredClone(config);
		getModel(next, "openai").description = description;
		assert.throws(() => validateImageConfig(next), /description/);
	}
	for (const mutate of [
		(c: any) => { getModel(c, "openai-flare-26").complexity.default = "missing"; },
		(c: any) => { getModel(c, "openai-flare-26").complexity.extra = true; },
		(c: any) => { getModel(c, "openai-flare-26").complexity.options.push({ value: "high", label: "Duplicate" }); },
	]) {
		const next = structuredClone(config); mutate(next);
		assert.throws(() => validateImageConfig(next), /complexity/);
	}
	const next = structuredClone(config);
	next.models.find((m) => m.key === "openai")!.enabled = false;
	assert.doesNotThrow(() => validateImageConfig(next)); // Non-default legacy models may be disabled.
});

test("single config file reload A -> B -> invalid -> repaired -> missing", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "pi-images-config-"));
	const file = path.join(dir, "models.jsonc");
	try {
		await writeFile(file, JSON.stringify(config));
		assert.deepEqual(await readImageConfig(file), config);
		const next = structuredClone(config); getModel(next, "openai").id = "future-image"; getModel(next, "openai").name = "Future";
		await writeFile(file, JSON.stringify(next));
		assert.equal(getModel(await readImageConfig(file), "openai").id, "future-image");
		await writeFile(file, "{broken}");
		await assert.rejects(readImageConfig(file), /Fix it, then \/reload/);
		await writeFile(file, JSON.stringify(next));
		assert.deepEqual(await readImageConfig(file), next);
		await rm(file);
		await assert.rejects(readImageConfig(file), /Restore a readable models.jsonc/);
	} finally { await rm(dir, { recursive: true, force: true }); }
});
