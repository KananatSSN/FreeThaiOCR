// SPDX-License-Identifier: Apache-2.0
// Derived from aksonocr_lite/layout.py and aksonocr_lite/_vendor/paddlex_layout.py in Remtir/AksonOCR-Lite
// (https://github.com/Remtir/AksonOCR-Lite), Copyright (c) 2026 Teetouch Jaknamon, whose post-processing is
// PaddleX's LayoutAnalysisProcess (Copyright (c) 2024 PaddlePaddle Authors); both under the Apache License
// 2.0. Ported to TypeScript and modified by the FreeThaiOCR contributors (clipper-lib in place of shapely).
// See NOTICE.
// Layout analysis: PP-DocLayoutV4 (RT-DETR with quadrilateral and reading-order heads) + PaddleX
// post-processing. Reading-order decoding is in readingOrder.ts.
import ClipperLib from 'clipper-lib'
import type { Mat } from '@techstark/opencv-js'
import type { CvOps } from '../cvops'
import { type Pt, pyRound } from '../geom'
import type { InferenceModel } from '../model'
import { computeReadingOrder } from './readingOrder'

export const LABELS = [
  'abstract', 'algorithm', 'aside_text', 'chart', 'content', 'display_formula', 'doc_title',
  'figure_title', 'footer', 'footer_image', 'footnote', 'formula_number', 'header', 'header_image',
  'image', 'inline_formula', 'number', 'paragraph_title', 'reference', 'reference_content', 'seal',
  'table', 'text', 'vertical_text', 'vision_footnote',
]
const SIZE = 800
const SKIP_ORDER_LABELS = new Set([
  'figure_title', 'vision_footnote', 'image', 'chart', 'table', 'header', 'header_image', 'footer', 'footer_image', 'footnote', 'aside_text',
])

export interface LayoutBlock {
  label: string
  score: number
  /** x0, y0, x1, y1 in page pixels. */
  bbox: [number, number, number, number]
  /** Reading order (filled in for labels the model leaves unordered). */
  order: number
}

type Poly = Pt[]
/** One detection: its class, score, rounded bounding box, predicted corners and query. */
interface Row {
  cls: number
  score: number
  box: [number, number, number, number]
  quad: Poly
  geo: Geometry
  query: number
}

// --- polygon geometry (shapely's Polygon area / intersection / union, via clipper) ----------------
const SCALE = 1000 // clipper works on integers
const toPath = (p: Poly) => p.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) }))
const pathsArea = (paths: { X: number; Y: number }[][]) => paths.reduce((a, q) => a + ClipperLib.Clipper.Area(q), 0) / (SCALE * SCALE)

/** make_valid (buffer(0)): self-intersections resolved by the non-zero rule. */
function valid(p: Poly) {
  const sol = ClipperLib.Clipper.SimplifyPolygon(toPath(p), ClipperLib.PolyFillType.pftNonZero)
  return { paths: sol, area: Math.abs(pathsArea(sol)) }
}

type Geometry = ReturnType<typeof valid> & { extent: [number, number, number, number] }
/** _quad_geometry: the repaired polygon, its area and its bounding box. */
function quadGeometry(q: Poly): Geometry {
  const xs = q.map((p) => p[0])
  const ys = q.map((p) => p[1])
  return { ...valid(q), extent: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] }
}

/** _quad_intersection: shared area of two quads. */
function intersection(A: Geometry, B: Geometry): number {
  const a = A.extent
  const b = B.extent
  if (a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]) return 0
  const c = new ClipperLib.Clipper()
  c.AddPaths(A.paths, ClipperLib.PolyType.ptSubject, true)
  c.AddPaths(B.paths, ClipperLib.PolyType.ptClip, true)
  const sol: { X: number; Y: number }[][] = []
  c.Execute(ClipperLib.ClipType.ctIntersection, sol, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  return Math.abs(pathsArea(sol))
}

/** quad_area: shoelace area of the predicted corners. */
function quadArea(q: Poly): number {
  let a = 0
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4
    a += q[i][0] * q[j][1] - q[j][0] * q[i][1]
  }
  return Math.abs(a) / 2
}

