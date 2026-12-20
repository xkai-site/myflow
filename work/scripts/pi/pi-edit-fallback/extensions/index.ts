import type {
  ExtensionAPI,
  ToolRendererResolver,
  ToolRenderers,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

const RECOVERY_MARKER = "Edit recovery:";

export const EDIT_RECOVERY = `Edit recovery:
1. Re-read the relevant file section.
2. Retry edit with sufficient unique context.
3. If ambiguity remains, only use a contextual unified diff patch if
   the bash tool and Git are both available and permitted for this task.
   Otherwise, stop and explain why you cannot proceed.
4. If using a patch, validate it before applying it.
5. Verify the resulting changes.
6. Do not overwrite the entire file or modify
   unrelated code.

Patch safety: Use standard unified diff, not custom apply_patch format.
Run git apply --check before git apply; apply only on success, otherwise
re-read and re-locate (never force). Preserve unrelated changes; inspect
the target and diff. Stop and explain if the target is unclear.
Use native edit for subsequent edits.`;

// 精确匹配旧会话保存的提示；只在渲染副本中隐藏。
const LEGACY_EDIT_RECOVERY = `Edit recovery:
1. Re-read the relevant file section.
2. Retry edit with sufficient unique context.
3. If ambiguity remains, use the existing bash tool
   to apply a contextual unified diff patch.
4. Validate the patch before applying it.
5. Verify the resulting changes.
6. Do not overwrite the entire file or modify
   unrelated code.

Patch safety: Use standard unified diff, not custom apply_patch format.
Run git apply --check before git apply; apply only on success, otherwise
re-read and re-locate (never force). Preserve unrelated changes; inspect
the target and diff. Stop and explain if the target is unclear.
Use native edit for subsequent edits.`;

// Pi reports "the text" for one replacement and "edits[n]" for a batch.
// Match diagnostic fragments, not the complete message or a particular path.
const DUPLICATE_OCCURRENCES = /\bfound\s+(?:[2-9]|[1-9]\d+)\s+occurrences?\s+of\s+(?:the\s+(?:old\s*)?text\b|old\s*text\b|edits\s*\[\s*\d+\s*\])/i;
const NON_UNIQUE_TEXT = /\b(?:old\s*text|the\s+(?:old\s+)?text)\s+(?:must\s+be\s+unique|is\s+not\s+unique)\b/i;
const MULTIPLE_MATCHES = /\bold\s*text\b\s+match(?:es|ed)?\s+(?:multiple|more\s+than\s+one)\s+(?:locations?|positions?|places?)\b/i;

function diagnosticText(blocks: ToolResultEvent["content"]): string {
  if (blocks.length === 1 && blocks[0].type === "text") return blocks[0].text;

  // A diagnostic can span text blocks, even with images in between.
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") texts.push(block.text);
  }
  return texts.join("\n");
}

function isAmbiguousEditDiagnostic(blocks: ToolResultEvent["content"]): boolean {
  const text = diagnosticText(blocks);
  return DUPLICATE_OCCURRENCES.test(text) || NON_UNIQUE_TEXT.test(text) || MULTIPLE_MATCHES.test(text);
}

export function enhanceEditFailure(event: ToolResultEvent): ToolResultEventResult | undefined {
  // The normal path does not even inspect content or allocate a result.
  if (event.toolName !== "edit" || event.isError !== true) return;

  if (event.content.some((block) => block.type === "text" && block.text.includes(RECOVERY_MARKER))) return;
  if (!isAmbiguousEditDiagnostic(event.content)) return;

  return {
    // Append a separate text block: all original blocks and their metadata stay intact.
    content: [...event.content, { type: "text", text: EDIT_RECOVERY }],
    details: event.details,
    // Pi drops structuredContent on content replacement unless explicitly returned.
    structuredContent: event.structuredContent,
    usage: event.usage,
    isError: true,
  };
}

function isRecoveryBlock(block: ToolResultEvent["content"][number]): boolean {
  return block.type === "text" && (block.text === EDIT_RECOVERY || block.text === LEGACY_EDIT_RECOVERY);
}

// The native edit tool draws its own shell (renderShell: "self") and prints the joined text of
// every text block as one region *outside* that box as soon as it differs from the header preview
// error. Appending the hint therefore spilled it outside the box and repeated the error there.
// Hide only our own block from the renderers so the display stays native; the model still gets it.
export function hideRecoveryHint(renderers: ToolRenderers | undefined): ToolRenderers | undefined {
  const renderResult = renderers?.renderResult;
  if (!renderers || !renderResult) return renderers;
  return {
    ...renderers,
    renderResult(result, options, theme, context) {
      // Only suppress the recovery hint for ambiguous edit errors. Do not alter unrelated output.
      const blocks = result?.content;
      if (!context.isError || !Array.isArray(blocks) || !blocks.some(isRecoveryBlock)) {
        return renderResult(result, options, theme, context);
      }
      const content = blocks.filter((block) => !isRecoveryBlock(block));
      if (!isAmbiguousEditDiagnostic(content)) return renderResult(result, options, theme, context);
      // The underlying result is unchanged: the model and session still receive the full hint.
      return renderResult({ ...result, content }, options, theme, context);
    },
  };
}

export const resolveEditRenderers: ToolRendererResolver = (toolName, next) =>
  toolName === "edit" ? hideRecoveryHint(next()) : next();

export default function piEditFallback(pi: ExtensionAPI): void {
  pi.on("tool_result", enhanceEditFailure);
  pi.registerToolRenderer(resolveEditRenderers);
}
