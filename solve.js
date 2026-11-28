// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// Returns exactly makefun-diff 1.0.0's answer for every input, faster:
//  - each distinct line is mapped once to a small integer id (one Map pass
//    over both texts); the Myers search then compares integers, not strings,
//    and never builds a per-line string the way tokenize() does.
//  - the Myers search keeps its V rows in typed arrays (value = x + 2, so 0
//    means "no path", no per-cell fill and no per-cell object). It is the
//    same forward greedy search the reference runs (same d/k order, same
//    deletion-wins tie-break, same edge bounds, no diagonal pruning), so the
//    first path to reach both ends is the same path.
//  - the edit script is rebuilt by walking back from the final cell and
//    re-deriving each step's parent choice from the stored V rows, which
//    reproduces the reference's component runs exactly (consecutive moves of
//    one kind merge, a snake between them stays a kept run).
//  - the patch is rendered straight from the split parts (a line is its part
//    plus a newline unless it is the bare last line), so no line string is
//    ever rebuilt.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** Split a text into lines: parts cut at '\n', last = parts.length - 1, count = line count. */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = parts[last] === '' ? last : last + 1;
  return { parts, last, count };
}

/**
 * Map the lines of both texts to integer ids, shared between the texts so
 * the same line gets the same id in both. A line's id is its part, except
 * the bare last line of a text, which is keyed with a leading NUL so it
 * never equals the same part with a newline.
 */
