// 生成可直接比较的词形，不对无关词做固定长度的前缀归并。
// 输入是已转为小写的单词；非英文、版本号和短标识符保留原样。
export function wordForms(word: string): string[] {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return [word];

  if (word.length > 4 && (word.endsWith("ies") || word.endsWith("ied"))) {
    return [word.slice(0, -3) + "y"];
  }
  // caches → cache、watches → watch，单看结尾无法判定该去掉 s 还是 es。
  if (/(?:ch|sh|ss|x|z|us|as)es$/.test(word)) return [word.slice(0, -1), word.slice(0, -2)];
  if (word.endsWith("s") && !/(ss|us)$/.test(word) && !(word.length > 4 && word.endsWith("is"))) {
    word = word.slice(0, -1);
  }

  if (word.endsWith("ing") || (word.endsWith("ed") && !word.endsWith("eed"))) {
    const base = word.slice(0, word.endsWith("ing") ? -3 : -2);
    if (base.length >= 3 && /[aeiouy]/.test(base)) {
      if (/([bdgmnprt])\1$/.test(base)) return [base.slice(0, -1)];
      // 只对动词变形尝试补回不发音的 e（routing → route），不截短所有以 e 结尾的词。
      return [base, base + "e"];
    }
  }

  // Skill 描述常用动作名词，查询常用动词。先处理更具体的后缀。
  if (word.endsWith("ification")) return [word.slice(0, -7) + "y"];
  if (word.endsWith("ization")) return [word.slice(0, -5) + "e"];
  if (word.length >= 8 && word.endsWith("ation")) {
    const base = word.slice(0, -5);
    // migrate / configure / install 的名词都以 -ation 结尾，不将三者统一截成短前缀。
    return base.length >= 4 ? [base + "ate", base + "e", base] : [base + "ate"];
  }
  if (word.length >= 9 && word.endsWith("ment")) return [word.slice(0, -4)];
  if (word.length >= 8 && word.endsWith("ssion")) return [word.slice(0, -3)];
  if (word.length >= 8 && word.endsWith("rsion")) return [word.slice(0, -4) + "t"];
  return [word];
}
