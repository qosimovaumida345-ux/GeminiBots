import { performance } from 'node:perf_hooks';

export function computeRecommendation(
  modelId,
  modelVersion,
  samples,
  externalNote = 'Mahalliy Gemini Bots coding harness (6 ta toifa bo‘yicha o‘lchangan); ommaviy benchmarklar boshqa harness va budjetda olingan.',
) {
  const count = samples.length;
  const passed = samples.filter((s) => s.passed);
  const passRate = count > 0 ? passed.length / count : 0;
  const sortedLat = [...samples].map((s) => s.latency_ms).sort((a, b) => a - b);
  const medianMs = count > 0 ? sortedLat[Math.floor(count / 2)] : 0;
  const totalCost = samples.reduce((acc, s) => acc + s.cost_usd, 0);
  const costPerSolved = passed.length > 0 ? Number((totalCost / passed.length).toFixed(5)) : null;

  let tier = 'Hujjat bo‘yicha';
  if (count >= 6) {
    if (passRate >= 0.85 && (costPerSolved ?? 1) <= 0.01) tier = 'Arzon';
    if (passRate >= 0.85 && medianMs <= 1800) tier = 'Tez';
    if (passRate >= 0.9) tier = 'Murakkab tuzatish';
  }

  return {
    model_id: modelId,
    model_version: modelVersion,
    eval_date: new Date().toISOString().slice(0, 10),
    sample_count: count,
    pass_rate: Number(passRate.toFixed(3)),
    median_ms: medianMs,
    cost_per_solved_usd: costPerSolved,
    tier,
    external_benchmark_note: externalNote,
  };
}

if (process.argv[1]?.endsWith('harness.mjs')) {
  const t0 = performance.now();
  const sampleRun = computeRecommendation('qwen/qwen2.5-coder-32b-instruct', '2026-11', [
    { task_id: 's1', category: 'small_patch', passed: true, latency_ms: 920, cost_usd: 0.002 },
    { task_id: 's2', category: 'multi_file_fix', passed: true, latency_ms: 1450, cost_usd: 0.005 },
    { task_id: 's3', category: 'repo_nav', passed: true, latency_ms: 680, cost_usd: 0.001 },
    { task_id: 's4', category: 'tool_args', passed: true, latency_ms: 810, cost_usd: 0.002 },
    { task_id: 's5', category: 'test_preservation', passed: true, latency_ms: 1100, cost_usd: 0.003 },
    { task_id: 's6', category: 'error_recovery', passed: true, latency_ms: 1320, cost_usd: 0.004 },
  ]);
  console.log(JSON.stringify({ elapsed_ms: Math.round(performance.now() - t0), report: sampleRun }, null, 2));
}
