'use client';

/**
 * SignBridge AI - High-Performance Neural Vision Tracking Engine
 * Powered by Google MediaPipe Tasks Vision (Pose & Hand Landmarkers)
 * Runs 100% locally on WebGL GPU / WASM (Zero latency, 100% Privacy)
 *
 * Includes One-Euro adaptive landmark smoothing, temporally consistent hand-identity
 * tracking, short motion-blur dropout persistence, and adaptive inference pacing.
 */

export interface NormalizedPoint {
  x: number; // 0 to 1
  y: number; // 0 to 1
  z?: number;
  visibility?: number;
}

export interface TrackingFrame {
  timestamp: number;
  faceBox: { x: number; y: number; width: number; height: number } | null;
  faceLandmarks: NormalizedPoint[];
  headTiltAngle: number;
  poseLandmarks: NormalizedPoint[];
  leftHandLandmarks: NormalizedPoint[] | null;
  rightHandLandmarks: NormalizedPoint[] | null;
  isPersonTracked: boolean;
  isSigningActive: boolean;
  confidence: number;
  fps: number;
  trackerReady?: boolean;
  isNewVideoFrame?: boolean;
  delegate?: 'GPU' | 'CPU';
}

// MediaPipe connections for standard 21-point hand skeleton
export const HAND_CONNECTIONS: [number, number][] = [
  // Thumb
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 4],
  // Index
  [0, 5],
  [5, 6],
  [6, 7],
  [7, 8],
  // Middle
  [9, 10],
  [10, 11],
  [11, 12],
  // Ring
  [13, 14],
  [14, 15],
  [15, 16],
  // Pinky
  [0, 17],
  [17, 18],
  [18, 19],
  [19, 20],
  // Palm Knuckles cross-connections
  [5, 9],
  [9, 13],
  [13, 17],
];

// MediaPipe Pose connections for Upper Body & Face
export const UPPER_BODY_CONNECTIONS: [number, number][] = [
  // Shoulders
  [11, 12],
  // Left arm
  [11, 13],
  [13, 15],
  // Right arm
  [12, 14],
  [14, 16],
  // Torso side bars
  [11, 23],
  [12, 24],
  [23, 24],
];

const LOCAL_WASM_PATH = '/mediapipe/wasm';
const CDN_WASM_PATH = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.0/wasm';

const HAND_HOLD_MS = 140;
const POSE_HOLD_MS = 220;
const HAND_CONTINUITY_MS = 280;

/**
 * Adaptive 1D One-Euro filter (Casiez et al.):
 * Suppresses high-frequency webcam/landmark jitter while staying responsive during fast strokes.
 */
class OneEuro1D {
  private prevX = 0;
  private prevDx = 0;
  private initialized = false;

  reset(): void {
    this.initialized = false;
    this.prevX = 0;
    this.prevDx = 0;
  }

  private alpha(cutoff: number, dtSec: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dtSec);
  }

  filter(x: number, dtSec: number, minCutoff: number, beta: number, dCutoff = 1.0): number {
    if (!this.initialized || dtSec <= 0 || dtSec > 0.35) {
      this.prevX = x;
      this.prevDx = 0;
      this.initialized = true;
      return x;
    }

    const dx = (x - this.prevX) / dtSec;
    const aD = this.alpha(dCutoff, dtSec);
    const edx = aD * dx + (1 - aD) * this.prevDx;
    const cutoff = minCutoff + beta * Math.abs(edx);
    const aX = this.alpha(cutoff, dtSec);
    const filtered = aX * x + (1 - aX) * this.prevX;

    this.prevX = filtered;
    this.prevDx = edx;
    return filtered;
  }
}

class LandmarkArraySmoother {
  private filtersX: OneEuro1D[] = [];
  private filtersY: OneEuro1D[] = [];
  private filtersZ: OneEuro1D[] = [];
  private lastTimestamp = -1;

  constructor(
    private readonly minCutoff: number,
    private readonly beta: number
  ) {}

  reset(): void {
    this.lastTimestamp = -1;
    for (let i = 0; i < this.filtersX.length; i++) {
      this.filtersX[i].reset();
      this.filtersY[i].reset();
      this.filtersZ[i].reset();
    }
  }

