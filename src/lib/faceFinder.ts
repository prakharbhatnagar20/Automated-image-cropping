import type { HeadGeo } from "./geometry";

type FaceApi = typeof import("@vladmandic/face-api");

let loading: Promise<FaceApi | null> | null = null;

/** Loads face-api and its models once. Resolves null when the browser can't run them. */
export function loadFaceFinder() {
  loading ??= (async () => {
    try {
      const faceapi = await import("@vladmandic/face-api");
      // face-api's typings cover only part of the bundled TensorFlow.js API.
      const tf = faceapi.tf as unknown as { setBackend(name: string): Promise<boolean>; ready(): Promise<void> };
      try {
        await tf.setBackend("webgl");
      } catch {}
      await tf.ready();
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromUri("/models"),
        faceapi.nets.faceLandmark68Net.loadFromUri("/models"),
      ]);
      return faceapi;
    } catch (e) {
      console.warn("[id-photo] face finder unavailable", e);
      return null;
    }
  })();
  return loading;
}

type Point = { x: number; y: number };
const mean = (pts: Point[]) =>
  pts.reduce((a, p) => ({ x: a.x + p.x / pts.length, y: a.y + p.y / pts.length }), { x: 0, y: 0 });

/** Faces tilted more than this are left for another quarter turn to find. */
const MAX_TILT = 0.9; // about 50°
const QUARTER = Math.PI / 2;

/** A copy of `c` turned clockwise by `k` quarter turns. */
function turned(c: HTMLCanvasElement, k: number) {
  if (k === 0) return c;
  const t = document.createElement("canvas");
  t.width = k % 2 ? c.height : c.width;
  t.height = k % 2 ? c.width : c.height;
  const ctx = t.getContext("2d")!;
  ctx.translate(k === 3 ? 0 : t.width, k === 1 ? 0 : t.height);
  ctx.rotate(k * QUARTER);
  ctx.drawImage(c, 0, 0);
  return t;
}

/** Maps a point on the turned copy back onto the original canvas. */
function unturn(p: Point, k: number, w: number, h: number): Point {
  if (k === 1) return { x: p.y, y: h - p.x };
  if (k === 2) return { x: w - p.x, y: h - p.y };
  if (k === 3) return { x: w - p.y, y: p.x };
  return p;
}

/** Alpha of a person mask, used to tell which way is down in a turned photo. */
export type Body = { a: Uint8ClampedArray; w: number; h: number };

/** How much more of the person lies below the chin than above the crown. */
function bodyBelow(body: Body, geo: HeadGeo, w: number, h: number) {
  const hp = geo.head * h;
  const px = geo.cx * w;
  const py = geo.eye * h;
  const down = { x: -Math.sin(geo.angle), y: Math.cos(geo.angle) };
  const at = (t: number, u: number) => {
    const x = Math.round(((px + (down.x * t - down.y * u) * hp) * body.w) / w);
    const y = Math.round(((py + (down.y * t + down.x * u) * hp) * body.h) / h);
    return x < 0 || y < 0 || x >= body.w || y >= body.h ? 0 : body.a[(y * body.w + x) * 4 + 3];
  };
  let score = 0;
  for (let t = 0.7; t <= 1.5; t += 0.1) {
    for (let u = -0.9; u <= 0.9; u += 0.1) score += at(t, u) - at(-t, u);
  }
  return score;
}

/**
 * Finds the largest face and returns where its head sits, or null when there is no face.
 * Photos that come in sideways or upside down are tried at each quarter turn; `body`
 * (a person mask of `c`) tells which turn is the right way up.
 */
