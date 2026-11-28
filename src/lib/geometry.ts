import type { Settings } from "./settings";

/** Where the head sits in a source image, as fractions of its width and height. */
export type HeadGeo = {
  cx: number;
  eye: number;
  /** Crown to chin, as a fraction of image height. */
  head: number;
  /** Eye-line tilt in radians, including `turn`. */
  angle: number;
  /** Quarter turns (in radians) that stand a sideways or upside-down photo upright. */
  turn: number;
  multi: boolean;
};

/** Manual nudges: pan as fractions of the output frame, zoom as a multiplier. */
export type Adjust = { dx: number; dy: number; zoom: number };

export const NO_ADJUST: Adjust = { dx: 0, dy: 0, zoom: 1 };

/** The eye line sits this far down the head, crown to chin. */
export const EYE_FRAC = 1.15 / 2.15;

export const fallbackHead = (): HeadGeo => ({ cx: 0.5, eye: 0.38, head: 0.5, angle: 0, turn: 0, multi: false });

/** The rotation to apply: the full tilt when levelling, otherwise only the quarter turns. */
function rotationFor(geo: HeadGeo, s: Settings) {
  return s.straighten ? geo.angle : geo.turn;
}

let layer: HTMLCanvasElement | null = null;

/**
 * Draws the crop. With `mask` (alpha = person, sized like `src` scaled to sw × sh) and
 * background replacement on, the person is cut out and laid over the background colour.
 */
export function drawCrop(
  ctx: CanvasRenderingContext2D,
  src: CanvasImageSource,
  sw: number,
  sh: number,
  geo: HeadGeo,
  adj: Adjust,
  s: Settings,
  W: number,
  H: number,
  mask?: CanvasImageSource | null,
) {
  const f = (s.face / 100) * adj.zoom;
  const t = s.top / 100;
  const scale = (f * H) / (geo.head * sh); // output px per source px
  const ex = W / 2 + adj.dx * W;
  const ey = (t + f * EYE_FRAC) * H + adj.dy * H;
  const rot = rotationFor(geo, s);
  const place = (c: CanvasRenderingContext2D) => {
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    c.translate(ex, ey);
    c.scale(scale, scale);
    if (rot) c.rotate(-rot);
  };

  ctx.save();
  ctx.fillStyle = s.fill;
  ctx.fillRect(0, 0, W, H);
  if (!(s.whiteBg && mask)) {
    place(ctx);
    ctx.drawImage(src, -geo.cx * sw, -geo.eye * sh, sw, sh);
    ctx.restore();
    return;
  }

  layer ??= document.createElement("canvas");
  if (layer.width !== W || layer.height !== H) {
    layer.width = W;
    layer.height = H;
  }
  const l = layer.getContext("2d")!;
  l.save();
  l.clearRect(0, 0, W, H);
  place(l);
  l.drawImage(src, -geo.cx * sw, -geo.eye * sh, sw, sh);
  l.globalCompositeOperation = "destination-in";
  l.drawImage(mask, -geo.cx * sw, -geo.eye * sh, sw, sh);
  l.restore();
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}
