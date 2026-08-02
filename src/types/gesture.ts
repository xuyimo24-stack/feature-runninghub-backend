export interface GesturePoint {
  /** 归一化横坐标，建议范围 0–1。 */
  x: number;
  /** 归一化纵坐标，建议范围 0–1。 */
  y: number;
  /** 从动作录制开始计算的毫秒时间。 */
  t: number;
}

export interface HandGesture {
  pathPoints: GesturePoint[];
  pathSegments?: GesturePoint[][];
  speedProfile?: number[];
}

export type CameraEasing = 0 | 1 | 2 | 3 | 4;

export interface CameraMotionData {
  enabled: boolean;
  panX: number;
  panY: number;
  zoom: number;
  roll: number;
  strength: number;
  easing: CameraEasing;
}

export interface GestureData {
  leftHand?: HandGesture;
  rightHand?: HandGesture;
  cameraMotion?: CameraMotionData;
  durationMs?: number;
  trackingMode?: "left" | "right" | "both";
}
