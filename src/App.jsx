import { useEffect, useRef, useState } from "react";
import DxfParser from "dxf-parser";

// ---------- geometry helpers ----------
function segIntersect(p1, p2, p3, p4) {
  const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
  const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { x: p1.x + t * (p2.x - p1.x), y: p1.y + t * (p2.y - p1.y) };
}
function distToSegment(px, py, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - a.x) * dx + (py - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}
function distToPolyline(px, py, verts) {
  let m = Infinity;
  for (let i = 0; i < verts.length - 1; i++) m = Math.min(m, distToSegment(px, py, verts[i], verts[i + 1]));
  return m;
}
function projectOnPolyline(px, py, verts) {
  let bestD = Infinity, bestAlong = 0, acc = 0;
  for (let i = 0; i < verts.length - 1; i++) {
    const a = verts[i], b = verts[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy, segLen = Math.sqrt(len2);
    let t = len2 === 0 ? 0 : ((px - a.x) * dx + (py - a.y) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
    if (d < bestD) { bestD = d; bestAlong = acc + t * segLen; }
    acc += segLen;
  }
  return { dist: bestD, along: bestAlong };
}
function polylineLength(verts) {
  let L = 0;
  for (let i = 0; i < verts.length - 1; i++) L += Math.hypot(verts[i + 1].x - verts[i].x, verts[i + 1].y - verts[i].y);
  return L;
}
function interpolateHeight(chairsSorted, along) {
  if (chairsSorted.length === 0) return null;
  if (chairsSorted.length === 1) return { height: chairsSorted[0].height, before: null, after: null };
  let before = null, after = null;
  for (const c of chairsSorted) {
    if (c.along <= along) before = c;
    else { after = c; break; }
  }
  if (before && after) {
    const f = (along - before.along) / (after.along - before.along);
    return { height: before.height + f * (after.height - before.height), before, after };
  }
  const n = before || after;
  return { height: n.height, before, after };
}
function lineDir(v) {
  const dx = v[1].x - v[0].x, dy = v[1].y - v[0].y;
  const L = Math.hypot(dx, dy) || 1;
  return { x: dx / L, y: dy / L };
}

// ---------- vertex normalization ----------
function toXY(v) {
  if (!v) return null;
  if (typeof v.x === "number" && typeof v.y === "number")
    return isFinite(v.x) && isFinite(v.y) ? { x: v.x, y: v.y } : null;
  if (Array.isArray(v) && v.length >= 2) {
    const x = Number(v[0]), y = Number(v[1]);
    return isFinite(x) && isFinite(y) ? { x, y } : null;
  }
  return null;
}
function normalizeVertices(entity) {
  let raw = entity.vertices;
  if (raw && Array.isArray(raw.vertices)) raw = raw.vertices;
  if (!Array.isArray(raw)) return [];
  return raw.map(toXY).filter(v => v !== null);
}

// ---------- text sanitizer ----------
function sanitizeText(raw) {
  if (!raw) return "";
  let s = String(raw);
  s = s.replace(/\\[A-Za-z][^;]*;/g, "");
  s = s.replace(/\{[^}]*\}/g, "");
  s = s.replace(/\\P/g, " ");
  s = s.replace(/\\~/g, " ");
  s = s.replace(/\\[\\{}]/g, "");
  s = s.replace(/%%[cC]/g, "Ø");
  s = s.replace(/%%d/g, "°");
  s = s.replace(/%%p/g, "±");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

// ---------- raw-text ATTRIB parser ----------
function parseAttribsFromRawText(text) {
  const lines = text.split(/\r?\n/);
  const attribs = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const code = lines[i].trim();
    const val = (lines[i + 1] || "").trim();
    if (code === "0" && val === "ATTRIB") {
      if (cur && cur.tag && cur.value != null) attribs.push(cur);
      cur = { tag: null, value: null, handle: null, layer: null, x: null, y: null };
    } else if (cur) {
      if (code === "2") cur.tag = val;
      else if (code === "1") cur.value = val;
      else if (code === "5") cur.handle = val;
      else if (code === "8") cur.layer = val;
      else if (code === "10") cur.x = parseFloat(val);
      else if (code === "20") cur.y = parseFloat(val);
      else if (code === "0") {
        if (cur.tag && cur.value != null) attribs.push(cur);
        cur = null;
      }
    }
  }
  if (cur && cur.tag && cur.value != null) attribs.push(cur);
  return attribs;
}

function groupAttribsByInsert(attribs) {
  const groups = [];
  let cur = [];
  let prevHandle = null;
  for (const a of attribs) {
    const h = a.handle ? parseInt(a.handle, 16) : null;
    if (cur.length === 0 || (prevHandle != null && h != null && Math.abs(h - prevHandle) <= 3)) {
      cur.push(a);
    } else {
      groups.push(cur);
      cur = [a];
    }
    prevHandle = h;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

// ---------- matchers ----------
function isShortLine(e) {
  if (e.type !== "LINE") return false;
  const vs = normalizeVertices(e);
  if (vs.length < 2) return false;
  const len = Math.hypot(vs[1].x - vs[0].x, vs[1].y - vs[0].y);
  return len >= 100 && len <= 600;
}
function isNumericHeightText(e) {
  if (e.type !== "TEXT") return false;
  if (/dim|annot/i.test(e.layer || "")) return false;
  const raw = String(e.text || "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) return false;
  const n = parseFloat(raw);
  return !isNaN(n) && n >= 20 && n <= 500;
}
function isTendonEntity(e) {
  return e.type === "LWPOLYLINE" && /tendon|pt.*line/i.test(e.layer || "");
}
function isChairLikeInsert(e) {
  if (e.type !== "INSERT") return false;
  const s = ((e.name || "") + "|" + (e.layer || "")).toLowerCase();
  return /chair|support|soporte|bar/.test(s);
}

// ---------- entity to drawable ----------
function entityToDrawable(e) {
  const t = e.type;
  if (t === "LINE" || t === "LWPOLYLINE" || t === "POLYLINE") {
    const vs = normalizeVertices(e);
    if (vs.length < 2) return null;
    return { kind: "poly", pts: vs };
  }
  if (t === "CIRCLE") {
    const c = e.center; if (!c || !e.radius) return null;
    return { kind: "circle", x: c.x, y: c.y, r: e.radius };
  }
  if (t === "ARC") {
    const c = e.center; if (!c || !e.radius) return null;
    return { kind: "arc", x: c.x, y: c.y, r: e.radius, start: e.startAngle || 0, end: e.endAngle || Math.PI * 2 };
  }
  if (t === "TEXT") {
    const p = e.startPoint; if (!p) return null;
    return { kind: "text", x: p.x, y: p.y, text: sanitizeText(e.text), h: e.textHeight || 10, rot: e.rotation || 0 };
  }
  if (t === "MTEXT") {
    const p = e.position; if (!p) return null;
    return { kind: "text", x: p.x, y: p.y, text: sanitizeText(e.text), h: e.height || 10, rot: e.rotation || 0 };
  }
  return null;
}

// ---------- block expansion ----------
function transformPoint(p, ins) {
  const rot = (ins.rotation || 0) * Math.PI / 180;
  const sx = ins.xScale ?? 1;
  const sy = ins.yScale ?? 1;
  const lx = p.x * sx;
  const ly = p.y * sy;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  return {
    x: ins.position.x + lx * cos - ly * sin,
    y: ins.position.y + lx * sin + ly * cos,
  };
}

function expandInsert(ins, blocks, depth, color) {
  if (depth > 8) return [];
  const block = blocks[ins.name];
  if (!block || !Array.isArray(block.entities)) return [];
  const out = [];
  for (const e of block.entities) {
    const t = e.type;
    if (t === "LINE" || t === "LWPOLYLINE" || t === "POLYLINE") {
      const vs = normalizeVertices(e);
      if (vs.length < 2) continue;
      out.push({ kind: "poly", pts: vs.map(v => transformPoint(v, ins)), color });
    } else if (t === "CIRCLE") {
      if (!e.center || !e.radius) continue;
      const c = transformPoint(e.center, ins);
      out.push({ kind: "circle", x: c.x, y: c.y, r: e.radius * (ins.xScale ?? 1), color });
    } else if (t === "ARC") {
      if (!e.center || !e.radius) continue;
      const c = transformPoint(e.center, ins);
      out.push({ kind: "arc", x: c.x, y: c.y, r: e.radius * (ins.xScale ?? 1), start: e.startAngle || 0, end: e.endAngle || Math.PI * 2, color });
    } else if (t === "TEXT") {
      if (!e.startPoint) continue;
      const p = transformPoint(e.startPoint, ins);
      out.push({ kind: "text", x: p.x, y: p.y, text: sanitizeText(e.text), h: (e.textHeight || 10) * (ins.xScale ?? 1), color, rot: (e.rotation || 0) + (ins.rotation || 0) });
    } else if (t === "MTEXT") {
      if (!e.position) continue;
      const p = transformPoint(e.position, ins);
      out.push({ kind: "text", x: p.x, y: p.y, text: sanitizeText(e.text), h: (e.height || 10) * (ins.xScale ?? 1), color, rot: (e.rotation || 0) + (ins.rotation || 0) });
    } else if (t === "INSERT") {
      const childIns = {
        ...e,
        position: transformPoint(e.position, ins),
        rotation: (e.rotation || 0) + (ins.rotation || 0),
        xScale: (e.xScale ?? 1) * (ins.xScale ?? 1),
        yScale: (e.yScale ?? 1) * (ins.yScale ?? 1),
      };
      out.push(...expandInsert(childIns, blocks, depth + 1, color));
    }
  }
  return out;
}

// ---------- axis-like drawable filter ----------
function isAxisLikeDrawable(d) {
  if (d.kind !== "poly") return false;
  if (!Array.isArray(d.pts) || d.pts.length < 2) return false;
  let len = 0;
  for (let i = 0; i < d.pts.length - 1; i++) {
    len += Math.hypot(d.pts[i + 1].x - d.pts[i].x, d.pts[i + 1].y - d.pts[i].y);
  }
  return len > 10000;
}

// ---------- download helper ----------
function downloadDxf(filename, content) {
  const blob = new Blob([content], { type: "application/dxf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------- App ----------
export default function App() {
  const [pairs, setPairs] = useState([]);
  const [info, setInfo] = useState("");
  const [selected, setSelected] = useState(-1);
  const [view, setView] = useState({ cx: 0, cy: 0, scale: 1 });
  const [initialView, setInitialView] = useState(null);
  const [tendonPaths, setTendonPaths] = useState([]);
  const [bgEntities, setBgEntities] = useState([]);
  const [chairAnnotations, setChairAnnotations] = useState([]);
  const [anchorageAnnotations, setAnchorageAnnotations] = useState([]);
  const [strandLabels, setStrandLabels] = useState([]);
  const [originalFileName, setOriginalFileName] = useState("");
  const [showTable, setShowTable] = useState(false);

  const canvasRef = useRef(null);
  const dragRef = useRef(null);
  const pinchRef = useRef(null);
  const rafRef = useRef(null);

  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setOriginalFileName(file.name.replace(/\.[^.]+$/, ""));
    const text = await file.text();
    const parser = new DxfParser();
    let dxf;
    try {
      dxf = parser.parseSync(text);
    } catch (err) {
      console.error("DxfParser failed:", err);
      setInfo("Failed to parse DXF: " + err.message);
      return;
    }

    window.__dxf = dxf;

    const rawTendons = dxf.entities.filter(isTendonEntity);
    const tendons = [];
    for (const t of rawTendons) {
      const vs = normalizeVertices(t);
      if (vs.length < 2) continue;
      tendons.push({ ...t, vertices: vs });
    }
    console.log("tendons (raw/normalized):", rawTendons.length, "/", tendons.length);

    const attribs = parseAttribsFromRawText(text);
    console.log("ATTRIB entities (raw text):", attribs.length);
    const groups = groupAttribsByInsert(attribs);
    console.log("ATTRIB groups (per-INSERT):", groups.length);

    const strandLabelInserts = [];
    for (const g of groups) {
      let strand = null, tendon = null, tx = null, ty = null;
      for (const a of g) {
        const tag = String(a.tag || "").toUpperCase();
        const val = sanitizeText(a.value || "");
        if (tag === "STRAND" && val) strand = val;
        if (tag === "TENDON" && val) {
          tendon = val;
          tx = a.x; ty = a.y;
        }
      }
      if (!strand && !tendon) continue;
      let label = "";
      if (tendon) label += tendon;
      if (strand) label += (label ? "  " : "") + strand + "s";
      if (!label) continue;
      strandLabelInserts.push({ x: tx ?? g[0].x ?? 0, y: ty ?? g[0].y ?? 0, label, strand, tendon });
    }
    console.log("strand-label blocks:", strandLabelInserts.length,
      strandLabelInserts.slice(0, 5).map(l => l.label));

    const chairLayerRe = /soporte|chair|px-hide|py-hide|fj-pt-text-[xy]1/i;
    const bg = [];
    let xrefCount = 0;
    for (const e of dxf.entities) {
      if (e.type === "INSERT") {
        if (e.name === "XREF") xrefCount++;
        if (isChairLikeInsert(e)) {
          if (e.position) bg.push({ kind: "point", x: e.position.x, y: e.position.y, color: "#ff8800" });
          continue;
        }
        const color = chairLayerRe.test(e.layer || "") ? "#ff8800" : "#888888";
        const children = expandInsert(e, dxf.blocks || {}, 0, color);
        for (const c of children) bg.push(c);
      } else {
        const d = entityToDrawable(e);
        if (d) {
          d.color = chairLayerRe.test(e.layer || "") ? "#ff8800" : "#888888";
          bg.push(d);
        }
      }
    }
    if (xrefCount) console.warn(`Found ${xrefCount} XREF insert(s). XREF contents are NOT in the DXF file.`);
    console.log("background entities:", bg.length);

    const axisLikeCount = bg.filter(isAxisLikeDrawable).length;
    console.log("axis-like drawables (long polylines > 10000 units):", axisLikeCount, "/", bg.length);

    const chairBlocks = dxf.entities.filter(isChairLikeInsert);
    const chairLines = [];
    for (const e of dxf.entities) {
      if (!isShortLine(e)) continue;
      const vs = normalizeVertices(e);
      if (vs.length < 2) continue;
      chairLines.push({ ...e, vertices: vs });
    }

    const rawChairs = [];
    for (const b of chairBlocks) {
      if (!b.position) continue;
      rawChairs.push({ kind: "block", handle: b.handle, x: b.position.x, y: b.position.y, layer: b.layer });
    }
    for (const l of chairLines) {
      rawChairs.push({
        kind: "line", handle: l.handle,
        x: (l.vertices[0].x + l.vertices[1].x) / 2,
        y: (l.vertices[0].y + l.vertices[1].y) / 2,
        layer: l.layer, dir: lineDir(l.vertices),
      });
    }

    const textCandidates = dxf.entities.filter(isNumericHeightText);
    const chairs = [];
    for (const rc of rawChairs) {
      let best = null, bestDist = Infinity;
      for (const t of textCandidates) {
        const tx = t.startPoint?.x, ty = t.startPoint?.y;
        if (tx == null || ty == null) continue;
        const d = Math.hypot(tx - rc.x, ty - rc.y);
        const adjusted = t.layer === rc.layer ? d * 0.5 : d;
        if (adjusted < bestDist) { bestDist = adjusted; best = t; }
      }
      const maxDist = rc.kind === "block" ? 300 : 800;
      if (best && bestDist < maxDist) {
        const h = parseFloat(String(best.text).replace(/[^\d.]/g, ""));
        chairs.push({ ...rc, height: h, textHandle: best.handle, textHeight: best.textHeight || 10 });
      }
    }
    const cleaned = chairs.filter(c => c.height > 1 && c.height < 2000);

    const heightCandidates = [];
    for (const e of dxf.entities) {
      if (e.type === "TEXT" && e.startPoint) {
        const m = String(e.text || "").match(/(\d+(?:\.\d+)?)/);
        if (m) {
          const v = parseFloat(m[1]);
          if (v >= 20 && v <= 500) heightCandidates.push({ x: e.startPoint.x, y: e.startPoint.y, value: v, textHeight: e.textHeight || 10 });
        }
      } else if (e.type === "MTEXT" && e.position) {
        const m = String(e.text || "").match(/(\d+(?:\.\d+)?)/);
        if (m) {
          const v = parseFloat(m[1]);
          if (v >= 20 && v <= 500) heightCandidates.push({ x: e.position.x, y: e.position.y, value: v, textHeight: e.height || 10 });
        }
      }
    }
    for (const a of attribs) {
      if (a.x == null || a.y == null) continue;
      const m = String(a.value || "").match(/(\d+(?:\.\d+)?)/);
      if (m) {
        const v = parseFloat(m[1]);
        if (v >= 20 && v <= 500) heightCandidates.push({ x: a.x, y: a.y, value: v, textHeight: 10 });
      }
    }
    console.log("height candidates:", heightCandidates.length);

    const anchoragePositions = [];
    const END_SNAP = 800;
    const CHAIR_COVER = 500;
    for (const e of dxf.entities) {
      if (e.type !== "INSERT" || !e.position) continue;
      if (isChairLikeInsert(e)) continue;
      let isNearEnd = false;
      for (const t of tendons) {
        const first = t.vertices[0];
        const last = t.vertices[t.vertices.length - 1];
        if (Math.hypot(e.position.x - first.x, e.position.y - first.y) < END_SNAP) { isNearEnd = true; break; }
        if (Math.hypot(e.position.x - last.x, e.position.y - last.y) < END_SNAP) { isNearEnd = true; break; }
      }
      if (!isNearEnd) continue;
      let covered = false;
      for (const c of cleaned) {
        if (Math.hypot(c.x - e.position.x, c.y - e.position.y) < CHAIR_COVER) { covered = true; break; }
      }
      if (covered) continue;
      anchoragePositions.push({ x: e.position.x, y: e.position.y });
    }
    console.log("anchorage positions:", anchoragePositions.length);

    const anchorageAnnotationsLocal = [];
    for (const a of anchoragePositions) {
      let best = null, bestDist = Infinity;
      for (const c of heightCandidates) {
        const d = Math.hypot(c.x - a.x, c.y - a.y);
        if (d < bestDist) { bestDist = d; best = c; }
      }
      if (best && bestDist < 2500) {
        anchorageAnnotationsLocal.push({ x: a.x, y: a.y, height: best.value, kind: "ANCHORAGE", textHeight: best.textHeight });
      }
    }
    console.log("anchorages with height:", anchorageAnnotationsLocal.length);

    const chairsByTendon = new Map();

    function addChairToTendon(t, c, proj) {
      const list = chairsByTendon.get(t.handle) || [];
      list.push({
        x: c.x, y: c.y, height: c.height, along: proj.along,
        chairHandle: c.handle, textHandle: c.textHandle, textHeight: c.textHeight,
        tendonVertices: t.vertices,
      });
      chairsByTendon.set(t.handle, list);
    }

    for (const c of cleaned) {
      const candidates = [];
      for (const t of tendons) {
        let bestScore = Infinity, bestD = Infinity;
        for (let s = 0; s < t.vertices.length - 1; s++) {
          const a = t.vertices[s], b = t.vertices[s + 1];
          const d = distToSegment(c.x, c.y, a, b);
          if (d > 400) continue;
          const tdx = b.x - a.x, tdy = b.y - a.y;
          const tL = Math.hypot(tdx, tdy) || 1;
          const dot = (c.kind === "line" && c.dir)
            ? Math.abs(c.dir.x * (tdx / tL) + c.dir.y * (tdy / tL))
            : 0;
          const score = dot * 500 + d;
          if (score < bestScore) { bestScore = score; bestD = d; }
        }
        if (bestD < Infinity) candidates.push({ t, score: bestScore, dist: bestD });
      }
      if (candidates.length === 0) continue;
      candidates.sort((a, b) => a.score - b.score);
      const primary = candidates[0];
      addChairToTendon(primary.t, c, projectOnPolyline(c.x, c.y, primary.t.vertices));
      for (let k = 1; k < candidates.length; k++) {
        const sec = candidates[k];
        if (sec.dist < 400 && Math.abs(sec.dist - primary.dist) < 200) {
          addChairToTendon(sec.t, c, projectOnPolyline(c.x, c.y, sec.t.vertices));
        } else {
          break;
        }
      }
    }

    for (const a of anchorageAnnotationsLocal) {
      let bestTendon = null, bestD = Infinity;
      for (const t of tendons) {
        const d = distToPolyline(a.x, a.y, t.vertices);
        if (d < bestD) { bestD = d; bestTendon = t; }
      }
      if (bestTendon && bestD < 2000) {
        const proj = projectOnPolyline(a.x, a.y, bestTendon.vertices);
        const list = chairsByTendon.get(bestTendon.handle) || [];
        list.push({ x: a.x, y: a.y, height: a.height, along: proj.along, chairHandle: "ANCHORAGE", textHandle: null, textHeight: a.textHeight, tendonVertices: bestTendon.vertices, isAnchorage: true, anchorageKind: a.kind });
        chairsByTendon.set(bestTendon.handle, list);
      }
    }

    for (const list of chairsByTendon.values()) list.sort((a, b) => a.along - b.along);

    const TRIM_GAP = 4500;
    for (const [handle, list] of chairsByTendon) {
      const kept = [];
      for (let i = 0; i < list.length; i++) {
        const prev = list[i - 1], next = list[i + 1];
        const gapPrev = prev ? list[i].along - prev.along : Infinity;
        const gapNext = next ? next.along - list[i].along : Infinity;
        if (Math.min(gapPrev, gapNext) <= TRIM_GAP) kept.push(list[i]);
      }
      chairsByTendon.set(handle, kept);
    }

    const annotations = [];
    for (const [, list] of chairsByTendon) {
      for (const c of list) {
        const verts = c.tendonVertices;
        let acc = 0, segAngle = 0;
        for (let i = 0; i < verts.length - 1; i++) {
          const a = verts[i], b = verts[i + 1];
          const segLen = Math.hypot(b.x - a.x, b.y - a.y);
          if (acc + segLen >= c.along) {
            segAngle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
            break;
          }
          acc += segLen;
        }
        if (segAngle > 90) segAngle -= 180;
        if (segAngle < -90) segAngle += 180;
        let textRot = segAngle + 90;
        if (textRot > 90) textRot -= 180;
        if (textRot < -90) textRot += 180;
        annotations.push({ x: c.x, y: c.y, height: c.height, textRot, textHandle: c.textHandle, textHeight: c.textHeight, isAnchorage: !!c.isAnchorage, anchorageKind: c.anchorageKind });
      }
    }

    const bgFiltered = bg.filter(d => {
      if (d.kind !== "text") return true;
      for (const a of annotations) {
        if (!a.textHandle) continue;
        if (Math.abs(d.x - a.x) < 500 && Math.abs(d.y - a.y) < 500 && d.text === String(a.height)) return false;
      }
      return true;
    });

    const strandLabelsWithTendon = [];
    for (const s of strandLabelInserts) {
      if (!isFinite(s.x) || !isFinite(s.y)) continue;
      let best = null, bestD = Infinity;
      for (const t of tendons) {
        const d = distToPolyline(s.x, s.y, t.vertices);
        if (d < bestD) { bestD = d; best = t; }
      }
      if (best && bestD < 5000) {
        strandLabelsWithTendon.push({ ...s, tendonHandle: best.handle });
      }
    }
    console.log("strand labels attached:", strandLabelsWithTendon.length);

    const tendonLengthMap = new Map();
    for (const t of tendons) tendonLengthMap.set(t.handle, polylineLength(t.vertices));

    const outPairs = [];
    for (let i = 0; i < tendons.length; i++) {
      const t1 = tendons[i];
      for (let j = i + 1; j < tendons.length; j++) {
        const t2 = tendons[j];
        for (let a = 0; a < t1.vertices.length - 1; a++) {
          for (let b = 0; b < t2.vertices.length - 1; b++) {
            const ip = segIntersect(t1.vertices[a], t1.vertices[a + 1], t2.vertices[b], t2.vertices[b + 1]);
            if (!ip) continue;
            const list1 = chairsByTendon.get(t1.handle);
            const list2 = chairsByTendon.get(t2.handle);
            if (!list1 || !list2 || list1.length === 0 || list2.length === 0) continue;
            const proj1 = projectOnPolyline(ip.x, ip.y, t1.vertices);
            const proj2 = projectOnPolyline(ip.x, ip.y, t2.vertices);
            const h1 = interpolateHeight(list1, proj1.along);
            const h2 = interpolateHeight(list2, proj2.along);
            if (!h1 || !h2) continue;
            const len1 = tendonLengthMap.get(t1.handle) || 0;
            const len2 = tendonLengthMap.get(t2.handle) || 0;
            if (!h1.before && proj1.along >= 500) continue;
            if (!h1.after && proj1.along <= len1 - 500) continue;
            if (!h2.before && proj2.along >= 500) continue;
            if (!h2.after && proj2.along <= len2 - 500) continue;

            const top = h1.height > h2.height
              ? { tendon: t1, height: h1.height, dir: lineDir(t1.vertices.slice(a, a + 2)) }
              : { tendon: t2, height: h2.height, dir: lineDir(t2.vertices.slice(b, b + 2)) };
            const bottom = h1.height > h2.height
              ? { tendon: t2, height: h2.height, dir: lineDir(t2.vertices.slice(b, b + 2)) }
              : { tendon: t1, height: h1.height, dir: lineDir(t1.vertices.slice(a, a + 2)) };

            outPairs.push({ x: ip.x, y: ip.y, topTendon: top.tendon.handle, topHeight: top.height, topDir: top.dir, bottomTendon: bottom.tendon.handle, bottomHeight: bottom.height, bottomDir: bottom.dir, gap: Math.abs(top.height - bottom.height) });
          }
        }
      }
    }

    setPairs(outPairs);
    setSelected(-1);
    setInfo(`Chairs: ${cleaned.length} | Anchorages: ${anchorageAnnotationsLocal.length} | Labels: ${strandLabelsWithTendon.length} | Tendons: ${tendons.length} | Crossings: ${outPairs.length}`);
    setBgEntities(bgFiltered);
    setChairAnnotations(annotations);
    setAnchorageAnnotations(anchorageAnnotationsLocal);
    setTendonPaths(tendons.map(t => t.vertices.map(v => ({ x: v.x, y: v.y }))));
    setStrandLabels(strandLabelsWithTendon);
    setShowTable(false);

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const t of tendons) for (const v of t.vertices) {
      if (v.x < minX) minX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.x > maxX) maxX = v.x;
      if (v.y > maxY) maxY = v.y;
    }
    if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 100; maxY = 100; }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const w = Math.max(maxX - minX, 100), h = Math.max(maxY - minY, 100);
    const canvasW = canvasRef.current?.clientWidth || 1000;
    const canvasH = canvasRef.current?.clientHeight || 600;
    const scale = Math.min(canvasW / w, canvasH / h) * 0.9;
    const newView = { cx, cy, scale };
    setView(newView);
    setInitialView(newView);
  };

  // ---------- shared DXF builder (R12 with VPORT) ----------
  const buildAnalysisDxf = (backgroundMode) => {
    const TICK_UNITS = 600;
    const half = TICK_UNITS / 2;
    const TEXT_H = 50;

    const vc = pairs[0] || { x: 0, y: 0 };
    const vx = vc.x;
    const vy = vc.y;
    const vh = 50000;

    const lines = [];
    const emit = (code, value) => {
      lines.push(String(code));
      lines.push(String(value));
    };

    emit(0, "SECTION");
    emit(2, "HEADER");
    emit(9, "$ACADVER");
    emit(1, "AC1009");
    emit(0, "ENDSEC");

    emit(0, "SECTION");
    emit(2, "TABLES");
    emit(0, "TABLE");
    emit(2, "VPORT");
    emit(70, 1);
    emit(0, "VPORT");
    emit(2, "*ACTIVE");
    emit(70, 0);
    emit(10, 0);
    emit(20, 0);
    emit(11, 1);
    emit(21, 1);
    emit(12, vx);
    emit(22, vy);
    emit(13, 0);
    emit(23, 0);
    emit(14, 10);
    emit(24, 10);
    emit(15, 10);
    emit(25, 10);
    emit(16, 0);
    emit(26, 0);
    emit(36, 1);
    emit(17, 0);
    emit(27, 0);
    emit(37, 0);
    emit(40, vh);
    emit(41, 1);
    emit(42, 50);
    emit(43, 0);
    emit(44, 0);
    emit(50, 0);
    emit(51, 0);
    emit(71, 0);
    emit(72, 100);
    emit(73, 1);
    emit(74, 3);
    emit(75, 0);
    emit(76, 0);
    emit(77, 0);
    emit(78, 0);
    emit(0, "ENDTAB");
    emit(0, "ENDSEC");

    emit(0, "SECTION");
    emit(2, "ENTITIES");

    if (backgroundMode === "all") {
      for (const d of bgEntities) {
        if (d.kind === "poly") {
          for (let i = 0; i < d.pts.length - 1; i++) {
            emit(0, "LINE");
            emit(8, "BACKGROUND");
            emit(62, 8);
            emit(10, d.pts[i].x);
            emit(20, d.pts[i].y);
            emit(30, 0);
            emit(11, d.pts[i + 1].x);
            emit(21, d.pts[i + 1].y);
            emit(31, 0);
          }
        } else if (d.kind === "circle") {
          emit(0, "CIRCLE");
          emit(8, "BACKGROUND");
          emit(62, 8);
          emit(10, d.x);
          emit(20, d.y);
          emit(30, 0);
          emit(40, d.r);
        } else if (d.kind === "arc") {
          emit(0, "ARC");
          emit(8, "BACKGROUND");
          emit(62, 8);
          emit(10, d.x);
          emit(20, d.y);
          emit(30, 0);
          emit(40, d.r);
          emit(50, d.start * 180 / Math.PI);
          emit(51, d.end * 180 / Math.PI);
        } else if (d.kind === "text") {
          if (!d.text) continue;
          emit(0, "TEXT");
          emit(8, "BACKGROUND");
          emit(62, 8);
          emit(10, d.x);
          emit(20, d.y);
          emit(30, 0);
          emit(40, Math.max(1, d.h));
          emit(1, d.text);
          emit(50, d.rot || 0);
        }
      }
    } else if (backgroundMode === "axes") {
      for (const d of bgEntities) {
        if (!isAxisLikeDrawable(d)) continue;
        for (let i = 0; i < d.pts.length - 1; i++) {
          emit(0, "LINE");
          emit(8, "AXIS");
          emit(62, 8);
          emit(10, d.pts[i].x);
          emit(20, d.pts[i].y);
          emit(30, 0);
          emit(11, d.pts[i + 1].x);
          emit(21, d.pts[i + 1].y);
          emit(31, 0);
        }
      }
    }

    for (const path of tendonPaths) {
      if (path.length < 2) continue;
      for (let i = 0; i < path.length - 1; i++) {
        emit(0, "LINE");
        emit(8, "TENDON");
        emit(62, 8);
        emit(10, path[i].x);
        emit(20, path[i].y);
        emit(30, 0);
        emit(11, path[i + 1].x);
        emit(21, path[i + 1].y);
        emit(31, 0);
      }
    }

    for (const p of pairs) {
      if (!p.topDir) continue;
      const dx = p.topDir.x, dy = p.topDir.y;
      emit(0, "LINE");
      emit(8, "TOP_TENDON_CROSSING");
      emit(62, 3);
      emit(10, p.x - dx * half);
      emit(20, p.y - dy * half);
      emit(30, 0);
      emit(11, p.x + dx * half);
      emit(21, p.y + dy * half);
      emit(31, 0);
    }

    for (const a of chairAnnotations) {
      if (a.isAnchorage) continue;
      emit(0, "TEXT");
      emit(8, "CHAIR_HEIGHT");
      emit(62, 4);
      emit(10, a.x);
      emit(20, a.y);
      emit(30, 0);
      emit(40, TEXT_H);
      emit(1, String(Math.round(a.height)));
      emit(50, -(a.textRot || 0));
    }

    for (const s of strandLabels) {
      emit(0, "TEXT");
      emit(8, "STRAND_LABEL");
      emit(62, 2);
      emit(10, s.x);
      emit(20, s.y);
      emit(30, 0);
      emit(40, TEXT_H);
      emit(1, s.label);
      emit(50, 0);
    }

    for (const a of anchorageAnnotations) {
      emit(0, "TEXT");
      emit(8, "ANCHORAGE");
      emit(62, 6);
      emit(10, a.x);
      emit(20, a.y);
      emit(30, 0);
      emit(40, TEXT_H);
      emit(1, String(Math.round(a.height)));
      emit(50, 0);
    }

    emit(0, "ENDSEC");
    emit(0, "EOF");

    return lines.join("\n") + "\n";
  };

  // ---------- downloads with original filename ----------
  const downloadAnalysisWithAxesDxf = () => {
    if (pairs.length === 0) return;
    const content = buildAnalysisDxf("axes");
    downloadDxf(`${originalFileName || "drawing"}-analysis-axes.dxf`, content);
  };

  const downloadEverythingDxf = () => {
    if (pairs.length === 0) return;
    const content = buildAnalysisDxf("all");
    downloadDxf(`${originalFileName || "drawing"}-everything.dxf`, content);
  };

  // ---------- DRAW ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = "#1a1a1a";
    ctx.fillRect(0, 0, w, h);

    const { cx, cy, scale } = view;
    const toScreenX = (x) => (x - cx) * scale + w / 2;
    const toScreenY = (y) => -(y - cy) * scale + h / 2;

    for (const d of bgEntities) {
      const color = d.color || "#888888";
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1;

      if (d.kind === "poly") {
        ctx.beginPath();
        ctx.moveTo(toScreenX(d.pts[0].x), toScreenY(d.pts[0].y));
        for (let i = 1; i < d.pts.length; i++) ctx.lineTo(toScreenX(d.pts[i].x), toScreenY(d.pts[i].y));
        ctx.stroke();
      } else if (d.kind === "circle") {
        ctx.beginPath();
        ctx.arc(toScreenX(d.x), toScreenY(d.y), d.r * scale, 0, Math.PI * 2);
        ctx.stroke();
      } else if (d.kind === "arc") {
        ctx.beginPath();
        ctx.arc(toScreenX(d.x), toScreenY(d.y), d.r * scale, -d.start, -d.end, true);
        ctx.stroke();
      } else if (d.kind === "text") {
        if (!d.text) continue;
        const fontPx = Math.max(6, d.h * scale);
        if (fontPx > 3) {
          ctx.save();
          const sx = toScreenX(d.x), sy = toScreenY(d.y);
          ctx.translate(sx, sy);
          let r = d.rot || 0;
          while (r > 90) r -= 180;
          while (r < -90) r += 180;
          if (r) ctx.rotate(-r * Math.PI / 180);
          ctx.font = `${fontPx}px sans-serif`;
          ctx.fillText(d.text, 0, 0);
          ctx.restore();
        }
      } else if (d.kind === "point") {
        ctx.fillRect(toScreenX(d.x) - 2, toScreenY(d.y) - 2, 4, 4);
      }
    }

    ctx.strokeStyle = "#cccccc";
    ctx.lineWidth = 1.5;
    for (const path of tendonPaths) {
      if (path.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(toScreenX(path[0].x), toScreenY(path[0].y));
      for (let i = 1; i < path.length; i++) ctx.lineTo(toScreenX(path[i].x), toScreenY(path[i].y));
      ctx.stroke();
    }

    const TICK_UNITS = 300;
    const tickPx = TICK_UNITS * scale;
    ctx.strokeStyle = "#00cc00";
    ctx.lineWidth = 2;
    for (const p of pairs) {
      if (!p.topDir) continue;
      const sx = toScreenX(p.x), sy = toScreenY(p.y);
      const dx = p.topDir.x, dy = -p.topDir.y;
      ctx.beginPath();
      ctx.moveTo(sx - tickPx * dx, sy - tickPx * dy);
      ctx.lineTo(sx + tickPx * dx, sy + tickPx * dy);
      ctx.stroke();
    }

    ctx.fillStyle = "#88ccff";
    for (const a of chairAnnotations) {
      if (a.isAnchorage) continue;
      const fontPx = Math.max(6, Math.min(14, a.textHeight * scale));
      const sx = toScreenX(a.x), sy = toScreenY(a.y);
      ctx.save();
      ctx.translate(sx + 8, sy - 8);
      if (a.textRot) ctx.rotate(-a.textRot * Math.PI / 180);
      ctx.font = `${fontPx}px sans-serif`;
      ctx.fillText(String(a.height), 0, 0);
      ctx.restore();
    }

    for (const a of anchorageAnnotations) {
      const sx = toScreenX(a.x), sy = toScreenY(a.y);
      ctx.fillStyle = "#ff66cc";
      ctx.beginPath();
      ctx.arc(sx, sy, 3, 0, Math.PI * 2);
      ctx.fill();
      const fontPx = Math.max(8, Math.min(14, 180 * scale));
      ctx.save();
      ctx.translate(sx + 10, sy - 10);
      ctx.font = `${fontPx}px sans-serif`;
      ctx.fillText(String(a.height), 0, 0);
      ctx.restore();
    }

    ctx.fillStyle = "#66ff99";
    for (const s of strandLabels) {
      const sx = toScreenX(s.x), sy = toScreenY(s.y);
      ctx.save();
      ctx.translate(sx + 14, sy + 14);
      ctx.font = "bold 11px sans-serif";
      ctx.fillText(s.label, 0, 0);
      ctx.restore();
    }
  }, [view, tendonPaths, pairs, bgEntities, chairAnnotations, anchorageAnnotations, strandLabels]);

  // ---------- WHEEL ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const w = rect.width, h = rect.height;
      setView(v => {
        const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
        const newScale = Math.max(0.001, Math.min(200, v.scale * factor));
        const wx = v.cx + (mx - w / 2) / v.scale;
        const wy = v.cy - (my - h / 2) / v.scale;
        return { scale: newScale, cx: wx - (mx - w / 2) / newScale, cy: wy + (my - h / 2) / newScale };
      });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  // ---------- PAN (mouse + touch + pinch) ----------
  const onPointerDown = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture(e.pointerId);
    if (!dragRef.current) dragRef.current = {};
    dragRef.current[e.pointerId] = { x: e.clientX, y: e.clientY };
  };

  const onPointerMove = (e) => {
    const drag = dragRef.current;
    if (!drag || !drag[e.pointerId]) return;
    const pointers = Object.keys(drag);
    if (pointers.length === 1) {
      const prev = drag[e.pointerId];
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      drag[e.pointerId] = { x: e.clientX, y: e.clientY };
      setView(v => ({ ...v, cx: v.cx - dx / v.scale, cy: v.cy + dy / v.scale }));
    } else if (pointers.length === 2) {
      drag[e.pointerId] = { x: e.clientX, y: e.clientY };
      const pts = Object.values(drag);
      const p1 = pts[0], p2 = pts[1];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (!pinchRef.current) {
        pinchRef.current = { dist, cx: view.cx, cy: view.cy, scale: view.scale };
        return;
      }
      const factor = dist / pinchRef.current.dist;
      const newScale = Math.max(0.001, Math.min(200, pinchRef.current.scale * factor));
      const canvas = canvasRef.current;
      const rect = canvas.getBoundingClientRect();
      const midX = (p1.x + p2.x) / 2 - rect.left;
      const midY = (p1.y + p2.y) / 2 - rect.top;
      const w = rect.width, h = rect.height;
      const wx = pinchRef.current.cx + (midX - w / 2) / pinchRef.current.scale;
      const wy = pinchRef.current.cy - (midY - h / 2) / pinchRef.current.scale;
      setView({
        scale: newScale,
        cx: wx - (midX - w / 2) / newScale,
        cy: wy + (midY - h / 2) / newScale,
      });
    }
  };

  const onPointerUp = (e) => {
    if (dragRef.current) {
      delete dragRef.current[e.pointerId];
      if (Object.keys(dragRef.current).length === 0) dragRef.current = null;
      if (Object.keys(dragRef.current || {}).length < 2) pinchRef.current = null;
    }
  };

  const zoomTo = (p) => {
    setSelected(pairs.indexOf(p));
    setView(v => ({ ...v, cx: p.x, cy: p.y, scale: Math.max(v.scale, 1) }));
  };

  const resetView = () => { if (initialView) setView(initialView); };

  // ---------- resize (RAF-debounced) ----------
  useEffect(() => {
    const onResize = () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        setView(v => ({ ...v }));
      });
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  return (
    <div style={{ padding: "clamp(8px, 2vw, 20px)", fontFamily: "sans-serif" }}>
      <h1 style={{ fontSize: "clamp(16px, 4vw, 24px)", margin: "0 0 8px" }}>
        PT Slab — Tendon Crossings
      </h1>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 8 }}>
        <input type="file" accept=".dxf" onChange={handleFile} />
        <button onClick={resetView} disabled={!initialView}>Reset zoom</button>
        <button onClick={downloadAnalysisWithAxesDxf} disabled={pairs.length === 0}>
          Download analysis + axes
        </button>
        <button onClick={downloadEverythingDxf} disabled={pairs.length === 0}>
          Download everything
        </button>
      </div>

      <p style={{ color: "#555", margin: "4px 0", fontSize: 13 }}>{info}</p>

      <canvas
        ref={canvasRef}
        style={{
          width: "90%",
          height: "70vh",
          minHeight: 400,
          maxHeight: 900,
          border: "1px solid #ccc",
          display: "block",
          cursor: "grab",
          touchAction: "none",
          margin: "0 auto",
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />

      {pairs.length > 0 && (
        <div style={{ textAlign: "center", marginTop: 10 }}>
          <button onClick={() => setShowTable(s => !s)}>
            {showTable ? "Hide table" : "Show table"}
          </button>
        </div>
      )}

      {showTable && pairs.length > 0 && (
        <div style={{ maxHeight: 400, overflow: "auto", marginTop: 10 }}>
          <table border={1} cellPadding={6} style={{ borderCollapse: "collapse", fontSize: 13 }}>
            <thead style={{ background: "#eee", position: "sticky", top: 0 }}>
              <tr>
                <th>#</th><th>X</th><th>Y</th>
                <th>Top tendon</th><th>Top height</th>
                <th>Bottom tendon</th><th>Bottom height</th>
                <th>Gap</th>
              </tr>
            </thead>
            <tbody>
              {pairs.map((p, i) => (
                <tr key={i} onClick={() => zoomTo(p)}
                  style={{ cursor: "pointer", background: i === selected ? "#fff4b3" : "transparent" }}>
                  <td>{i}</td>
                  <td>{p.x.toFixed(1)}</td>
                  <td>{p.y.toFixed(1)}</td>
                  <td>{p.topTendon}</td>
                  <td>{p.topHeight.toFixed(1)}</td>
                  <td>{p.bottomTendon}</td>
                  <td>{p.bottomHeight.toFixed(1)}</td>
                  <td>{p.gap.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
