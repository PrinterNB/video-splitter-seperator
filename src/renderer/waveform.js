/**
 * Incremental peak accumulator for raw s16le PCM (mono, 8kHz) audio chunks.
 * Buckets are 10ms (80 samples); stores min/max per bucket as Float32Array (-1..1).
 */
class WaveformPeaks {
  constructor(durationSec) {
    this.sampleRate = 8000;
    this.samplesPerBucket = 80; // 10ms
    this.totalSamples = Math.ceil(durationSec * this.sampleRate) + this.samplesPerBucket;
    this.totalBuckets = Math.ceil(this.totalSamples / this.samplesPerBucket);
    this.min = new Float32Array(this.totalBuckets).fill(Infinity);
    this.max = new Float32Array(this.totalBuckets).fill(-Infinity);
    this.writeSample = 0; // absolute sample index of next incoming sample
    this.lastFlushedBucket = 0;
  }

  /** @param {Int16Array|ArrayBuffer} data */
  push(data, byteOffset = 0) {
    const samples = data instanceof Int16Array ? data : new Int16Array(data, byteOffset);
    let idx = this.writeSample;
    for (let i = 0; i < samples.length; i++, idx++) {
      const bucket = (idx / this.samplesPerBucket) | 0;
      if (bucket >= this.totalBuckets) break;
      const v = samples[i] / 32768;
      if (v < this.min[bucket]) this.min[bucket] = v;
      if (v > this.max[bucket]) this.max[bucket] = v;
    }
    this.writeSample = idx;
  }

  /** Flush any partially-filled trailing bucket so it's drawable. */
  finalize() {
    // fill silence into buckets we never touched
    for (let b = 0; b < this.totalBuckets; b++) {
      if (this.min[b] === Infinity) { this.min[b] = 0; this.max[b] = 0; }
    }
  }

  get ready() {
    return this.writeSample >= this.totalSamples - this.samplesPerBucket;
  }

  /**
   * Aggregate peaks for a pixel column covering [t0, t1) seconds.
   * Returns {min, max} in -1..1, or null if the range has no data.
   */
  columnPeaks(t0, t1) {
    const b0 = Math.max(0, Math.floor(t0 * this.sampleRate / this.samplesPerBucket));
    const b1 = Math.min(this.totalBuckets, Math.max(b0 + 1, Math.ceil(t1 * this.sampleRate / this.samplesPerBucket)));
    let mn = Infinity, mx = -Infinity;
    for (let b = b0; b < b1; b++) {
      if (this.min[b] < mn) mn = this.min[b];
      if (this.max[b] > mx) mx = this.max[b];
    }
    if (mn === Infinity) return null;
    return { min: mn, max: mx };
  }
}