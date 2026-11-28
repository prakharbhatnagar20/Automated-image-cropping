import type { ImageSegmenter as Segmenter } from "@mediapipe/tasks-vision";

let loading: Promise<Segmenter | null> | null = null;

/** Loads the on-device person segmenter once. Resolves null when the browser can't run it. */
export function loadSegmenter() {
  loading ??= (async () => {
    try {
      const { FilesetResolver, ImageSegmenter } = await import("@mediapipe/tasks-vision");
      const fileset = await FilesetResolver.forVisionTasks("/mediapipe");
      return await ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: "/models/selfie_multiclass_256x256.tflite", delegate: "CPU" },
        runningMode: "IMAGE",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    } catch (e) {
      console.warn("[id-photo] background segmenter unavailable", e);
      return null;
    }
  })();
  return loading;
}

const smooth = (lo: number, hi: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

/** How far (mask px) soft edge pixels may sit from the chosen person and still count. */
const EDGE = 6;

/**
 * Keeps only the person connected to `seed` (mask px), so bystanders become background.
 * Leaves the mask alone when the seed isn't on anyone.
 */
export function keepSeedPerson(a: Uint8ClampedArray, w: number, h: number, seed: { x: number; y: number }) {
  const sx = Math.round(seed.x);
  const sy = Math.round(seed.y);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;
  const at = (i: number) => a[i * 4 + 3];
  const start = sy * w + sx;
  if (at(start) < 128) return;
  const dist = new Int16Array(w * h).fill(-1);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;
  // Solid pixels spread at distance 0, soft edge pixels count up to EDGE away from them.
  while (head < tail) {
    const i = queue[head++];
    const x = i % w;
    const solid = at(i) >= 128;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
      if (j < 0 || j >= w * h || dist[j] >= 0 || at(j) === 0) continue;
      const jSolid = at(j) >= 128;
      if (jSolid && !solid) continue; // don't hop through a soft gap onto another person
      const dj = jSolid ? 0 : dist[i] + 1;
      if (dj > EDGE) continue;
      dist[j] = dj;
      queue[tail++] = j;
    }
  }
  for (let i = 0; i < w * h; i++) if (dist[i] < 0) a[i * 4 + 3] = 0;
}

/**
 * Returns the person mask for `c` as RGBA data the size of `c`: alpha is 255 on people
 * (hair, skin, clothes) and 0 on the background.
 */
export function segmentPeople(seg: Segmenter, c: HTMLCanvasElement): ImageData | null {
  const res = seg.segment(c);
  try {
    const bg = res.confidenceMasks?.[0];
    if (!bg) return null;
    const conf = bg.getAsFloat32Array();
    const img = new ImageData(bg.width, bg.height);
    const d = img.data;
    for (let i = 0; i < conf.length; i++) {
      // Firm up the soft model output so edges are crisp but not jagged.
      d[i * 4 + 3] = Math.round(255 * smooth(0.25, 0.75, 1 - conf[i]));
    }
    if (bg.width === c.width && bg.height === c.height) return img;
    // Masks normally match the input size; scale when they don't.
    const m = document.createElement("canvas");
    m.width = bg.width;
    m.height = bg.height;
    m.getContext("2d")!.putImageData(img, 0, 0);
    const out = document.createElement("canvas");
    out.width = c.width;
    out.height = c.height;
    const octx = out.getContext("2d", { willReadFrequently: true })!;
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(m, 0, 0, out.width, out.height);
    m.width = m.height = 0;
    const scaled = octx.getImageData(0, 0, out.width, out.height);
    out.width = out.height = 0;
    return scaled;
  } finally {
    res.close();
  }
}

/** Puts mask data on a canvas, ready to draw with `destination-in`. */
export function maskCanvas(img: ImageData) {
  const m = document.createElement("canvas");
  m.width = img.width;
  m.height = img.height;
  m.getContext("2d")!.putImageData(img, 0, 0);
  return m;
}
