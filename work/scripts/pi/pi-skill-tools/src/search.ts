import { wordForms } from "./english.ts";

// 基础词法权重改编自 Matt Riley 的 pi-skill-select（MIT，见 LICENSE）。
export interface SkillEntry {
  name: string;
  description: string;
  path: string;
}

type Keyword = { word: string; forms: string[] };

const stopwords = new Set([
  "the", "a", "an", "and", "or", "for", "to", "of", "in", "on", "with", "my", "me", "i",
  "is", "it", "as", "at", "by", "from", "this", "that", "how", "do", "does", "use", "using",
  "when", "what", "which", "can", "should", "need", "want", "please", "help",
  "one", "another", "before", "after", "into", "you", "we", "have", "several", "would", "could",
]);

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function containsPhrase(field: string, phrase: string): boolean {
  // 英文按词边界匹配，防止短语加分绕过词形判断（import / important）。
  if (/[^a-z0-9 ]/.test(phrase)) return field.includes(phrase);
  return ` ${field} `.includes(` ${phrase} `);
}

function score(skill: SkillEntry, phrase: string, keywords: Keyword[]): number {
  const name = normalize(skill.name);
  const description = normalize(skill.description);
  const nameWords = name.split(" ");
  const descriptionWords = description.split(" ");
  const nameForms = nameWords.flatMap(wordForms);
  const descriptionForms = descriptionWords.flatMap(wordForms);

  let points = name === phrase ? 10 : 0;
  if (phrase.length >= 4) {
    if (containsPhrase(name, phrase)) points += 6;
    else if (containsPhrase(description, phrase)) points += 3;
  }

  let fragments = 0;
  for (const { word, forms } of keywords) {
    let match = 0;
    if (nameWords.includes(word)) match += 3;
    else if (forms.some(form => nameForms.includes(form))) match += 2.5;
    else if (/[^a-z0-9]/.test(word) && name.includes(word)) match += 2;
    else if (forms.some(form => form.length >= 4 && name.includes(form))) fragments++;

    if (descriptionWords.includes(word)) match += 1.5;
    else if (forms.some(form => descriptionForms.includes(form))) match += 1;

    // 每个不同的命中词只奖励一次，避免同一词在名称和描述里重复出现压过多词线索。
    if (match > 0) points += match + 2;
  }
  // 复合名称中的片段（change / changelog）只能辅助排序，不能单独召回。
  return points > 0 ? points + fragments : 0;
}

function byName(a: SkillEntry, b: SkillEntry): number {
  return a.name.localeCompare(b.name);
}

export function searchSkills(skills: readonly SkillEntry[], query = "", limit = 5): SkillEntry[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...skills].sort(byName).slice(0, limit);

  const exact = skills.find(skill => skill.name.toLowerCase() === text);
  if (exact) return [exact];

  const phrase = normalize(text);
  if (!phrase) return [];
  const keywords = [...new Set(phrase.split(" "))]
    .filter(word => word.length >= 2 && !stopwords.has(word))
    .map(word => ({ word, forms: wordForms(word) }));

  return skills
    .map(skill => ({ skill, points: score(skill, phrase, keywords) }))
    .filter(match => match.points > 0)
    .sort((a, b) => b.points - a.points || byName(a.skill, b.skill))
    .slice(0, limit)
    .map(match => match.skill);
}