function buildIds(oldText, newText) {
  const map = new Map();
  let next = 0;
  const o = splitLines(oldText);
  const w = splitLines(newText);
  const a = new Int32Array(o.count);
  const b = new Int32Array(w.count);
  for (let i = 0; i < o.last; i++) {
    const s = o.parts[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    a[i] = id;
  }
  if (o.count > o.last) {
    const s = '\x00' + o.parts[o.last];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    a[o.last] = id;
  }
  for (let i = 0; i < w.last; i++) {
    const s = w.parts[i];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    b[i] = id;
  }
  if (w.count > w.last) {
    const s = '\x00' + w.parts[w.last];
    let id = map.get(s);
    if (id === undefined) {
      id = next++;
      map.set(s, id);
    }
    b[w.last] = id;
  }
  return { a, b, o, w };
}

/**
 * The runs of the edit script of aa into bb: [{ kind, count }], kind 0 kept,
 * 1 deleted, 2 inserted. The reference's forward greedy Myers search, on
 * integer ids, with its V rows kept for the walk back.
 */
function myersRuns(aa, bb) {
  const oldLen = aa.length;
  const newLen = bb.length;
  if (oldLen === 0 && newLen === 0) return [];
  // Flat V: one Int32Array, row d starts at d*(d+1)/2, length d+1, value x+2 (0 = no path).
  let V = new Int32Array(1 << 20);
  const rowOff = [0];
  const ensure = (cells) => {
    if (cells <= V.length) return;
    let cap = V.length;
    while (cap < cells) cap *= 2;
    const nv = new Int32Array(cap);
    nv.set(V);
    V = nv;
  };
  // d = 0: initial snake
  let x = -1;
  let y = -1;
  while (x + 1 < oldLen && y + 1 < newLen && aa[x + 1] === bb[y + 1]) {
    x++;
    y++;
  }
  V[0] = x + 2;
  if (x + 1 >= oldLen && y + 1 >= newLen) {
    return x >= 0 ? [{ kind: KEEP, count: x + 1 }] : [];
  }
  const kFinal = oldLen - newLen;
  const maxEdit = oldLen + newLen;
  let D = -1;
  for (let d = 1; d <= maxEdit; d++) {
    const prevBase = rowOff[d - 1];
    const curBase = (d * (d + 1)) >> 1;
    ensure(curBase + d + 1);
    rowOff.push(curBase);
    let done = false;
    // j = 0: only the insertion candidate (k = -d)
    {
      const k = -d;
      const ps = V[prevBase];
      if (ps !== 0) {
        const px = ps - 2;
        if (px - k < newLen) {
          let xx = px;
          let yy = px - k;
          while (xx + 1 < oldLen && yy + 1 < newLen && aa[xx + 1] === bb[yy + 1]) {
            xx++;
            yy++;
          }
          V[curBase] = xx + 2;
          if (xx + 1 >= oldLen && yy + 1 >= newLen) {
            D = d;
            done = true;
          }
        }
      }
    }
    if (!done) {
      for (let j = 1; j < d; j++) {
        const k = 2 * j - d;
        const pDel = V[prevBase + j - 1];
        const pIns = V[prevBase + j];
        let byDel = -2;
        let byIns = -2;
        if (pDel !== 0) {
          const px = pDel - 2;
          if (px + 1 < oldLen) byDel = px + 1;
        }
        if (pIns !== 0) {
          const px = pIns - 2;
          if (px - k < newLen) byIns = px;
        }
        if (byDel === -2 && byIns === -2) continue;
        const nx = byDel >= byIns ? byDel : byIns;
        let xx = nx;
        let yy = nx - k;
        while (xx + 1 < oldLen && yy + 1 < newLen && aa[xx + 1] === bb[yy + 1]) {
          xx++;
          yy++;
        }
        V[curBase + j] = xx + 2;
        if (xx + 1 >= oldLen && yy + 1 >= newLen) {
          D = d;
          done = true;
          break;
        }
      }
    }
    if (!done) {
      // j = d: only the deletion candidate (k = d)
      const k = d;
      const ps = V[prevBase + d - 1];
      if (ps !== 0) {
        const px = ps - 2;
        if (px + 1 < oldLen) {
          const nx = px + 1;
          let xx = nx;
          let yy = nx - k;
          while (xx + 1 < oldLen && yy + 1 < newLen && aa[xx + 1] === bb[yy + 1]) {
            xx++;
            yy++;
          }
          V[curBase + d] = xx + 2;
          if (xx + 1 >= oldLen && yy + 1 >= newLen) {
            D = d;
            done = true;
          }
        }
      }
    }
    if (done) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  // Walk back from (D, kFinal), re-deriving each step's parent choice.
  const rev = [];
  let curK = kFinal;
  for (let dd = D; dd >= 1; dd--) {
    const curBase = rowOff[dd];
    const prevBase = rowOff[dd - 1];
    const j = (curK + dd) >> 1;
    const xEnd = V[curBase + j] - 2;
    let byDel = -2;
    let byIns = -2;
    if (j - 1 >= 0) {
      const ps = V[prevBase + j - 1];
      if (ps !== 0) {
        const px = ps - 2;
        if (px + 1 < oldLen) byDel = px + 1;
      }
    }
    if (j <= dd - 1) {
      const ps = V[prevBase + j];
      if (ps !== 0) {
        const px = ps - 2;
        if (px - curK < newLen) byIns = px;
      }
    }
    let isDel;
    let postX;
    if (byDel >= byIns) {
      isDel = true;
      postX = byDel;
    } else {
      isDel = false;
      postX = byIns;
    }
    const snake = xEnd - postX;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DEL : INS, count: 1 });
    curK = isDel ? curK - 1 : curK + 1;
  }
  const x0 = V[0] - 2;
  if (x0 >= 0) rev.push({ kind: KEEP, count: x0 + 1 });
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const lastR = runs[runs.length - 1];
    if (lastR !== undefined && lastR.kind === r.kind) lastR.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and '%' when it had none. */
function written(op, parts, last, i) {
  return i < last ? `${op}${parts[i]}\n` : `${op}${parts[i]}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const { a, b, o, w } = buildIds(input.old, input.new);
  const n = o.count;
  const m = w.count;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let ol = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      ol += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== ol || c.p + c.ins !== p) {
      c = { o: ol, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      ol += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', o.parts, o.last, at));
      for (let i = 0; i < c.dels; i++) out.push(written('-', o.parts, o.last, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written('+', w.parts, w.last, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', o.parts, o.last, at));
  }
  return out.join('');
}
