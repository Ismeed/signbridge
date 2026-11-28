import {
  extractLatestActiveNslSegment,
  extractNslFrameFeatures,
  NSL_FEATURE_DIM,
  NSL_MIN_RAW_FRAMES,
  NSL_SEQUENCE_LENGTH,
  resampleNslSequence,
} from '@/lib/nslFeatures';
import type { TrackingFrame } from '@/lib/neuralVision';
import {
  computeSequenceMotionStats,
  getCachedBundledModel,
  getVisibleModelClasses,
  loadBundledDefaultModel,
  loadTrainedModel,
  NSL_IDLE_CLASS_ID,
  predictSequence,
  type NslPredictionCandidate,
  type NslTrainedModel,
} from '@/lib/nslModel';

export type ClassificationStatus = 'no_model' | 'no_hands' | 'uncertain' | 'recognized';

export interface SignClassificationResult {
  status: ClassificationStatus;
  labelId: string | null;
  labelName: string | null;
  confidence: number;
  margin: number;
  cosineSimilarity: number;
  handCoverage: number;
  candidates: NslPredictionCandidate[];
}

export interface StreamingClassifierTick {
  evaluated: boolean;
  detection: SignClassificationResult | null;
  latest: SignClassificationResult | null;
}

export interface ClassifierThresholds {
  minHandCoverage: number;
  minConfidence: number;
  minMargin: number;
  minCosineSimilarity: number;
  maxZRms: number;
  windowMs: number;
  evalIntervalMs: number;
  consensusCount: number;
  cooldownMs: number;
  gapResetMs: number;
}

const DEFAULT_THRESHOLDS: ClassifierThresholds = {
  minHandCoverage: 0.35,
  minConfidence: 0.48,
  minMargin: 0.14,
  minCosineSimilarity: 0.32,
  maxZRms: 2.8,
  windowMs: 1850,
  evalIntervalMs: 160,
  consensusCount: 2,
  cooldownMs: 2200,
  gapResetMs: 360,
};

interface BufferedFrame {
  timestamp: number;
  hasHands: boolean;
  vector: number[];
}

/**
 * On-device real-time NSL sign classifier operating over normalized 30x145 landmark clips
 * and live sliding-window camera streams with contiguous active-gesture segmentation,
 * gap flushing, chirality invariance, `__idle__` rejection, and temporal consensus debouncing.
 */
export class SignClassifier {
  private model: NslTrainedModel | null;
  private thresholds: ClassifierThresholds;

  private buffer: BufferedFrame[] = [];
  private prevFrame: TrackingFrame | null = null;
  private lastEvalTimestamp: number | null = null;
  private lastHandTimestamp: number | null = null;
  private activeStrokeHandFrames = 0;
  private strokeCompletionEvaluated = false;
  private streakLabelId: string | null = null;
  private streakCount = 0;
  private lastEmittedLabelId: string | null = null;
  private lastEmittedTimestamp: number | null = null;
  private lastResult: SignClassificationResult | null = null;

