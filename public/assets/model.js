import { THINKING_LEVELS } from "./constants.js";

export function supportedThinkingLevels(model) {
  if (!model?.reasoning) return ["off"];
  const map = model.thinkingLevelMap || {};
  return THINKING_LEVELS.filter((level) => {
    if (["xhigh", "max"].includes(level)) return map[level] !== undefined && map[level] !== null;
    return map[level] !== null;
  });
}

export function selectedThinkingLevel(model, currentLevel) {
  const levels = supportedThinkingLevels(model);
  if (levels.includes(currentLevel)) return currentLevel;
  const currentIndex = THINKING_LEVELS.indexOf(currentLevel);
  const higher = levels.find((level) => THINKING_LEVELS.indexOf(level) >= currentIndex);
  if (higher) return higher;
  const lower = levels.filter((level) => THINKING_LEVELS.indexOf(level) < currentIndex);
  return lower[lower.length - 1] || levels[0] || "off";
}

export function modelSettingsKey(model) {
  return `${model.provider || ""}\u0000${model.id || ""}`;
}

export function scopedPickerModels(models, scopedModels) {
  const available = new Map(models.map((model) => [modelSettingsKey(model), model]));
  return scopedModels.map((scoped) => available.get(modelSettingsKey(scoped))).filter(Boolean);
}

// Pi CLI's /model order: current, default, then by provider.
export function sortedPickerModels(models, currentModel, defaultModel) {
  const currentKey = modelSettingsKey(currentModel || {});
  const defaultKey = modelSettingsKey(defaultModel || {});
  const rank = (key) => key === currentKey ? 0 : key === defaultKey ? 1 : 2;
  return [...models].sort((a, b) => rank(modelSettingsKey(a)) - rank(modelSettingsKey(b))
    || String(a.provider || "").localeCompare(String(b.provider || "")));
}

// Prefer contiguous matches, then the fewest skipped characters. Keep Pi's order for ties.
function searchGaps(text, word) {
  if (text.includes(word)) return 0;
  let position = 0;
  let gaps = 0;
  for (const char of word) {
    const next = text.indexOf(char, position);
    if (next < 0) return Infinity;
    if (position) gaps += next - position;
    position = next + char.length;
  }
  return gaps;
}

export function matchingPickerModels(models, search, defaultModel) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return models;
  const defaultKey = modelSettingsKey(defaultModel || {});
  const matches = [];
  for (const model of models) {
    const reference = `${model.provider}/${model.id}`.toLowerCase();
    const text = `${reference} ${model.name || ""}`.toLowerCase();
    const isDefault = modelSettingsKey(model) === defaultKey;
    // A provider can also be part of a proxy's model ID.
    let score = words.length === 1 && words[0] === reference ? -1 : 0;
    for (const word of words) {
      if (isDefault && "default".startsWith(word)) continue;
      score += searchGaps(text, word);
    }
    if (Number.isFinite(score)) matches.push({ model, score });
  }
  return matches.sort((a, b) => a.score - b.score).map(({ model }) => model);
}
