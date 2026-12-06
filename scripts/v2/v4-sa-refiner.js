'use strict';

function xorshift32(seed) {
  let x = (seed >>> 0) || 0x57465634;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

function buildDomainTrainPages(coocDomains, extDomains) {
  const domKeys = Object.keys(coocDomains || {});
  const mergedDomains = {};
  for (const dk of domKeys) {
    mergedDomains[dk] = [
      ...((coocDomains && coocDomains[dk]) || []),
      ...((extDomains && extDomains[dk]) || []),
    ];
  }
  return { mergedDomains };
}

/**
 * Deterministic Simulated Annealing swap/move refiner over an analytical
 * Zipf + real-outline-byte + intra-bucket domain-coherence expected-transfer objective:
 *
 *   E[Transfer] = sum_k (1 - exp(-mu_k * (1 - domBonus * conc_k)))
 *                      * (c0 + slope * W_k + 5.5 * |S_k| + lambdaReq)
 *
 * Where:
 *   - mu_k = sum_{i in S_k} mu_i is the additive Zipf Poisson hit intensity
 *   - W_k  = sum_{i in S_k} w_i  is the exact CFF/glyf outline byte sum
 *   - conc_k = ||bDom_k||_2 / ||bDom_k||_1 in [0, 1] measures domain coherence
 *
 * Every move/swap updates bucket state in O(D) without overfitting small corpora.
 */
function swapRefineClusters(clusters, gw, model, rankLookup, options = {}) {
  const K = clusters.length;
  if (K <= 1) return { clusters, accepted: 0 };

  const {
    lambdaReq = 2400,
    steps = 25000,
    seed = 0x5401,
    minSize = 24,
    maxBytesFactor = 1.35,
    domBonus = 0.30,
    zipfScale = 60,
    rankOffset = 0,
  } = options;

  const items = [];
  const initBucket = [];
  clusters.forEach((cl, k) => {
    for (const cp of cl) {
      items.push(cp);
      initBucket.push(k);
    }
  });
  const N = items.length;
  if (N <= K * 4) return { clusters, accepted: 0 };

  const bIdx = Int32Array.from(initBucket);
  const fallbackW = gw.stats.medianCjkBytes || 250;
  const wArr = Float64Array.from(items.map((cp) => gw.codepointWeights.get(cp) || fallbackW));
  const muArr = Float64Array.from(items.map((cp) => {
    const r = (rankLookup && rankLookup.has(cp) ? rankLookup.get(cp) : 4500) + rankOffset;
    return zipfScale / Math.pow(r + 18, 1.08);
  }));
  const domArr = items.map((cp) => model.domainVecs.get(cp) || null);
  const D = model.numDomains || 1;

  const bW = new Float64Array(K);
  const bMu = new Float64Array(K);
  const bCnt = new Int32Array(K);
  const bDom = Array.from({ length: K }, () => new Float64Array(D));
  const bDomL1 = new Float64Array(K);

  let totalW = 0;
  for (let i = 0; i < N; i++) {
    const k = bIdx[i];
    bW[k] += wArr[i];
    totalW += wArr[i];
    bMu[k] += muArr[i];
    bCnt[k]++;
    const dv = domArr[i];
    if (dv) {
      for (let d = 0; d < D; d++) {
        bDom[k][d] += dv[d];
        bDomL1[k] += dv[d];
      }
    }
  }

  const c0 = gw.woff2Model.fixedChunkOverheadBytes;
  const slope = gw.woff2Model.bytesPerWeightUnit;
  const hardCapW = (totalW / K) * maxBytesFactor;

  const evalB = (k) => {
    if (bCnt[k] === 0) return 0;
    let dSq = 0;
    const dv = bDom[k];
    for (let d = 0; d < D; d++) dSq += dv[d] * dv[d];
    const conc = bDomL1[k] > 1e-6 ? Math.sqrt(dSq) / bDomL1[k] : 0;
    const pHit = 1 - Math.exp(-bMu[k] * (1 - domBonus * conc));
    return pHit * (c0 + slope * bW[k] + 5.5 * bCnt[k] + lambdaReq);
  };

  const bScore = Float64Array.from({ length: K }, (_, k) => evalB(k));
  const toggle = (k, i, s) => {
    bW[k] += s * wArr[i];
    bMu[k] += s * muArr[i];
    bCnt[k] += s;
    const dv = domArr[i];
    if (dv) {
      for (let d = 0; d < D; d++) {
        bDom[k][d] += s * dv[d];
        bDomL1[k] += s * dv[d];
      }
    }
  };

  const rng = xorshift32(seed);
  const effMin = Math.min(minSize, Math.max(8, Math.floor(N / (K * 2))));
  let accepted = 0;

  for (let st = 0; st < steps; st++) {
    const temp = st < steps * 0.7 ? 70 * Math.pow(1 - st / (steps * 0.7), 2) : 0;
    if ((st & 1) === 0) {
      const i = Math.floor(rng() * N);
      const kA = bIdx[i];
      if (bCnt[kA] <= effMin) continue;
      const kB = Math.floor(rng() * K);
      if (kA === kB || bW[kB] + wArr[i] > hardCapW) continue;
      const prev = bScore[kA] + bScore[kB];
      toggle(kA, i, -1);
      toggle(kB, i, 1);
      const nA = evalB(kA);
      const nB = evalB(kB);
      const delta = (nA + nB) - prev;
      if (delta < -1e-6 || (temp > 0 && rng() < Math.exp(-delta / temp))) {
        bIdx[i] = kB;
        bScore[kA] = nA;
        bScore[kB] = nB;
        accepted++;
      } else {
        toggle(kB, i, -1);
        toggle(kA, i, 1);
      }
    } else {
      const i = Math.floor(rng() * N);
      const j = Math.floor(rng() * N);
      const kA = bIdx[i];
      const kB = bIdx[j];
      if (kA === kB) continue;
      if (bW[kA] - wArr[i] + wArr[j] > hardCapW || bW[kB] - wArr[j] + wArr[i] > hardCapW) continue;
      const prev = bScore[kA] + bScore[kB];
      toggle(kA, i, -1);
      toggle(kA, j, 1);
      toggle(kB, j, -1);
      toggle(kB, i, 1);
      const nA = evalB(kA);
      const nB = evalB(kB);
      const delta = (nA + nB) - prev;
      if (delta < -1e-6 || (temp > 0 && rng() < Math.exp(-delta / temp))) {
        bIdx[i] = kB;
        bIdx[j] = kA;
        bScore[kA] = nA;
        bScore[kB] = nB;
        accepted++;
      } else {
        toggle(kA, j, -1);
        toggle(kA, i, 1);
        toggle(kB, i, -1);
        toggle(kB, j, 1);
      }
    }
  }

  const refined = Array.from({ length: K }, () => []);
  for (let i = 0; i < N; i++) refined[bIdx[i]].push(items[i]);
  return {
    clusters: refined.filter((c) => c.length > 0).map((c) => c.sort((a, b) => a - b)),
    accepted,
  };
}

module.exports = {
  xorshift32,
  buildDomainTrainPages,
  swapRefineClusters,
};