  smooth(points: NormalizedPoint[], timestampMs: number): NormalizedPoint[] {
    if (points.length === 0) {
      this.reset();
      return [];
    }

    const dtSec =
      this.lastTimestamp >= 0 ? (timestampMs - this.lastTimestamp) / 1000 : 1 / 30;
    this.lastTimestamp = timestampMs;

    if (this.filtersX.length !== points.length) {
      this.filtersX = Array.from({ length: points.length }, () => new OneEuro1D());
      this.filtersY = Array.from({ length: points.length }, () => new OneEuro1D());
      this.filtersZ = Array.from({ length: points.length }, () => new OneEuro1D());
    }

    const out = new Array<NormalizedPoint>(points.length);
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        out[i] = p;
        continue;
      }
      const fx = this.filtersX[i].filter(p.x, dtSec, this.minCutoff, this.beta);
      const fy = this.filtersY[i].filter(p.y, dtSec, this.minCutoff, this.beta);
      const fz =
        typeof p.z === 'number' && Number.isFinite(p.z)
          ? this.filtersZ[i].filter(p.z, dtSec, this.minCutoff, this.beta)
          : p.z;
      out[i] = {
        x: fx,
        y: fy,
        z: fz,
        visibility: p.visibility,
      };
    }

    return out;
  }
}

function buildFaceSummary(poseLandmarks: NormalizedPoint[]): {
  faceLandmarks: NormalizedPoint[];
  faceBox: { x: number; y: number; width: number; height: number } | null;
  headTiltAngle: number;
} {
  const facePoints = poseLandmarks.slice(0, 11);
  if (facePoints.length === 0) {
    return { faceLandmarks: [], faceBox: null, headTiltAngle: 0 };
  }

  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  let validCount = 0;

  for (const p of facePoints) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if ((p.visibility ?? 1) < 0.2) continue;
    validCount += 1;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  if (validCount < 2) {
    return { faceLandmarks: facePoints, faceBox: null, headTiltAngle: 0 };
  }

  const width = Math.max(0.12, (maxX - minX) * 1.55);
  const height = Math.max(0.16, (maxY - minY) * 1.7);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  const faceBox = {
    x: Math.max(0, centerX - width / 2),
    y: Math.max(0, centerY - height / 2),
    width: Math.min(1, width),
    height: Math.min(1, height),
  };

  let headTiltAngle = 0;
  const leftEar = poseLandmarks[7];
  const rightEar = poseLandmarks[8];
  if (leftEar && rightEar && Number.isFinite(leftEar.x) && Number.isFinite(rightEar.x)) {
    const dy = rightEar.y - leftEar.y;
    const dx = rightEar.x - leftEar.x;
    headTiltAngle = Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
  }

  return { faceLandmarks: facePoints, faceBox, headTiltAngle };
}

class NeuralVisionService {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private poseLandmarker: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private handLandmarker: any = null;
  private initPromise: Promise<boolean> | null = null;
  private isLoaded = false;
  private activeDelegate: 'GPU' | 'CPU' = 'GPU';

  // Tracking FPS & adaptive main-thread pacing
  private processedFrameCount = 0;
  private currentTrackingFps = 0;
  private fpsWindowStart = 0;
  private lastVideoTime = -1;
  private lastInferenceTimestamp = 0;
  private lastInferenceWallMs = 0;
  private emaInferenceMs = 16;
  private lastPoseRunMs = 0;
  private lastProcessedFrame: TrackingFrame | null = null;

  // Adaptive smoothers & temporal continuity state
  private poseSmoother = new LandmarkArraySmoother(1.6, 0.04);
  private leftHandSmoother = new LandmarkArraySmoother(2.4, 0.09);
  private rightHandSmoother = new LandmarkArraySmoother(2.4, 0.09);

  private lastPoseLandmarks: NormalizedPoint[] = [];
  private lastPoseSeenMs = -Infinity;
  private lastLeftHand: NormalizedPoint[] | null = null;
  private lastLeftSeenMs = -Infinity;
  private lastRightHand: NormalizedPoint[] | null = null;
  private lastRightSeenMs = -Infinity;

  public resetTracking(): void {
    this.processedFrameCount = 0;
    this.currentTrackingFps = 0;
    this.fpsWindowStart = 0;
    this.lastVideoTime = -1;
    this.lastInferenceWallMs = 0;
    this.lastPoseRunMs = 0;
    this.lastProcessedFrame = null;

    this.poseSmoother.reset();
    this.leftHandSmoother.reset();
    this.rightHandSmoother.reset();

    this.lastPoseLandmarks = [];
    this.lastPoseSeenMs = -Infinity;
    this.lastLeftHand = null;
    this.lastLeftSeenMs = -Infinity;
    this.lastRightHand = null;
    this.lastRightSeenMs = -Infinity;
  }

