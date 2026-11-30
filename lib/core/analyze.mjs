// dsnovel/lib/core/analyze.mjs
// 对外稳定入口（内部实现见 rules.mjs）。测试与 CLI 都从这里 import。
export {
  analyze,
  analyze as default,
  stats,
  mergeSpans,
  spanScore,
  DEFAULT_WEIGHTS,
  CATEGORY_WEIGHT,
  SEVERITY,
  ruleLexicon,
  ruleLongSentence,
  ruleRepeatedOpener,
  ruleNegationPattern,
  ruleDashes,
  ruleEllipsis,
  ruleParallelTriple,
  ruleGoldenEnding,
  ruleDirectEmotion,
  ruleStiffDialogue,
  ruleTranslationese,
} from './rules.mjs';