// --- PaddleX helpers ------------------------------------------------------------------------------
/** nms_quad: NMS on the IoU of the quads. */
function nms(rows: Row[], iouSame: number, iouDiff: number): Row[] {
  // np.argsort(scores)[::-1]: highest score first (ties: later index first).
  let left = rows.map((_, i) => i).sort((p, q) => rows[p].score - rows[q].score || p - q).reverse().map((i) => rows[i])
  const selected: Row[] = []
  while (left.length) {
    const cur = left[0]
    selected.push(cur)
    left = left.slice(1).filter((r) => {
      const inter = intersection(cur.geo, r.geo)
      const union = cur.geo.area + r.geo.area - inter
      return (union > 0 ? inter / union : 0) < (cur.cls === r.cls ? iouSame : iouDiff)
    })
  }
  return selected
}

/** check_containment_quad: at least 90 % of a lies in b. */
const isContained = (a: Row, b: Row) => a.geo.area > 0 && intersection(a.geo, b.geo) / a.geo.area >= 0.9

interface Box {
  label: string
  score: number
  coordinate: [number, number, number, number]
  quad: Poly
  geo: Geometry
  order: number | null
}

/** filter_boxes: drop tiny boxes and the smaller of two that overlap > 70 % (compared as quads). */
function filterBoxes(src: Box[]): Box[] {
  const boxes = src.filter((b) => b.label !== 'reference')
  const dropped = new Set<number>()
  const areas = boxes.map((b) => quadArea(b.quad))
  const overlapSmall = (a: Geometry, b: Geometry) => {
    const ref = Math.min(a.area, b.area)
    return ref <= 0 ? 0 : intersection(a, b) / ref
  }
  for (let i = 0; i < boxes.length; i++) {
    const [x1, y1, x2, y2] = boxes[i].coordinate
    if (x2 - x1 < 6 || y2 - y1 < 6) dropped.add(i)
    for (let j = i + 1; j < boxes.length; j++) {
      if (dropped.has(i) || dropped.has(j)) continue
      const r = overlapSmall(boxes[i].geo, boxes[j].geo)
      const li = boxes[i].label
      const lj = boxes[j].label
      if (li === 'inline_formula' || lj === 'inline_formula') {
        if (r > 0.5) {
          if (li === 'inline_formula') dropped.add(i)
          if (lj === 'inline_formula') dropped.add(j)
          continue
        }
      }
      if (r > 0.7) {
        const labels = new Set([li, lj])
        const visual = ['image', 'table', 'seal', 'chart']
        if (visual.some((l) => labels.has(l)) && labels.size > 1) {
          if (!labels.has('table') || [...labels].every((l) => visual.includes(l))) continue
        }
        if (areas[i] >= areas[j]) dropped.add(j)
        else dropped.add(i)
      }
    }
  }
  return boxes.filter((_, i) => !dropped.has(i))
}

/** fill_missing_order: unordered blocks go between the ordered blocks above and below them. */
export function fillMissingOrder(blocks: { bbox: [number, number, number, number]; order: number | null }[]): void {
  type Ordered = { bbox: [number, number, number, number]; order: number }
  const ordered = blocks.filter((b) => b.order !== null) as Ordered[]
  const real = [...ordered]
  const unordered = blocks
    .map((b, i) => ({ b, i }))
    .filter((x) => x.b.order === null)
    .sort((p, q) => p.b.bbox[1] - q.b.bbox[1] || p.b.bbox[0] - q.b.bbox[0] || p.i - q.i)
  for (const { b: u } of unordered) {
    const base = Math.max(0, ...ordered.filter((b) => b.bbox[1] <= u.bbox[1]).map((b) => b.order))
    const below = real.filter((b) => b.bbox[1] > u.bbox[1]).map((b) => b.order)
    const nxt = below.length ? Math.min(...below) : null
    u.order = nxt !== null && nxt > base ? (base + nxt) / 2 : base + 0.5
    ordered.push(u as Ordered)
  }
}

export class LayoutDetector {
  private ops: CvOps
  private model: InferenceModel
  private threshold: number
  constructor(ops: CvOps, model: InferenceModel, threshold = 0.3) {
    this.ops = ops
    this.model = model
    this.threshold = Math.fround(threshold) // compared with float32 scores, as NumPy does
  }