  constructor(options?: {
    model?: NslTrainedModel | null;
    thresholds?: Partial<ClassifierThresholds>;
  }) {
    this.model = options && 'model' in options ? options.model ?? null : loadTrainedModel();
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(options?.thresholds ?? {}) };
  }

  reloadFromStorage(): NslTrainedModel | null {
    const next = loadTrainedModel() ?? getCachedBundledModel();
    if (this.model !== next) {
      this.model = next;
      this.reset();
    }
    return this.model;
  }

  async ensureModelLoaded(): Promise<NslTrainedModel | null> {
    const local = loadTrainedModel();
    if (local) {
      if (this.model !== local) {
        this.model = local;
        this.reset();
      }
      return local;
    }
    const bundled = await loadBundledDefaultModel();
    if (bundled && !this.model) {
      this.model = bundled;
      this.reset();
    }
    return this.model;
  }

  setModel(model: NslTrainedModel | null): void {
    if (this.model === model) return;
    this.model = model;
    this.reset();
  }

  getModel(): NslTrainedModel | null {
    return this.model;
  }

  isReady(): boolean {
    return this.model !== null && getVisibleModelClasses(this.model).length >= 2;
  }

  reset(): void {
    this.buffer = [];
    this.prevFrame = null;
    this.lastEvalTimestamp = null;
    this.lastHandTimestamp = null;
    this.activeStrokeHandFrames = 0;
    this.strokeCompletionEvaluated = false;
    this.streakLabelId = null;
    this.streakCount = 0;
    this.lastEmittedLabelId = null;
    this.lastEmittedTimestamp = null;
    this.lastResult = null;
  }

  private clearActiveWindow(): void {
    this.buffer = [];
    this.activeStrokeHandFrames = 0;
    this.strokeCompletionEvaluated = false;
    this.streakLabelId = null;
    this.streakCount = 0;
  }

  /** Classifies a single resampled [30 x 145] NSL landmark sequence. */
  classifySequence(sequence: number[][]): SignClassificationResult {
    if (!this.model || getVisibleModelClasses(this.model).length < 2) {
      return {
        status: 'no_model',
        labelId: null,
        labelName: null,
        confidence: 0,
        margin: 0,
        cosineSimilarity: 0,
        handCoverage: 0,
        candidates: [],
      };
    }

    if (
      sequence.length !== NSL_SEQUENCE_LENGTH ||
      sequence[0]?.length !== NSL_FEATURE_DIM
    ) {
      return {
        status: 'uncertain',
        labelId: null,
        labelName: null,
        confidence: 0,
        margin: 0,
        cosineSimilarity: 0,
        handCoverage: 0,
        candidates: [],
      };
    }

    const motion = computeSequenceMotionStats(sequence);
    if (motion.handCoverage < this.thresholds.minHandCoverage) {
      return {
        status: 'no_hands',
        labelId: null,
        labelName: null,
        confidence: 0,
        margin: 0,
        cosineSimilarity: 0,
        handCoverage: motion.handCoverage,
        candidates: [],
      };
    }

    const out = predictSequence(this.model, sequence);
    const topClass = this.model.classes[out.topIndex];

    // Explicitly suppress background/non-signing idle class
    if (!topClass || topClass.id === NSL_IDLE_CLASS_ID) {
      return {
        status: 'uncertain',
        labelId: null,
        labelName: null,
        confidence: Math.round(out.confidence * 1000) / 1000,
        margin: Math.round(out.margin * 1000) / 1000,
        cosineSimilarity: Math.round(out.cosineSimilarity * 1000) / 1000,
        handCoverage: Math.round(motion.handCoverage * 1000) / 1000,
        candidates: out.candidates,
      };
    }

    const passesConfidence = out.confidence >= this.thresholds.minConfidence;
    const passesMargin = out.margin >= this.thresholds.minMargin;
    const passesCosine = out.cosineSimilarity >= this.thresholds.minCosineSimilarity;
    const passesZRange = out.zRms <= this.thresholds.maxZRms;
    const passesStrongMargin =
      out.confidence >= Math.max(0.42, this.thresholds.minConfidence - 0.06) &&
      out.margin >= Math.max(0.24, this.thresholds.minMargin + 0.1) &&
      out.cosineSimilarity >= Math.max(0.26, this.thresholds.minCosineSimilarity - 0.06);

    if (passesZRange && ((passesConfidence && passesMargin && passesCosine) || passesStrongMargin)) {
      return {
        status: 'recognized',
        labelId: topClass.id,
        labelName: topClass.name,
        confidence: Math.round(out.confidence * 1000) / 1000,
        margin: Math.round(out.margin * 1000) / 1000,
        cosineSimilarity: Math.round(out.cosineSimilarity * 1000) / 1000,
        handCoverage: Math.round(motion.handCoverage * 1000) / 1000,
        candidates: out.candidates,
      };
    }

    return {
      status: 'uncertain',
      labelId: null,
      labelName: null,
      confidence: Math.round(out.confidence * 1000) / 1000,
      margin: Math.round(out.margin * 1000) / 1000,
      cosineSimilarity: Math.round(out.cosineSimilarity * 1000) / 1000,
      handCoverage: Math.round(motion.handCoverage * 1000) / 1000,
      candidates: out.candidates,
    };
  }

  /**
   * Streams a live MediaPipe TrackingFrame into the sliding temporal window and emits
   * a debounced sign detection when stability consensus + cooldown criteria are met.
   */
  pushFrame(frame: TrackingFrame): StreamingClassifierTick {
    if (!this.isReady()) {
      return {
        evaluated: false,
        detection: null,
        latest: {
          status: 'no_model',
          labelId: null,
          labelName: null,
          confidence: 0,
          margin: 0,
          cosineSimilarity: 0,
          handCoverage: 0,
          candidates: [],
        },
      };
    }

    if (this.prevFrame && frame.timestamp < this.prevFrame.timestamp) {
      this.reset();
    }

    const features = extractNslFrameFeatures(frame, this.prevFrame);
    this.prevFrame = frame;

    // Detect clean sign boundaries when hands return after a real pause (> gapResetMs)
    if (features.hasHands) {
      if (
        this.lastHandTimestamp !== null &&
        frame.timestamp - this.lastHandTimestamp >= this.thresholds.gapResetMs
      ) {
        this.clearActiveWindow();
      }
      this.lastHandTimestamp = frame.timestamp;
      this.activeStrokeHandFrames += 1;
      this.strokeCompletionEvaluated = false;
    }

    this.buffer.push({
      timestamp: frame.timestamp,
      hasHands: features.hasHands,
      vector: features.vector,
    });

    const cutoff = frame.timestamp - this.thresholds.windowMs;
    while (this.buffer.length > 0 && this.buffer[0].timestamp < cutoff) {
      this.buffer.shift();
    }

    const noHandDuration =
      this.lastHandTimestamp !== null ? frame.timestamp - this.lastHandTimestamp : Infinity;

    // Trigger one crisp evaluation right after hands settle/leave following an active stroke
    const shouldEvaluateStrokeEnd =
      !features.hasHands &&
      !this.strokeCompletionEvaluated &&
      this.activeStrokeHandFrames >= NSL_MIN_RAW_FRAMES &&
      noHandDuration >= 120;

    // Skip repeated evaluations while idle with no hands in view
    if (!features.hasHands && !shouldEvaluateStrokeEnd) {
      if (noHandDuration >= this.thresholds.gapResetMs && this.buffer.length > 0) {
        this.clearActiveWindow();
        this.lastResult = {
          status: 'no_hands',
          labelId: null,
          labelName: null,
          confidence: 0,
          margin: 0,
          cosineSimilarity: 0,
          handCoverage: 0,
          candidates: [],
        };
      }
      return {
        evaluated: false,
        detection: null,
        latest: this.lastResult,
      };
    }

    if (
      !shouldEvaluateStrokeEnd &&
      this.lastEvalTimestamp !== null &&
      frame.timestamp - this.lastEvalTimestamp < this.thresholds.evalIntervalMs
    ) {
      return {
        evaluated: false,
        detection: null,
        latest: this.lastResult,
      };
    }

    if (this.activeStrokeHandFrames < NSL_MIN_RAW_FRAMES || this.buffer.length < NSL_MIN_RAW_FRAMES) {
      return {
        evaluated: false,
        detection: null,
        latest: this.lastResult,
      };
    }

    if (shouldEvaluateStrokeEnd) {
      this.strokeCompletionEvaluated = true;
    }

    this.lastEvalTimestamp = frame.timestamp;
    const activeSegment = extractLatestActiveNslSegment(
      this.buffer.map((entry) => entry.vector),
      NSL_MIN_RAW_FRAMES,
      3
    );
    const resampled = resampleNslSequence(activeSegment, NSL_SEQUENCE_LENGTH);
    const result = this.classifySequence(resampled);
    this.lastResult = result;

    if (result.status !== 'recognized' || !result.labelId) {
      // Allow brief 1-tick dip tolerance only if already in a streak, otherwise reset
      if (this.streakCount > 0 && result.candidates[0]?.id === this.streakLabelId && result.confidence >= 0.38) {
        return { evaluated: true, detection: null, latest: result };
      }
      this.streakLabelId = null;
      this.streakCount = 0;
      return { evaluated: true, detection: null, latest: result };
    }

    if (this.streakLabelId === result.labelId) {
      this.streakCount += 1;
    } else {
      this.streakLabelId = result.labelId;
      this.streakCount = 1;
    }

    // High-certainty stroke-end or strong consensus triggers emit cleanly
    const highCertaintySingle =
      shouldEvaluateStrokeEnd &&
      result.confidence >= 0.72 &&
      result.margin >= 0.3 &&
      result.cosineSimilarity >= 0.42;

    if (this.streakCount < this.thresholds.consensusCount && !highCertaintySingle) {
      return { evaluated: true, detection: null, latest: result };
    }

    const cooldownElapsed =
      this.lastEmittedTimestamp === null ||
      frame.timestamp - this.lastEmittedTimestamp >= this.thresholds.cooldownMs;
    const changedSign = result.labelId !== this.lastEmittedLabelId;

    if (cooldownElapsed || changedSign) {
      this.lastEmittedTimestamp = frame.timestamp;
      this.lastEmittedLabelId = result.labelId;
      // Flush consumed gesture frames so the next back-to-back sign starts cleanly
      this.clearActiveWindow();
      return { evaluated: true, detection: result, latest: result };
    }

    this.streakCount = 0;
    return { evaluated: true, detection: null, latest: result };
  }
}

export const signClassifier = new SignClassifier();
