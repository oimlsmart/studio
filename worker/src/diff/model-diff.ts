export interface DiffSummary {
  added: number;
  removed: number;
  changed: number;
  moved: number;
  unchanged: number;
}

export interface PrimmelModelDiffReport {
  engine: 'primmel-model-diff';
  empty: boolean;
  summary: DiffSummary;
  byTier: Record<string, unknown>;
  added: unknown[];
  removed: unknown[];
  changed: unknown[];
  moved: unknown[];
  clauseDrift: unknown[];
  warnings: string[];
  reportText: string;
}

export interface TextDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface TextFallbackDiffReport {
  engine: 'text-fallback';
  empty: boolean;
  summary: DiffSummary;
  hunks: TextDiffHunk[];
  reportText: string;
  parseWarnings: string[];
}

export type ModelDiffReport = PrimmelModelDiffReport | TextFallbackDiffReport;

export interface DiffModelsOptions {
  aLabel?: string;
  bLabel?: string;
}

interface PrimmelLoadModule {
  load?: (source: string, options?: { strict?: boolean }) => unknown;
  loadWithIssues?: (
    source: string,
    options?: { strict?: boolean },
  ) => { standard: unknown; issues?: Array<{ severity?: string; message?: string }> };
  diffStandards?: (
    a: unknown,
    b: unknown,
    options?: { aLabel?: string; bLabel?: string },
  ) => {
    empty: boolean;
    added: unknown[];
    removed: unknown[];
    changed: unknown[];
    moved: unknown[];
    unchanged: number;
    byTier: Record<string, unknown>;
    clauseDrift: unknown[];
    warnings: string[];
  };
  formatDiffReport?: (diff: unknown) => string;
}

interface DiffOp {
  type: 'equal' | 'remove' | 'add';
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
}

