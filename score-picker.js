/**
 * Pool selection without an LLM (llmEnabled=false). Pure, no I/O.
 * Unit-tested in test/test-score-picker.js.
 */

/**
 * Rank screened candidates by score and split them into deployable and rejected.
 * @param candidates  screening entries ({ pool, sw, n, ti, mem })
 * @param scoreOf     (entry) => 0..100
 * @param skipReasonOf (entry) => string | null — hard/risk flags
 * @param minScore    lowest score allowed to deploy
 */
export function rankByScore(candidates, { scoreOf, skipReasonOf, minScore }) {
  const ranked = candidates
    .map((entry) => ({ entry, score: Number(scoreOf(entry)) || 0 }))
    .sort((a, b) => b.score - a.score);
  const eligible = [];
  const rejected = [];
  for (const { entry, score } of ranked) {
    const reason = score < minScore
      ? `score ${score.toFixed(1)} below minimum ${minScore}`
      : skipReasonOf(entry);
    if (reason) rejected.push({ entry, score, reason });
    else eligible.push({ entry, score });
  }
  return { eligible, rejected };
}

/**
 * Deploy the best eligible candidate. Moves on to the next one only when a safety
 * check blocked the deploy (nothing was sent). Any other failure stops the cycle:
 * a transaction may have landed, so trying another pool could open two positions.
 */
export async function deployFirstAllowed(eligible, deploy) {
  const blocked = [];
  for (const pick of eligible) {
    const result = await deploy(pick.entry);
    if (result?.blocked) {
      blocked.push({ ...pick, reason: result.reason || "blocked by safety check" });
      continue;
    }
    const failed = !result || result.success === false || result.error;
    return { pick, result, blocked, error: failed ? (result?.error || "deploy failed") : null };
  }
  return { pick: null, result: null, blocked, error: null };
}
