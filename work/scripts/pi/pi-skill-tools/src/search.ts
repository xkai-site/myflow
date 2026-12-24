import { wordForms } from "./english.ts";

// 基础词法权重改编自 Matt Riley 的 pi-skill-select（MIT，见 LICENSE）。
export interface SkillEntry {
  name: string;
  description: string;
  path: string;
}

type Keyword = { word: string; forms: string[]; literal?: RegExp };

const stopwords = new Set([
  "the", "a", "an", "and", "or", "for", "to", "of", "in", "on", "with", "my", "me", "i",
  "is", "it", "as", "at", "by", "from", "this", "that", "how", "do", "does", "use", "using",
  "when", "what", "which", "can", "should", "need", "want", "please", "help",
  "one", "another", "before", "after", "into", "you", "we", "have", "several", "would", "could",
]);

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function literalMatcher(text: string): RegExp {
  // normalize 已去掉正则元字符。汉字也构成英文段的边界，但不能截断连续英文。
  const left = /^[a-z0-9]/.test(text) ? "(?:^|[ \\p{Script=Han}])" : "";
  const right = /[a-z0-9]$/.test(text) ? "(?:$|[ \\p{Script=Han}])" : "";
  return new RegExp(left + text + right, "u");
}

function score(skill: SkillEntry, phrase: string, phraseMatcher: RegExp | undefined, keywords: Keyword[]): number {
  const name = normalize(skill.name);
  const description = normalize(skill.description);
  const nameWords = name.split(" ");
  const descriptionWords = description.split(" ");
  const nameForms = nameWords.flatMap(wordForms);
  const descriptionForms = descriptionWords.flatMap(wordForms);

  let points = name === phrase ? 10 : 0;
  if (phraseMatcher?.test(name)) points += 6;
  else if (phraseMatcher?.test(description)) points += 3;

  let fragments = 0;
  for (const { word, forms, literal } of keywords) {
    let match = 0;
    if (nameWords.includes(word)) match += 3;
    else if (forms.some(form => nameForms.includes(form))) match += 2.5;
    else if (literal?.test(name)) match += 2;
    else if (forms.some(form => form.length >= 4 && name.includes(form))) fragments++;

    if (descriptionWords.includes(word)) match += 1.5;
    else if (forms.some(form => descriptionForms.includes(form))) match += 1;
    // 两三个汉字常嵌在连续描述中，无法靠完整词或短语加分召回。
    else if (/^\p{Script=Han}{2,3}$/u.test(word) && description.includes(word)) match += 0.5;

    // 每个不同的命中词只奖励一次，避免同一词在名称和描述里重复出现压过多词线索。
    if (match > 0) points += match + 2;
  }
  // 复合名称中的片段（change / changelog）只能辅助排序，不能单独召回。
  return points > 0 ? points + fragments : 0;
}

function byName(a: SkillEntry, b: SkillEntry): number {
  return a.name.localeCompare(b.name);
}

export const DEFAULT_LIMIT = 5;

export function searchSkills(skills: readonly SkillEntry[], query = "", limit = DEFAULT_LIMIT): SkillEntry[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...skills].sort(byName).slice(0, limit);

  const exact = skills.find(skill => skill.name.toLowerCase() === text);
  if (exact) return [exact];

  const phrase = normalize(text);
  if (!phrase) return [];
  const phraseMatcher = /.{4}/u.test(phrase) ? literalMatcher(phrase) : undefined;
  const keywords = [...new Set(phrase.split(" "))]
    .filter(word => /.{2}/u.test(word) && !stopwords.has(word))
    .map(word => ({ word, forms: wordForms(word), literal: /[^a-z0-9]/.test(word) ? literalMatcher(word) : undefined }));

  return skills
    .map(skill => ({ skill, points: score(skill, phrase, phraseMatcher, keywords) }))
    .filter(match => match.points > 0)
    .sort((a, b) => b.points - a.points || byName(a.skill, b.skill))
    .slice(0, limit)
    .map(match => match.skill);
}