function computeLineOps(linesA: string[], linesB: string[]): DiffOp[] {
  const n = linesA.length;
  const m = linesB.length;

  // For very large files where O(N*M) DP would be too big, trim common prefix/suffix first.
  let prefix = 0;
  while (prefix < n && prefix < m && linesA[prefix] === linesB[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    linesA[n - 1 - suffix] === linesB[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'equal', line: linesA[i], oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const midA = linesA.slice(prefix, n - suffix);
  const midB = linesB.slice(prefix, m - suffix);
  const midN = midA.length;
  const midM = midB.length;

  if (midN === 0 && midM === 0) {
    // identical
  } else if (midN * midM <= 2_000_000) {
    // Standard LCS DP on the differing middle window
    const width = midM + 1;
    const dp = new Int32Array((midN + 1) * width);
    for (let i = midN - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = midM - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < midN && j < midM) {
      if (midA[i] === midB[j]) {
        ops.push({
          type: 'equal',
          line: midA[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ type: 'remove', line: midA[i], oldLineNo: prefix + i + 1 });
        i += 1;
      } else {
        ops.push({ type: 'add', line: midB[j], newLineNo: prefix + j + 1 });
        j += 1;
      }
    }
    while (i < midN) {
      ops.push({ type: 'remove', line: midA[i], oldLineNo: prefix + i + 1 });
      i += 1;
    }
    while (j < midM) {
      ops.push({ type: 'add', line: midB[j], newLineNo: prefix + j + 1 });
      j += 1;
    }
  } else {
    // Deterministic fallback for huge diverging inputs
    for (let i = 0; i < midN; i += 1) {
      ops.push({ type: 'remove', line: midA[i], oldLineNo: prefix + i + 1 });
    }
    for (let j = 0; j < midM; j += 1) {
      ops.push({ type: 'add', line: midB[j], newLineNo: prefix + j + 1 });
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const idxA = n - suffix + k;
    const idxB = m - suffix + k;
    ops.push({
      type: 'equal',
      line: linesA[idxA],
      oldLineNo: idxA + 1,
      newLineNo: idxB + 1,
    });
  }

  return ops;
}

function buildTextFallbackDiff(
  sourceA: string,
  sourceB: string,
  options: DiffModelsOptions | undefined,
  parseWarnings: string[],
): TextFallbackDiffReport {
  const aLabel = options?.aLabel || 'model-a';
  const bLabel = options?.bLabel || 'model-b';

  const normalizedA = sourceA.replace(/\r\n/g, '\n');
  const normalizedB = sourceB.replace(/\r\n/g, '\n');

  const linesA = normalizedA.length === 0 ? [] : normalizedA.split('\n');
  const linesB = normalizedB.length === 0 ? [] : normalizedB.split('\n');

  const ops = computeLineOps(linesA, linesB);

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const op of ops) {
    if (op.type === 'add') added += 1;
    else if (op.type === 'remove') removed += 1;
    else unchanged += 1;
  }

  const hunks: TextDiffHunk[] = [];
  const contextLines = 2;
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === 'equal') {
      idx += 1;
      continue;
    }
    const start = Math.max(0, idx - contextLines);
    let end = idx;
    while (end < ops.length) {
      if (ops[end].type !== 'equal') {
        end += 1;
        continue;
      }
      // Look ahead for another non-equal within 2 * contextLines
      let nextChange = -1;
      for (let k = end; k < Math.min(ops.length, end + contextLines * 2 + 1); k += 1) {
        if (ops[k].type !== 'equal') {
          nextChange = k;
          break;
        }
      }
      if (nextChange !== -1) {
        end = nextChange + 1;
      } else {
        end = Math.min(ops.length, end + contextLines);
        break;
      }
    }

    const slice = ops.slice(start, end);
    let oldStart = 1;
    let newStart = 1;
    for (const op of slice) {
      if (op.oldLineNo !== undefined) {
        oldStart = op.oldLineNo;
        break;
      }
    }
    for (const op of slice) {
      if (op.newLineNo !== undefined) {
        newStart = op.newLineNo;
        break;
      }
    }

    let oldLines = 0;
    let newLines = 0;
    const hunkLines: string[] = [];
    for (const op of slice) {
      if (op.type === 'equal') {
        oldLines += 1;
        newLines += 1;
        hunkLines.push(` ${op.line}`);
      } else if (op.type === 'remove') {
        oldLines += 1;
        hunkLines.push(`-${op.line}`);
      } else {
        newLines += 1;
        hunkLines.push(`+${op.line}`);
      }
    }

    hunks.push({ oldStart, oldLines, newStart, newLines, lines: hunkLines });
    idx = end;
  }

  const empty = hunks.length === 0;
  const reportParts: string[] = [`--- ${aLabel}`, `+++ ${bLabel}`];
  if (empty) {
    reportParts.push('No differences found.');
  } else {
    for (const hunk of hunks) {
      reportParts.push(
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      );
      reportParts.push(...hunk.lines);
    }
  }

  return {
    engine: 'text-fallback',
    empty,
    summary: {
      added,
      removed,
      changed: 0,
      moved: 0,
      unchanged,
    },
    hunks,
    reportText: reportParts.join('\n'),
    parseWarnings,
  };
}

export async function diffRecommendationModels(
  sourceA: string,
  sourceB: string,
  options?: DiffModelsOptions,
): Promise<ModelDiffReport> {
  const parseWarnings: string[] = [];

  let primmel: PrimmelLoadModule | null = null;
  let modelDiffMod: PrimmelLoadModule | null = null;

  try {
    primmel = (await import('@primmel/primmel')) as PrimmelLoadModule;
  } catch {
    parseWarnings.push('@primmel/primmel is not installed; using text-fallback diff.');
  }

  if (primmel) {
    try {
      modelDiffMod = (await import('@primmel/primmel/model-diff')) as PrimmelLoadModule;
    } catch {
      modelDiffMod = primmel;
    }
  }

  const diffStandards = modelDiffMod?.diffStandards ?? primmel?.diffStandards;
  const formatDiffReport = modelDiffMod?.formatDiffReport ?? primmel?.formatDiffReport;

  if (primmel && typeof diffStandards === 'function' && typeof formatDiffReport === 'function') {
    const parseSide = (label: string, src: string): unknown | null => {
      if (!src || !src.trim()) {
        parseWarnings.push(`${label}: source is empty.`);
        return null;
      }
      try {
        if (typeof primmel?.loadWithIssues === 'function') {
          const res = primmel.loadWithIssues(src, { strict: false });
          const errors = (res.issues ?? []).filter((i) => i.severity === 'error');
          if (errors.length > 0) {
            parseWarnings.push(
              `${label}: parse errors (${errors.map((e) => e.message).join('; ')}).`,
            );
            return null;
          }
          return res.standard;
        }
        if (typeof primmel?.load === 'function') {
          return primmel.load(src, { strict: false });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        parseWarnings.push(`${label}: ${msg}`);
      }
      return null;
    };

    const stdA = parseSide(options?.aLabel || 'sourceA', sourceA);
    const stdB = parseSide(options?.bLabel || 'sourceB', sourceB);

    if (stdA && stdB) {
      const diff = diffStandards(stdA, stdB, {
        aLabel: options?.aLabel,
        bLabel: options?.bLabel,
      });

      // Also compare package { ... } and metadata { ... } header blocks which
      // loadWithIssues strips from Standard so manifest edits are never missed.
      const extractHeaderBlock = (src: string, keyword: 'package' | 'metadata'): string | null => {
        const re = new RegExp(`(?:^|\\n)\\s*${keyword}\\s*\\{`);
        const m = re.exec(src);
        if (!m) return null;
        let depth = 0;
        let inStr = false;
        const start = m.index + m[0].length - 1;
        for (let i = start; i < src.length; i += 1) {
          const ch = src[i];
          if (inStr) {
            if (ch === '\\') {
              i += 1;
              continue;
            }
            if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') {
            inStr = true;
          } else if (ch === '{') {
            depth += 1;
          } else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
              return src.slice(start, i + 1).replace(/\s+/g, ' ').trim();
            }
          }
        }
        return null;
      };

      const extraAdded = [...diff.added];
      const extraRemoved = [...diff.removed];
      const extraChanged = [...diff.changed];
      const extraNotes: string[] = [];

      for (const block of ['package', 'metadata'] as const) {
        const aBlock = extractHeaderBlock(sourceA, block);
        const bBlock = extractHeaderBlock(sourceB, block);
        if (aBlock === bBlock) continue;
        if (aBlock === null && bBlock !== null) {
          extraAdded.push({ key: `${block}:manifest`, id: block, kind: block, tier: 'foundations' });
          extraNotes.push(`+ ${block} block added`);
        } else if (aBlock !== null && bBlock === null) {
          extraRemoved.push({ key: `${block}:manifest`, id: block, kind: block, tier: 'foundations' });
          extraNotes.push(`- ${block} block removed`);
        } else {
          extraChanged.push({
            key: `${block}:manifest`,
            id: block,
            kind: block,
            tier: 'foundations',
            aspects: [block],
            fields: [block],
          });
          extraNotes.push(`~ ${block} block changed`);
        }
      }

      const empty =
        diff.empty &&
        extraAdded.length === diff.added.length &&
        extraRemoved.length === diff.removed.length &&
        extraChanged.length === diff.changed.length;
      const baseReport = formatDiffReport(diff);
      const reportText =
        extraNotes.length > 0 ? `${baseReport}\n\nManifest/metadata changes:\n${extraNotes.join('\n')}` : baseReport;

      return {
        engine: 'primmel-model-diff',
        empty,
        summary: {
          added: extraAdded.length,
          removed: extraRemoved.length,
          changed: extraChanged.length,
          moved: diff.moved.length,
          unchanged: diff.unchanged,
        },
        byTier: diff.byTier,
        added: extraAdded,
        removed: extraRemoved,
        changed: extraChanged,
        moved: diff.moved,
        clauseDrift: diff.clauseDrift,
        warnings: diff.warnings,
        reportText,
      };
    }
  }

  return buildTextFallbackDiff(sourceA, sourceB, options, parseWarnings);
}
