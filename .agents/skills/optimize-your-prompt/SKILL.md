---
name: optimize-your-prompt
disable-model-invocation: true
description: Use when the user asks to review, simplify, or improve an agent prompt. Preserve the original intent, constraints, and authorization boundaries. Review the prompt rather than executing it.
---

# Prompt Optimization

## Core Goal
在保留用户意图、必要约束及授权边界的前提下，提升 Agent 准确理解和执行任务的能力。

## Design Principles
- **First Principles**：从任务目标出发，结合相关输入、预期输出与约束，判断指令的必要性与合理性。仅补充任务本身隐含的必要条件，避免引入额外需求。
- **Agent Usability**：使用清晰自然的表达，降低理解与执行成本。保留 Agent 根据实际上下文选择方案和调整执行路径的自主性。
- **KISS**：以最少的必要指令实现可靠引导。优先删除冗余、合并重复，避免引入不必要的规则、步骤与抽象。
- **Verifiability**：根据任务性质，使关键结果具有可独立验证的依据。必要时明确应拒绝的错误结果，避免将局部验证通过等同于任务目标达成。

## Working Approach
- **Review First**：先判断原始 Prompt 是否存在影响理解或执行的问题，仅做具有实质价值的修改。已满足设计原则时保留原文。
- **Context & Ambiguity**：利用相关上下文理解意图，区分已确认的决策与候选建议。仅当歧义实质影响任务结果且无法合理判断时，请求澄清。