  /** BGR page -> blocks in reading order. */
  async detect(img: Mat): Promise<LayoutBlock[]> {
    const ops = this.ops
    const cv = ops.cv
    const h: number = img.rows
    const w: number = img.cols
    const rgb = new cv.Mat()
    cv.cvtColor(img, rgb, cv.COLOR_BGR2RGB)
    const x = ops.resize(rgb, SIZE, SIZE, cv.INTER_CUBIC)
    rgb.delete()
    const px: Uint8Array = x.data
    const plane = SIZE * SIZE
    const image = new Float32Array(3 * plane)
    for (let c = 0; c < 3; c++) for (let i = 0; i < plane; i++) image[c * plane + i] = Math.fround(px[i * 3 + c] / 255)
    x.delete()
    // Outputs: boxes [N, 10] (label, score, 4 corners), count, query of each box, two pairwise
    // reading-order matrices over all queries (page deformation, the last one, is not used).
    const [boxesT, numT, queryT, relT, roorT] = await this.model.runAll({
      im_shape: { data: Float32Array.from([SIZE, SIZE]), dims: [1, 2] },
      image: { data: image, dims: [1, 3, SIZE, SIZE] },
      scale_factor: { data: Float32Array.from([SIZE / h, SIZE / w]), dims: [1, 2] },
    })
    const n = Number(numT.data[0])
    const cols = boxesT.dims[1]

    // LayoutAnalysisProcess.apply
    let rows: Row[] = []
    for (let i = 0; i < n; i++) {
      const v = Array.from(boxesT.data.subarray(i * cols, (i + 1) * cols) as Float32Array)
      if (!(v[1] > this.threshold && v[0] > -1)) continue
      const quad: Poly = [[v[2], v[3]], [v[4], v[5]], [v[6], v[7]], [v[8], v[9]]]
      const geo = quadGeometry(quad)
      rows.push({ cls: v[0], score: v[1], box: geo.extent.map(pyRound) as Row['box'], quad, geo, query: Number(queryT.data[i]) })
    }
    if (!rows.length) return []
    const ranks = computeReadingOrder(rows.map((r) => r.query), relT.data as Float32Array, roorT.data as Float32Array, relT.dims[2])
    const rank = new Map(rows.map((r, i) => [r, ranks[i]]))
    rows = nms(rows, 0.6, 0.98)
    if (rows.length > 1) {
      // An "image" covering nearly the whole page is dropped, unless nothing else is left.
      const limit = (w > h ? 0.82 : 0.93) * w * h
      const imageIdx = LABELS.indexOf('image')
      const keep = rows.filter((r) => r.cls !== imageIdx || quadArea(r.quad) <= limit)
      if (keep.length) rows = keep
    }
    // Merge mode "large": drop boxes contained in another.
    const all = rows
    rows = all.filter((r) => !all.some((o) => o !== r && isContained(r, o)))
    if (!rows.length) return []
    rows = rows.map((r, i) => ({ r, i })).sort((p, q) => rank.get(p.r)! - rank.get(q.r)! || p.i - q.i).map((x) => x.r)
    // restructured_boxes
    const boxes: Box[] = []
    rows.forEach((r, idx) => {
      const x0 = Math.max(0, r.box[0])
      const y0 = Math.max(0, r.box[1])
      const x1 = Math.min(w, r.box[2])
      const y1 = Math.min(h, r.box[3])
      if (x1 <= x0 || y1 <= y0) return
      boxes.push({ label: LABELS[Math.trunc(r.cls)], score: r.score, coordinate: [x0, y0, x1, y1], quad: r.quad, geo: r.geo, order: idx + 1 })
    })
    const filtered = filterBoxes(boxes)
    // update_order_index
    let k = 1
    for (const b of filtered) b.order = SKIP_ORDER_LABELS.has(b.label) ? null : k++
    const blocks = filtered.map((b) => ({ label: b.label, score: b.score, bbox: b.coordinate, order: b.order }))
    fillMissingOrder(blocks)
    return (blocks as LayoutBlock[]).map((b, i) => ({ b, i })).sort((p, q) => p.b.order - q.b.order || p.i - q.i).map((x) => x.b)
  }
}
