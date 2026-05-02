import { FEATURE_COUNT } from './features';

export interface ModelSnapshot {
  weights: number[];
  bias: number;
  trainedCount: number;
  version: number;
}

// Versioned by feature-set: the legacy 12-dim layout (SOL) and the enriched
// 15-dim layout (BTC: adds 15m EMA spread, 15m return, marketProb−0.5).
// Loaders compare against the configured version per bot to reject stale snapshots.
export const MODEL_VERSION = 3;
export const MODEL_VERSION_LEGACY = 2;

function sigmoid(z: number): number {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

/**
 * Online logistic regression trained with mini-batch SGD at init time and
 * single-sample SGD for each subsequent update (when a bet resolves).
 *
 * Prediction: P(UP) = sigmoid(w·x + b)
 * Update rule: w ← w - lr × (ŷ - y) × x − lr·λ·w
 *              b ← b - lr × (ŷ - y)
 */
export class OnlineLogisticModel {
  weights: number[];
  bias: number;
  trainedCount: number;
  readonly featureCount: number;
  readonly version: number;
  readonly learningRate: number;
  readonly l2: number;

  constructor(
    init?: Partial<ModelSnapshot>,
    learningRate = 0.02,
    l2 = 1e-4,
    opts: { featureCount?: number; version?: number } = {},
  ) {
    const fc = init?.weights?.length ?? opts.featureCount ?? FEATURE_COUNT;
    this.featureCount = fc;
    this.version = opts.version ?? MODEL_VERSION;
    this.weights = init?.weights && init.weights.length === fc
      ? [...init.weights]
      : new Array(fc).fill(0);
    this.bias = init?.bias ?? 0;
    this.trainedCount = init?.trainedCount ?? 0;
    this.learningRate = learningRate;
    this.l2 = l2;
  }

  predict(features: number[]): number {
    if (features.length !== this.featureCount) {
      throw new Error(`predict: expected ${this.featureCount} features, got ${features.length}`);
    }
    let z = this.bias;
    for (let i = 0; i < this.featureCount; i++) z += this.weights[i]! * features[i]!;
    return sigmoid(z);
  }

  /**
   * Single-sample SGD step. label ∈ {0, 1}.
   * `sampleWeight` lets class-balanced training up-weight minority-class samples
   * without changing the learning rate globally.
   */
  update(features: number[], label: 0 | 1, lrOverride?: number, sampleWeight = 1): void {
    if (features.length !== this.featureCount) {
      throw new Error(`update: expected ${this.featureCount} features, got ${features.length}`);
    }
    const lr = (lrOverride ?? this.learningRate) * sampleWeight;
    const p = this.predict(features);
    const err = p - label;
    for (let i = 0; i < this.featureCount; i++) {
      const w = this.weights[i]!;
      this.weights[i] = w - lr * (err * features[i]! + this.l2 * w);
    }
    this.bias -= lr * err;
    this.trainedCount++;
  }

  /**
   * Batch training over many samples with shuffling and multiple epochs.
   * Applies class-balancing: each sample gets a weight = (N / 2·Nclass) so
   * minority and majority classes contribute equally to the loss. Prevents the
   * DOWN-bias seen in shadow (model predicted DOWN on 25/28 bets when the live
   * BTC 5m regime was slightly bearish but not that extreme).
   */
  trainBatch(
    samples: Array<{ features: number[]; label: 0 | 1 }>,
    epochs = 20,
    lr?: number,
  ): void {
    if (samples.length === 0) return;
    const n = samples.length;
    let nPos = 0;
    for (const s of samples) if (s.label === 1) nPos++;
    const nNeg = n - nPos;
    const wPos = nPos > 0 ? n / (2 * nPos) : 1;
    const wNeg = nNeg > 0 ? n / (2 * nNeg) : 1;
    const idx = samples.map((_, i) => i);
    for (let epoch = 0; epoch < epochs; epoch++) {
      // Fisher–Yates shuffle for SGD order.
      for (let i = idx.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [idx[i], idx[j]] = [idx[j]!, idx[i]!];
      }
      for (const i of idx) {
        const s = samples[i]!;
        const w = s.label === 1 ? wPos : wNeg;
        this.update(s.features, s.label, lr, w);
      }
    }
  }

  /** Cross-entropy loss over the set; useful for monitoring convergence. */
  loss(samples: Array<{ features: number[]; label: 0 | 1 }>): number {
    if (samples.length === 0) return 0;
    let total = 0;
    for (const s of samples) {
      const p = Math.min(Math.max(this.predict(s.features), 1e-9), 1 - 1e-9);
      total += -(s.label * Math.log(p) + (1 - s.label) * Math.log(1 - p));
    }
    return total / samples.length;
  }

  toSnapshot(): ModelSnapshot {
    return {
      weights: [...this.weights],
      bias: this.bias,
      trainedCount: this.trainedCount,
      version: this.version,
    };
  }

  static fromSnapshot(snap: ModelSnapshot, version?: number): OnlineLogisticModel {
    return new OnlineLogisticModel(snap, undefined, undefined, {
      featureCount: snap.weights.length,
      version: version ?? snap.version,
    });
  }
}