export async function findHead(faceapi: FaceApi, c: HTMLCanvasElement, body?: Body | null): Promise<HeadGeo | null> {
  let best: { geo: HeadGeo; rank: number } | null = null;
  for (const k of [0, 1, 3, 2]) {
    const t = turned(c, k);
    try {
      const found = await findUpright(faceapi, t);
      if (!found) continue;
      const p = unturn({ x: found.geo.cx * t.width, y: found.geo.eye * t.height }, k, c.width, c.height);
      const geo: HeadGeo = {
        ...found.geo,
        cx: p.x / c.width,
        eye: p.y / c.height,
        head: (found.geo.head * t.height) / c.height,
        angle: found.geo.angle - k * QUARTER,
        turn: -k * QUARTER,
      };
      const below = body ? bodyBelow(body, geo, c.width, c.height) : 1;
      // EXIF usually gets orientation right, so a face found as-is wins unless the
      // person's body sits above it, which means the photo is upside down.
      if (k === 0 && below > 0) return geo;
      const rank = body ? below : found.score;
      if (!best || rank > best.rank) best = { geo, rank };
    } finally {
      if (t !== c) t.width = t.height = 0;
    }
  }
  return best?.geo ?? null;
}

async function findUpright(faceapi: FaceApi, c: HTMLCanvasElement): Promise<{ geo: HeadGeo; score: number } | null> {
  const dets = await faceapi
    .detectAllFaces(c, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4, maxResults: 10 }))
    .withFaceLandmarks();
  // The landmark net places points even on faces lying on their side. On an upright face
  // the points span the whole box and the eyes sit about 0.4 of its width apart; on a
  // sideways one they bunch up. Those are skipped here and found at another quarter turn.
  const faces = dets.filter((f) => {
    const bw = f.detection.box.width;
    const xs = f.landmarks.positions.map((p) => p.x);
    let a = mean(f.landmarks.getLeftEye());
    let b = mean(f.landmarks.getRightEye());
    if (a.x > b.x) [a, b] = [b, a];
    return (
      Math.max(...xs) - Math.min(...xs) >= 0.85 * bw &&
      Math.hypot(b.x - a.x, b.y - a.y) >= 0.3 * bw &&
      Math.abs(Math.atan2(b.y - a.y, b.x - a.x)) <= MAX_TILT
    );
  });
  if (!faces.length) return null;
  const best = faces.reduce((a, b) => (b.detection.box.area > a.detection.box.area ? b : a));
  const pts = best.landmarks.positions;
  const jaw = best.landmarks.getJawOutline();
  let e1 = mean(best.landmarks.getLeftEye());
  let e2 = mean(best.landmarks.getRightEye());
  if (e1.x > e2.x) [e1, e2] = [e2, e1];
  const eye = { x: (e1.x + e2.x) / 2, y: (e1.y + e2.y) / 2 };
  const chin = jaw[8];

  // Tilt from the eye line, checked against the nose-bridge-to-chin midline.
  const eyeTilt = Math.atan2(e2.y - e1.y, e2.x - e1.x);
  const bridge = pts[27];
  const midTilt = Math.atan2(-(chin.x - bridge.x), chin.y - bridge.y);
  let angle = Math.abs(eyeTilt - midTilt) < 0.15 ? 0.6 * eyeTilt + 0.4 * midTilt : eyeTilt;
  angle = Math.max(-MAX_TILT, Math.min(MAX_TILT, angle));

  // Centre on the face outline rather than the eyes, so a slightly turned head still
  // sits in the middle. Measure across the levelled face, then step along the eye line.
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const across = (p: Point) => (p.x - eye.x) * cos + (p.y - eye.y) * sin;
  const xs = jaw.map(across);
  const u = (Math.min(...xs) + Math.max(...xs)) / 2;
  const pivot = { x: eye.x + u * cos, y: eye.y + u * sin };

  // Eye-to-chin distance, measured square to the eye line.
  const d = Math.max(-(chin.x - eye.x) * sin + (chin.y - eye.y) * cos, 0.5 * Math.hypot(chin.x - eye.x, chin.y - eye.y));
  const geo: HeadGeo = {
    cx: pivot.x / c.width,
    eye: pivot.y / c.height,
    // The eyes sit near the middle of the head, so crown to chin is about twice eye to chin.
    head: (2.15 * d) / c.height,
    angle,
    turn: 0,
    // Weak or tiny detections in the background shouldn't count as a second person.
    multi: faces.some(
      (o) => o !== best && o.detection.score >= 0.6 && o.detection.box.area >= best.detection.box.area * 0.25,
    ),
  };
  return { geo, score: best.detection.score };
}