  public async init(): Promise<boolean> {
    if (this.isLoaded) return true;
    if (this.initPromise) return this.initPromise;
    if (typeof window === 'undefined') return false;

    this.initPromise = (async () => {
      try {
        const { FilesetResolver, PoseLandmarker, HandLandmarker } = await import(
          '@mediapipe/tasks-vision'
        );

        // Local public/mediapipe/wasm bundles the SIMD WASM binary; non-SIMD browsers fall back to CDN.
        const simdSupported =
          typeof FilesetResolver.isSimdSupported === 'function'
            ? await FilesetResolver.isSimdSupported().catch(() => true)
            : true;

        const wasmCandidates = simdSupported
          ? [LOCAL_WASM_PATH, CDN_WASM_PATH]
          : [CDN_WASM_PATH];

        const hasHardwareWebGL = (): boolean => {
          try {
            const canvas = document.createElement('canvas');
            const gl =
              canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true }) ??
              canvas.getContext('webgl', { failIfMajorPerformanceCaveat: true });
            if (!gl) return false;
            const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
            const renderer = String(
              debugInfo
                ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
                : gl.getParameter(gl.RENDERER)
            );
            const loseExt = gl.getExtension('WEBGL_lose_context');
            loseExt?.loseContext();
            if (/swiftshader|llvmpipe|lavapipe|software|basic render/i.test(renderer)) {
              return false;
            }
            return true;
          } catch {
            return false;
          }
        };

        const preferredDelegates: Array<'GPU' | 'CPU'> = hasHardwareWebGL()
          ? ['GPU', 'CPU']
          : ['CPU'];

        const createLandmarkerWithFallback = async <T>(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          createFn: (vision: any, opts: Record<string, unknown>) => Promise<T>,
          localModelPath: string,
          cdnModelPath: string,
          extraOptions: Record<string, unknown>
        ): Promise<{ instance: T; delegate: 'GPU' | 'CPU' }> => {
          let lastError: unknown = null;

          for (const wasmBase of wasmCandidates) {
            let vision;
            try {
              vision = await FilesetResolver.forVisionTasks(wasmBase);
            } catch (err) {
              lastError = err;
              continue;
            }

            const modelPaths = [localModelPath, cdnModelPath];

            for (const modelPath of modelPaths) {
              for (const delegate of preferredDelegates) {
                try {
                  const instance = await createFn(vision, {
                    baseOptions: { modelAssetPath: modelPath, delegate },
                    runningMode: 'VIDEO',
                    ...extraOptions,
                  });
                  return { instance, delegate };
                } catch (err) {
                  lastError = err;
                }
              }
            }
          }

          throw lastError ?? new Error('Unable to initialize MediaPipe vision task.');
        };

        const poseCreated = await createLandmarkerWithFallback(
          (vision, opts) => PoseLandmarker.createFromOptions(vision, opts),
          '/mediapipe/models/pose_landmarker_lite.task',
          'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
          {
            numPoses: 1,
            minPoseDetectionConfidence: 0.35,
            minPosePresenceConfidence: 0.35,
            minTrackingConfidence: 0.3,
          }
        );

        const handCreated = await createLandmarkerWithFallback(
          (vision, opts) => HandLandmarker.createFromOptions(vision, opts),
          '/mediapipe/models/hand_landmarker.task',
          'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
          {
            numHands: 2,
            minHandDetectionConfidence: 0.35,
            minHandPresenceConfidence: 0.3,
            minTrackingConfidence: 0.28,
          }
        );

        this.poseLandmarker = poseCreated.instance;
        this.handLandmarker = handCreated.instance;
        this.activeDelegate =
          poseCreated.delegate === 'GPU' && handCreated.delegate === 'GPU' ? 'GPU' : 'CPU';
        this.isLoaded = true;
        return true;
      } catch (error) {
        console.error('Neural Vision initialization error:', error);
        return false;
      } finally {
        if (!this.isLoaded) {
          this.initPromise = null;
        }
      }
    })();

    return this.initPromise;
  }

  public isReady(): boolean {
    return this.isLoaded && (this.poseLandmarker !== null || this.handLandmarker !== null);
  }

  private getHandednessPrior(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handResult: any,
    idx: number,
    handPoints: NormalizedPoint[]
  ): { side: 'left' | 'right'; confidence: number } {
    // MediaPipe HandLandmarker assumes selfie-mirrored input; on raw unmirrored <video>,
    // category 'Right' corresponds to the subject's anatomical left hand (pose[15]).
    const entry = handResult?.handedness?.[idx]?.[0] ?? handResult?.handednesses?.[idx]?.[0];
    const rawCat: string | undefined = entry?.categoryName;
    const score = typeof entry?.score === 'number' ? entry.score : 0.65;

    if (rawCat === 'Right') {
      return { side: 'left', confidence: score };
    }
    if (rawCat === 'Left') {
      return { side: 'right', confidence: score };
    }
    return {
      side: (handPoints[0]?.x ?? 0.5) >= 0.5 ? 'left' : 'right',
      confidence: 0.55,
    };
  }

  private computeSideAssignmentCost(
    side: 'left' | 'right',
    handPoints: NormalizedPoint[],
    prior: { side: 'left' | 'right'; confidence: number },
    poseLandmarks: NormalizedPoint[],
    timestampMs: number
  ): number {
    const wrist = handPoints[0];
    if (!wrist || !Number.isFinite(wrist.x) || !Number.isFinite(wrist.y)) {
      return prior.side === side ? 0 : 1;
    }

    let cost = 0;

    // 1. Temporal wrist continuity (strongest protection against mid-sign left/right flips)
    const prevHand = side === 'left' ? this.lastLeftHand : this.lastRightHand;
    const prevSeenMs = side === 'left' ? this.lastLeftSeenMs : this.lastRightSeenMs;
    const prevAge = timestampMs - prevSeenMs;
    if (prevHand?.[0] && prevAge >= 0 && prevAge <= HAND_CONTINUITY_MS) {
      const decay = 1 - prevAge / (HAND_CONTINUITY_MS * 1.4);
      const temporalDist = Math.hypot(wrist.x - prevHand[0].x, wrist.y - prevHand[0].y);
      cost += temporalDist * 1.8 * decay;
    } else {
      // Mild penalty for jumping to an inactive side when the other side is freshly tracked
      cost += 0.14;
    }

    // 2. Anatomical pose wrist proximity (pose[15] = left wrist, pose[16] = right wrist)
    const poseWrist = poseLandmarks[side === 'left' ? 15 : 16];
    if (
      poseWrist &&
      Number.isFinite(poseWrist.x) &&
      Number.isFinite(poseWrist.y) &&
      (poseWrist.visibility ?? 1) >= 0.25
    ) {
      cost += Math.hypot(wrist.x - poseWrist.x, wrist.y - poseWrist.y) * 0.9;
    }

    // 3. MediaPipe handedness prior weighted by its confidence margin
    const priorMargin = Math.max(0, prior.confidence - 0.5);
    cost += prior.side === side ? -priorMargin * 0.55 : priorMargin * 0.55;

    return cost;
  }

  /**
   * Process a single video frame and extract smoothed head, pose, and hand landmarks.
   */
  public processVideoFrame(video: HTMLVideoElement, timestamp: number): TrackingFrame {
    const ready = this.isReady();
    const emptyFrame: TrackingFrame = {
      timestamp,
      faceBox: null,
      faceLandmarks: [],
      headTiltAngle: 0,
      poseLandmarks: [],
      leftHandLandmarks: null,
      rightHandLandmarks: null,
      isPersonTracked: false,
      isSigningActive: false,
      confidence: 0,
      fps: this.currentTrackingFps,
      trackerReady: ready,
      isNewVideoFrame: false,
      delegate: this.activeDelegate,
    };

    if (
      !ready ||
      video.readyState < 2 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      return emptyFrame;
    }

    // Reuse cached landmarks between hardware camera ticks to avoid redundant WASM/WebGL runs.
    if (
      video.currentTime > 0 &&
      video.currentTime === this.lastVideoTime &&
      this.lastProcessedFrame
    ) {
      return {
        ...this.lastProcessedFrame,
        timestamp,
        fps: this.currentTrackingFps,
        trackerReady: true,
        isNewVideoFrame: false,
        delegate: this.activeDelegate,
      };
    }

    // Adaptive main-thread duty-cycle guard on slow/CPU devices so UI interactions never freeze.
    const nowWall = typeof performance !== 'undefined' ? performance.now() : timestamp;
    const minCooldownMs =
      this.emaInferenceMs > 26 ? Math.min(48, this.emaInferenceMs * 0.42) : 0;
    if (
      minCooldownMs > 0 &&
      this.lastProcessedFrame &&
      nowWall - this.lastInferenceWallMs < minCooldownMs
    ) {
      return {
        ...this.lastProcessedFrame,
        timestamp,
        fps: this.currentTrackingFps,
        trackerReady: true,
        isNewVideoFrame: false,
        delegate: this.activeDelegate,
      };
    }

    // MediaPipe VIDEO mode requires strictly monotonically increasing timestamps
    const safeTimestamp = Math.max(timestamp, this.lastInferenceTimestamp + 1);
    this.lastInferenceTimestamp = safeTimestamp;

    const frameResult: TrackingFrame = {
      ...emptyFrame,
      timestamp: safeTimestamp,
      trackerReady: true,
      isNewVideoFrame: true,
    };

    const tStart = nowWall;
    let inferenceSucceeded = false;

    try {
      // 1. Process Upper-Body Pose (adaptively decimate to every 2nd tick only on slow devices when pose is fresh)
      const poseAge = safeTimestamp - this.lastPoseSeenMs;
      const shouldDecimatePose =
        this.emaInferenceMs > 26 &&
        this.lastPoseLandmarks.length > 0 &&
        poseAge >= 0 &&
        poseAge <= 110 &&
        safeTimestamp - this.lastPoseRunMs < 95;

      let rawPose: NormalizedPoint[] | null = null;
      if (this.poseLandmarker && !shouldDecimatePose) {
        this.lastPoseRunMs = safeTimestamp;
        const poseResult = this.poseLandmarker.detectForVideo(video, safeTimestamp);
        if (poseResult?.landmarks?.length > 0) {
          rawPose = poseResult.landmarks[0];
        }
      }

      if (rawPose && rawPose.length > 0) {
        const smoothedPose = this.poseSmoother.smooth(rawPose, safeTimestamp);
        this.lastPoseLandmarks = smoothedPose;
        this.lastPoseSeenMs = safeTimestamp;
        frameResult.poseLandmarks = smoothedPose;
        frameResult.isPersonTracked = true;
        frameResult.confidence = 0.94;
      } else if (
        this.lastPoseLandmarks.length > 0 &&
        safeTimestamp - this.lastPoseSeenMs <= POSE_HOLD_MS
      ) {
        // Hold smoothly across decimated ticks or transient 1-3 frame pose dropouts
        frameResult.poseLandmarks = this.lastPoseLandmarks;
        frameResult.isPersonTracked = true;
        frameResult.confidence = shouldDecimatePose ? 0.92 : 0.84;
      } else {
        this.lastPoseLandmarks = [];
        this.poseSmoother.reset();
      }

      if (frameResult.poseLandmarks.length > 0) {
        const face = buildFaceSummary(frameResult.poseLandmarks);
        frameResult.faceLandmarks = face.faceLandmarks;
        frameResult.faceBox = face.faceBox;
        frameResult.headTiltAngle = face.headTiltAngle;
      }

      // 2. Process High-Precision Hands (21 3D joints per hand, always full rate)
      let detectedLeft: NormalizedPoint[] | null = null;
      let detectedRight: NormalizedPoint[] | null = null;

      if (this.handLandmarker) {
        const handResult = this.handLandmarker.detectForVideo(video, safeTimestamp);
        const detectedHands: NormalizedPoint[][] = handResult?.landmarks ?? [];

        if (detectedHands.length === 1) {
          const h0 = detectedHands[0];
          const prior0 = this.getHandednessPrior(handResult, 0, h0);
          const costL = this.computeSideAssignmentCost(
            'left',
            h0,
            prior0,
            frameResult.poseLandmarks,
            safeTimestamp
          );
          const costR = this.computeSideAssignmentCost(
            'right',
            h0,
            prior0,
            frameResult.poseLandmarks,
            safeTimestamp
          );
          if (costL <= costR) {
            detectedLeft = h0;
          } else {
            detectedRight = h0;
          }
        } else if (detectedHands.length >= 2) {
          const h0 = detectedHands[0];
          const h1 = detectedHands[1];
          const prior0 = this.getHandednessPrior(handResult, 0, h0);
          const prior1 = this.getHandednessPrior(handResult, 1, h1);

          const costH0LeftH1Right =
            this.computeSideAssignmentCost('left', h0, prior0, frameResult.poseLandmarks, safeTimestamp) +
            this.computeSideAssignmentCost('right', h1, prior1, frameResult.poseLandmarks, safeTimestamp);
          const costH0RightH1Left =
            this.computeSideAssignmentCost('right', h0, prior0, frameResult.poseLandmarks, safeTimestamp) +
            this.computeSideAssignmentCost('left', h1, prior1, frameResult.poseLandmarks, safeTimestamp);

          if (costH0LeftH1Right <= costH0RightH1Left) {
            detectedLeft = h0;
            detectedRight = h1;
          } else {
            detectedRight = h0;
            detectedLeft = h1;
          }
        }
      }

      // Smooth freshly detected hands or hold briefly across transient motion-blur dropouts
      if (detectedLeft) {
        const smoothed = this.leftHandSmoother.smooth(detectedLeft, safeTimestamp);
        this.lastLeftHand = smoothed;
        this.lastLeftSeenMs = safeTimestamp;
        frameResult.leftHandLandmarks = smoothed;
      } else if (this.lastLeftHand && safeTimestamp - this.lastLeftSeenMs <= HAND_HOLD_MS) {
        frameResult.leftHandLandmarks = this.lastLeftHand;
      } else {
        this.lastLeftHand = null;
        this.leftHandSmoother.reset();
      }

      if (detectedRight) {
        const smoothed = this.rightHandSmoother.smooth(detectedRight, safeTimestamp);
        this.lastRightHand = smoothed;
        this.lastRightSeenMs = safeTimestamp;
        frameResult.rightHandLandmarks = smoothed;
      } else if (this.lastRightHand && safeTimestamp - this.lastRightSeenMs <= HAND_HOLD_MS) {
        frameResult.rightHandLandmarks = this.lastRightHand;
      } else {
        this.lastRightHand = null;
        this.rightHandSmoother.reset();
      }

      frameResult.isSigningActive = Boolean(
        frameResult.leftHandLandmarks || frameResult.rightHandLandmarks
      );
      if (frameResult.isSigningActive && !frameResult.isPersonTracked) {
        frameResult.isPersonTracked = true;
        frameResult.confidence = 0.85;
      }

      inferenceSucceeded = true;
    } catch {
      // Preserve last valid frame across transient MediaPipe frame errors instead of flashing empty
      if (this.lastProcessedFrame) {
        return {
          ...this.lastProcessedFrame,
          timestamp: safeTimestamp,
          fps: this.currentTrackingFps,
          trackerReady: true,
          isNewVideoFrame: false,
          delegate: this.activeDelegate,
        };
      }
    }

    const tEnd = typeof performance !== 'undefined' ? performance.now() : timestamp;
    const elapsedMs = Math.max(0, tEnd - tStart);
    this.emaInferenceMs = this.emaInferenceMs * 0.8 + elapsedMs * 0.2;
    this.lastInferenceWallMs = tEnd;

    if (inferenceSucceeded) {
      // Measure actual processed video tracking FPS (not idle rAF spins)
      this.processedFrameCount += 1;
      if (this.fpsWindowStart === 0) {
        this.fpsWindowStart = tEnd;
        if (this.currentTrackingFps === 0) {
          this.currentTrackingFps = Math.max(1, Math.min(30, Math.round(1000 / Math.max(elapsedMs, 33.3))));
        }
      } else if (tEnd - this.fpsWindowStart >= 1000) {
        this.currentTrackingFps = Math.max(
          1,
          Math.round((this.processedFrameCount * 1000) / (tEnd - this.fpsWindowStart))
        );
        this.processedFrameCount = 0;
        this.fpsWindowStart = tEnd;
      } else if (tEnd - this.fpsWindowStart >= 350 && this.processedFrameCount >= 2) {
        this.currentTrackingFps = Math.max(
          1,
          Math.round((this.processedFrameCount * 1000) / (tEnd - this.fpsWindowStart))
        );
      }

      frameResult.fps = this.currentTrackingFps;
      this.lastVideoTime = video.currentTime;
      this.lastProcessedFrame = frameResult;
    }

    return frameResult;
  }

  /**
   * Generates mathematical simulation frames for Demo & Tour modes
   */
  public generateSimulatedFrame(timeMs: number): TrackingFrame {
    const t = timeMs * 0.0022;

    const headX = 0.5 + Math.sin(t * 0.7) * 0.02;
    const headY = 0.28 + Math.cos(t * 0.5) * 0.015;
    const headTilt = Math.sin(t * 0.9) * 4.5;

    const faceLandmarks: NormalizedPoint[] = [
      { x: headX, y: headY }, // Nose (0)
      { x: headX - 0.03, y: headY - 0.025 }, // Left eye
      { x: headX + 0.03, y: headY - 0.025 }, // Right eye
      { x: headX - 0.07, y: headY - 0.01 }, // Left ear
      { x: headX + 0.07, y: headY - 0.01 }, // Right ear
      { x: headX - 0.02, y: headY + 0.04 }, // Mouth left
      { x: headX + 0.02, y: headY + 0.04 }, // Mouth right
    ];

    const shoulderY = headY + 0.17;
    const poseLandmarks: NormalizedPoint[] = [
      ...faceLandmarks,
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: headX - 0.18, y: shoulderY }, // 11: Left Shoulder
      { x: headX + 0.18, y: shoulderY }, // 12: Right Shoulder
      { x: headX - 0.24, y: shoulderY + 0.18 }, // 13: Left Elbow
      { x: headX + 0.24, y: shoulderY + 0.18 }, // 14: Right Elbow
      {
        x: headX - 0.14 + Math.sin(t * 1.8) * 0.08,
        y: shoulderY + 0.24 + Math.cos(t * 1.5) * 0.06,
      }, // 15: Left Wrist
      {
        x: headX + 0.14 + Math.cos(t * 1.8) * 0.08,
        y: shoulderY + 0.24 + Math.sin(t * 1.5) * 0.06,
      }, // 16: Right Wrist
    ];

    const rightWrist = poseLandmarks[16];
    const rightHandLandmarks: NormalizedPoint[] = [];
    for (let i = 0; i < 21; i++) {
      const fingerIndex = Math.floor((i - 1) / 4);
      const jointStage = ((i - 1) % 4) + 1;
      const angle = (fingerIndex - 2) * 0.28 + Math.sin(t * 2) * 0.1;
      const dist = i === 0 ? 0 : 0.025 * jointStage;
      rightHandLandmarks.push({
        x: rightWrist.x + Math.sin(angle) * dist,
        y: rightWrist.y - Math.cos(angle) * dist,
      });
    }

    const leftWrist = poseLandmarks[15];
    const leftHandLandmarks: NormalizedPoint[] = [];
    for (let i = 0; i < 21; i++) {
      const fingerIndex = Math.floor((i - 1) / 4);
      const jointStage = ((i - 1) % 4) + 1;
      const angle = (fingerIndex - 2) * 0.28 - Math.sin(t * 2) * 0.1;
      const dist = i === 0 ? 0 : 0.025 * jointStage;
      leftHandLandmarks.push({
        x: leftWrist.x + Math.sin(angle) * dist,
        y: leftWrist.y - Math.cos(angle) * dist,
      });
    }

    return {
      timestamp: timeMs,
      faceBox: {
        x: headX - 0.11,
        y: headY - 0.12,
        width: 0.22,
        height: 0.25,
      },
      faceLandmarks,
      headTiltAngle: Math.round(headTilt),
      poseLandmarks,
      leftHandLandmarks,
      rightHandLandmarks,
      isPersonTracked: true,
      isSigningActive: true,
      confidence: 0.98,
      fps: 60,
      delegate: 'GPU',
    };
  }

  /**
   * Renders the batched Holographic Neural Tracking HUD onto Canvas with low main-thread overhead.
   */
  public renderHUD(
    ctx: CanvasRenderingContext2D,
    frame: TrackingFrame,
    width: number,
    height: number,
    mirror: boolean = false,
    sourceWidth?: number,
    sourceHeight?: number
  ) {
    ctx.clearRect(0, 0, width, height);

    // Match CSS object-fit: cover (centered) scaling so landmarks align on mobile aspect ratios
    const hasValidSource =
      typeof sourceWidth === 'number' &&
      typeof sourceHeight === 'number' &&
      sourceWidth > 0 &&
      sourceHeight > 0;
    const scale = hasValidSource
      ? Math.max(width / sourceWidth, height / sourceHeight)
      : 1;
    const renderedWidth = hasValidSource ? sourceWidth * scale : width;
    const renderedHeight = hasValidSource ? sourceHeight * scale : height;
    const offsetX = (width - renderedWidth) / 2;
    const offsetY = (height - renderedHeight) / 2;

    ctx.save();

    if (mirror) {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }

    const toX = (x: number) => offsetX + x * renderedWidth;
    const toY = (y: number) => offsetY + y * renderedHeight;

    // 1. SIGNING SPACE BOUNDING CAGE (Chest & Shoulder Region)
    if (frame.poseLandmarks.length >= 13) {
      const leftShoulder = frame.poseLandmarks[11];
      const rightShoulder = frame.poseLandmarks[12];
      if (
        leftShoulder &&
        rightShoulder &&
        (leftShoulder.visibility ?? 1) > 0.25 &&
        (rightShoulder.visibility ?? 1) > 0.25
      ) {
        const sLx = toX(leftShoulder.x);
        const sLy = toY(leftShoulder.y);
        const sRx = toX(rightShoulder.x);
        const sRy = toY(rightShoulder.y);
        const cageWidth = Math.abs(sRx - sLx) * 1.85;
        const cageHeight = cageWidth * 1.15;
        const cageCenterX = (sLx + sRx) / 2;
        const cageTopY = Math.min(sLy, sRy) - cageHeight * 0.25;

        ctx.strokeStyle = 'rgba(6, 182, 212, 0.22)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(cageCenterX - cageWidth / 2, cageTopY, cageWidth, cageHeight);
        ctx.setLineDash([]);
      }
    }

    // 2. UPPER BODY SKELETON (Batched single stroke)
    if (frame.poseLandmarks.length > 0) {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.6)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      for (const [startIdx, endIdx] of UPPER_BODY_CONNECTIONS) {
        const start = frame.poseLandmarks[startIdx];
        const end = frame.poseLandmarks[endIdx];
        if (start && end && (start.visibility ?? 1) > 0.35 && (end.visibility ?? 1) > 0.35) {
          ctx.moveTo(toX(start.x), toY(start.y));
          ctx.lineTo(toX(end.x), toY(end.y));
        }
      }
      ctx.stroke();
    }

    // 3. BIOMETRIC FACE & HEAD RETICLE (Batched corners)
    if (frame.faceBox) {
      const bx = offsetX + frame.faceBox.x * renderedWidth;
      const by = offsetY + frame.faceBox.y * renderedHeight;
      const bw = frame.faceBox.width * renderedWidth;
      const bh = frame.faceBox.height * renderedHeight;
      const bracket = Math.min(22, bw * 0.2);

      ctx.strokeStyle = '#00f2fe';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      // Top-Left
      ctx.moveTo(bx, by + bracket);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + bracket, by);
      // Top-Right
      ctx.moveTo(bx + bw - bracket, by);
      ctx.lineTo(bx + bw, by);
      ctx.lineTo(bx + bw, by + bracket);
      // Bottom-Left
      ctx.moveTo(bx, by + bh - bracket);
      ctx.lineTo(bx, by + bh);
      ctx.lineTo(bx + bracket, by + bh);
      // Bottom-Right
      ctx.moveTo(bx + bw - bracket, by + bh);
      ctx.lineTo(bx + bw, by + bh);
      ctx.lineTo(bx + bw, by + bh - bracket);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(0, 242, 254, 0.32)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.ellipse(
        bx + bw / 2,
        by + bh / 2,
        bw / 2.2,
        bh / 2,
        (frame.headTiltAngle * Math.PI) / 180,
        0,
        Math.PI * 2
      );
      ctx.stroke();
      ctx.setLineDash([]);

      if (frame.faceLandmarks.length > 0) {
        ctx.fillStyle = '#34d399';
        ctx.beginPath();
        for (const point of frame.faceLandmarks) {
          if ((point.visibility ?? 1) < 0.25) continue;
          const px = toX(point.x);
          const py = toY(point.y);
          ctx.moveTo(px + 2.2, py);
          ctx.arc(px, py, 2.2, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }

    // 4. 21-JOINT HIGH-PRECISION HANDS SKELETON (Batched per hand — zero shadowBlur stalls)
    const drawHand = (
      landmarks: NormalizedPoint[] | null,
      primaryColor: string,
      tipColor: string
    ) => {
      if (!landmarks || landmarks.length < 21) return;

      // Single batched path for all 21 bones
      ctx.strokeStyle = primaryColor;
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const [startIdx, endIdx] of HAND_CONNECTIONS) {
        const s = landmarks[startIdx];
        const e = landmarks[endIdx];
        ctx.moveTo(toX(s.x), toY(s.y));
        ctx.lineTo(toX(e.x), toY(e.y));
      }
      ctx.stroke();

      // Batched intermediate joints
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      for (let idx = 0; idx < 21; idx++) {
        if (idx === 4 || idx === 8 || idx === 12 || idx === 16 || idx === 20) continue;
        const px = toX(landmarks[idx].x);
        const py = toY(landmarks[idx].y);
        ctx.moveTo(px + 2.3, py);
        ctx.arc(px, py, 2.3, 0, Math.PI * 2);
      }
      ctx.fill();

      // Batched glowing fingertips + outer rings
      ctx.fillStyle = tipColor;
      ctx.beginPath();
      for (const tipIdx of [4, 8, 12, 16, 20]) {
        const px = toX(landmarks[tipIdx].x);
        const py = toY(landmarks[tipIdx].y);
        ctx.moveTo(px + 4.2, py);
        ctx.arc(px, py, 4.2, 0, Math.PI * 2);
      }
      ctx.fill();

      ctx.strokeStyle = tipColor;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (const tipIdx of [4, 8, 12, 16, 20]) {
        const px = toX(landmarks[tipIdx].x);
        const py = toY(landmarks[tipIdx].y);
        ctx.moveTo(px + 6.8, py);
        ctx.arc(px, py, 6.8, 0, Math.PI * 2);
      }
      ctx.stroke();
    };

    drawHand(frame.leftHandLandmarks, 'rgba(168, 85, 247, 0.9)', '#38bdf8');
    drawHand(frame.rightHandLandmarks, 'rgba(6, 182, 212, 0.9)', '#10b981');

    ctx.restore();

    // 5. HUD TELEMETRY DATA (Unmirrored for crisp readable text)
    ctx.save();
    ctx.font = '10px monospace';
    ctx.fillStyle = '#00f2fe';

    if (frame.faceBox) {
      const tagX = mirror
        ? width - (offsetX + (frame.faceBox.x + frame.faceBox.width) * renderedWidth)
        : offsetX + frame.faceBox.x * renderedWidth;
      const tagY = offsetY + frame.faceBox.y * renderedHeight;
      ctx.fillText(`HEAD: ${frame.headTiltAngle}° TILT`, tagX, Math.max(16, tagY - 8));
    }

    ctx.textAlign = 'right';
    const engineTag = frame.delegate === 'CPU' ? 'NEURAL CPU' : 'NEURAL GPU';
    const fpsText = frame.fps > 0 ? `${frame.fps} FPS` : '-- FPS';
    ctx.fillText(`${fpsText} • ${engineTag}`, width - 12, 22);

    const handsActive =
      (frame.leftHandLandmarks ? 1 : 0) + (frame.rightHandLandmarks ? 1 : 0);
    ctx.fillText(
      handsActive > 0
        ? `HANDS: ${handsActive} ACTIVE (${handsActive * 21} JOINTS)`
        : 'HANDS: SEARCHING',
      width - 12,
      36
    );

    ctx.restore();
  }
}

export const neuralVision = new NeuralVisionService();
