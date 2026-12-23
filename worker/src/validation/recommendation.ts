export type ValidationSeverity = 'error' | 'warning' | 'info';

export interface ValidationPosition {
  line: number;
  column: number;
}

export interface RecommendationValidationIssue {
  severity: ValidationSeverity;
  code: string;
  construct: string;
  id?: string;
  message: string;
  position?: ValidationPosition;
}

export interface RecommendationValidationReport {
  valid: boolean;
  validator: string;
  modelId?: string;
  packageId?: string;
  summary: {
    errors: number;
    warnings: number;
    info: number;
  };
  issues: RecommendationValidationIssue[];
}

export interface ValidateRecommendationOptions {
  modelId?: string;
  requireKernel?: boolean;
}

interface PrimmelValidationIssueLike {
  severity?: string;
  code?: string;
  construct?: string;
  id?: string;
  message?: string;
  position?: { line?: number; column?: number };
}

interface PrimmelModuleLike {
  validateRecommendation?: (
    source: string,
    options?: ValidateRecommendationOptions,
  ) => Promise<RecommendationValidationReport> | RecommendationValidationReport;
  loadWithIssues?: (
    source: string,
    options?: { strict?: boolean },
  ) => { standard: unknown; issues?: PrimmelValidationIssueLike[] };
  load?: (source: string, options?: { strict?: boolean }) => unknown;
  validate?: (standard: unknown) => PrimmelValidationIssueLike[];
}

const KNOWN_CONSTRUCTS = new Set([
  'package',
  'metadata',
  'role',
  'provision',
  'process',
  'reference',
  'approval',
  'gateway',
  'event',
  'data',
  'term',
  'requirement',
  'conformanceTest',
  'conformanceClass',
  'form',
  'subform',
  'symbol',
  'calculation',
  'calculationContext',
  'stateMachine',
  'note',
  'comment',
  'table',
  'figure',
  'link',
  'mapProfile',
  'viewProfile',
  'instance',
  'artifact',
  'invariant',
  'testSequence',
  'formulasUsed',
  'formulaNote',
  'quantity',
  'quantityRegister',
  'dual',
  'passport',
  'twin',
  'monitor',
  'subject',
  'aspect',
  'dataspace',
  'policy',
  'scheme',
  'schemeType',
  'frameworkDocument',
  'governanceOrgan',
  'participantKind',
  'competenceKind',
  'activityArchetype',
  'applicationDeclaration',
  'certificateTemplate',
  'commonTestCondition',
  'composition',
  'constraint',
  'correspondence',
  'decisionRule',
  'declaration',
  'design',
  'dimension',
  'discrepancyRecord',
  'documentModule',
  'evaluationDimension',
  'evaluationProfile',
  'flow',
  'identitySlot',
  'informativeAnnex',
  'partAnnex',
  'predicate',
  'processModel',
  'promiseSet',
  'ref',
  'referenceMaterial',
  'selectionRules',
  'series',
  'sourceDiscrepancy',
  'storyline',
  'testPointSet',
  'testReport',
  'text',
  'trustRef',
  'verdict',
  'verificationPathway',
  'workflowConfig',
  'workflowStage',
  'acceptance',
]);

function normalizeSeverity(severity: string | undefined): ValidationSeverity {
  if (severity === 'error' || severity === 'warning' || severity === 'info') {
    return severity;
  }
  return 'error';
}

function summarizeIssues(issues: RecommendationValidationIssue[]): {
  errors: number;
  warnings: number;
  info: number;
} {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1;
    else if (issue.severity === 'warning') warnings += 1;
    else info += 1;
  }
  return { errors, warnings, info };
}

function extractPackageMetadata(source: string): {
  hasPackageBlock: boolean;
  packageId?: string;
} {
  const pkgMatch = /(?:^|\n)\s*package\s*\{([\s\S]*?)\n?\}/m.exec(source);
  if (!pkgMatch) {
    return { hasPackageBlock: false };
  }
  const body = pkgMatch[1];
  const idMatch = /\bid\s+(?:"([^"]+)"|([A-Za-z0-9_.:-]+))/.exec(body);
  const packageId = idMatch ? (idMatch[1] ?? idMatch[2]) : undefined;
  return { hasPackageBlock: true, packageId };
}

function validatePackageStructure(
  source: string,
  issues: RecommendationValidationIssue[],
): string | undefined {
  const { hasPackageBlock, packageId } = extractPackageMetadata(source);
  if (!hasPackageBlock) {
    issues.push({
      severity: 'warning',
      code: 'MISSING_PACKAGE_BLOCK',
      construct: 'package',
      message: 'Missing `package { ... }` manifest block for OIML SMART Recommendation identity.',
    });
  } else if (!packageId) {
    issues.push({
      severity: 'error',
      code: 'MISSING_PACKAGE_ID',
      construct: 'package',
      message: 'Package manifest block is missing an `id` field.',
    });
  }
  return packageId;
}

function parsePositionFromError(message: string): ValidationPosition | undefined {
  const match = /(?:line\s+(\d+)(?:,?\s*col(?:umn)?\s+(\d+))?|(\d+):(\d+))/i.exec(message);
  if (!match) return undefined;
  if (match[1]) {
    return {
      line: Number(match[1]),
      column: match[2] ? Number(match[2]) : 1,
    };
  }
  if (match[3] && match[4]) {
    return {
      line: Number(match[3]),
      column: Number(match[4]),
    };
  }
  return undefined;
}

function mapPrimmelIssue(issue: PrimmelValidationIssueLike): RecommendationValidationIssue {
  const mapped: RecommendationValidationIssue = {
    severity: normalizeSeverity(issue.severity),
    code: issue.code || 'PRIMMEL_VALIDATION',
    construct: issue.construct || 'standard',
    message: issue.message || 'Validation issue',
  };
  if (issue.id !== undefined) {
    mapped.id = issue.id;
  }
  if (
    issue.position &&
    typeof issue.position.line === 'number' &&
    typeof issue.position.column === 'number'
  ) {
    mapped.position = {
      line: issue.position.line,
      column: issue.position.column,
    };
  }
  return mapped;
}

function runFallbackValidation(
  source: string,
  modelId: string | undefined,
): RecommendationValidationReport {
  const issues: RecommendationValidationIssue[] = [];
  const packageId = validatePackageStructure(source, issues);

  const braceStack: ValidationPosition[] = [];
  let inString = false;
  let stringStart: ValidationPosition | undefined;
  let inLineComment = false;
  let inBlockComment = false;
  let line = 1;
  let column = 1;

  const topLevelTokens: Array<{ text: string; line: number; column: number }> = [];
  let currentToken = '';
  let tokenStart: ValidationPosition | undefined;

  const flushToken = (): void => {
    if (currentToken.length > 0 && tokenStart) {
      topLevelTokens.push({ text: currentToken, line: tokenStart.line, column: tokenStart.column });
    }
    currentToken = '';
    tokenStart = undefined;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '\n') {
      if (braceStack.length === 0 && !inString && !inBlockComment) {
        flushToken();
      }
      inLineComment = false;
      line += 1;
      column = 1;
      continue;
    }

    if (inLineComment) {
      column += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
        column += 2;
      } else {
        column += 1;
      }
      continue;
    }

    if (inString) {
      if (ch === '\\' && next !== undefined) {
        i += 1;
        column += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        stringStart = undefined;
      }
      column += 1;
      continue;
    }

    const prev = i > 0 ? source[i - 1] : '';
    const isCommentStart = prev === '' || /\s/.test(prev);

    if (isCommentStart && ch === '/' && next === '/') {
      flushToken();
      inLineComment = true;
      i += 1;
      column += 2;
      continue;
    }

    if (isCommentStart && ch === '/' && next === '*') {
      flushToken();
      inBlockComment = true;
      i += 1;
      column += 2;
      continue;
    }

    if (ch === '"') {
      flushToken();
      inString = true;
      stringStart = { line, column };
      column += 1;
      continue;
    }

    if (ch === '{') {
      if (braceStack.length === 0) {
        flushToken();
      }
      braceStack.push({ line, column });
      column += 1;
      continue;
    }

    if (ch === '}') {
      if (braceStack.length === 0) {
        issues.push({
          severity: 'error',
          code: 'UNEXPECTED_CLOSE_BRACE',
          construct: 'syntax',
          message: 'Unexpected closing brace `}` with no matching `{`.',
          position: { line, column },
        });
      } else {
        braceStack.pop();
      }
      column += 1;
      continue;
    }

    if (braceStack.length === 0) {
      if (/\s/.test(ch)) {
        flushToken();
      } else {
        if (!tokenStart) {
          tokenStart = { line, column };
        }
        currentToken += ch;
      }
    }

    column += 1;
  }

  flushToken();

  if (inString && stringStart) {
    issues.push({
      severity: 'error',
      code: 'UNCLOSED_STRING',
      construct: 'syntax',
      message: 'Unclosed string literal `"`.',
      position: stringStart,
    });
  }

  if (inBlockComment) {
    issues.push({
      severity: 'error',
      code: 'UNCLOSED_COMMENT',
      construct: 'syntax',
      message: 'Unclosed block comment `/* ... */`.',
    });
  }

  for (const openPos of braceStack) {
    issues.push({
      severity: 'error',
      code: 'UNCLOSED_BRACE',
      construct: 'syntax',
      message: 'Unclosed opening brace `{`.',
      position: openPos,
    });
  }

  let recognizedCount = 0;
  for (const token of topLevelTokens) {
    if (KNOWN_CONSTRUCTS.has(token.text) || token.text === 'include') {
      recognizedCount += 1;
    }
  }

  if (recognizedCount === 0) {
    issues.push({
      severity: 'error',
      code: 'NO_VALID_CONSTRUCTS',
      construct: 'standard',
      message: 'No valid Primmel top-level declarations found in source.',
      position: topLevelTokens[0]
        ? { line: topLevelTokens[0].line, column: topLevelTokens[0].column }
        : { line: 1, column: 1 },
    });
  }

  const summary = summarizeIssues(issues);
  return {
    valid: summary.errors === 0,
    validator: 'fallback',
    modelId,
    packageId,
    summary,
    issues,
  };
}

async function importPrimmel(): Promise<PrimmelModuleLike | null> {
  try {
    const mod = (await import('@primmel/primmel')) as PrimmelModuleLike;
    return mod;
  } catch {
    return null;
  }
}

export async function validateRecommendation(
  source: string,
  options?: ValidateRecommendationOptions,
): Promise<RecommendationValidationReport> {
  const modelId = options?.modelId;

  if (typeof source !== 'string' || source.trim().length === 0) {
    const issues: RecommendationValidationIssue[] = [
      {
        severity: 'error',
        code: 'EMPTY_SOURCE',
        construct: 'package',
        message: 'Recommendation source is empty.',
      },
    ];
    return {
      valid: false,
      validator: 'unavailable',
      modelId,
      summary: summarizeIssues(issues),
      issues,
    };
  }

  // Always enforce lexical & structural integrity (NUL bytes, unclosed strings,
  // unclosed comments, unbalanced braces, and at least one recognized Primmel
  // top-level construct) so lenient parser recovery can never validate broken input.
  const lexicalIssues: RecommendationValidationIssue[] = [];
  if (source.includes('\0')) {
    lexicalIssues.push({
      severity: 'error',
      code: 'NUL_BYTE',
      construct: 'syntax',
      message: 'Source contains illegal NUL (\\0) byte.',
    });
  }
  const fallbackCheck = runFallbackValidation(source, modelId);
  for (const issue of fallbackCheck.issues) {
    if (issue.severity === 'error') {
      lexicalIssues.push(issue);
    }
  }

  const primmel = await importPrimmel();
  if (!primmel) {
    if (options?.requireKernel) {
      const unavailableIssues: RecommendationValidationIssue[] = [
        ...lexicalIssues,
        {
          severity: 'error',
          code: 'VALIDATOR_UNAVAILABLE',
          construct: 'validator',
          message: '@primmel/primmel kernel is unavailable in this runtime.',
        },
      ];
      return {
        valid: false,
        validator: 'unavailable',
        modelId,
        packageId: fallbackCheck.packageId,
        summary: summarizeIssues(unavailableIssues),
        issues: unavailableIssues,
      };
    }
    if (lexicalIssues.length > 0 && fallbackCheck.valid) {
      const merged = [...fallbackCheck.issues, ...lexicalIssues];
      return {
        ...fallbackCheck,
        valid: false,
        summary: summarizeIssues(merged),
        issues: merged,
      };
    }
    return fallbackCheck;
  }

  if (typeof primmel.validateRecommendation === 'function') {
    try {
      const report = await primmel.validateRecommendation(source, options);
      if (lexicalIssues.length > 0) {
        const merged = [...report.issues, ...lexicalIssues];
        const summary = summarizeIssues(merged);
        return {
          ...report,
          valid: false,
          summary,
          issues: merged,
        };
      }
      return report;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const issues: RecommendationValidationIssue[] = [
        ...lexicalIssues,
        {
          severity: 'error',
          code: 'VALIDATOR_ERROR',
          construct: 'validator',
          message,
        },
      ];
      return {
        valid: false,
        validator: 'primmel',
        modelId,
        packageId: fallbackCheck.packageId,
        summary: summarizeIssues(issues),
        issues,
      };
    }
  }

  const issues: RecommendationValidationIssue[] = [...lexicalIssues];
  const packageId = validatePackageStructure(source, issues);

  try {
    let standard: unknown;
    if (typeof primmel.loadWithIssues === 'function') {
      const result = primmel.loadWithIssues(source, { strict: true });
      standard = result.standard;
      if (Array.isArray(result.issues)) {
        for (const issue of result.issues) {
          issues.push(mapPrimmelIssue(issue));
        }
      }
    } else if (typeof primmel.load === 'function') {
      standard = primmel.load(source, { strict: true });
    } else {
      return fallbackCheck;
    }

    if (typeof primmel.validate === 'function' && standard) {
      const postIssues = primmel.validate(standard);
      if (Array.isArray(postIssues)) {
        for (const issue of postIssues) {
          issues.push(mapPrimmelIssue(issue));
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    issues.push({
      severity: 'error',
      code: 'PARSE_ERROR',
      construct: 'syntax',
      message,
      position: parsePositionFromError(message),
    });
  }

  const summary = summarizeIssues(issues);
  return {
    valid: summary.errors === 0,
    validator: 'primmel',
    modelId,
    packageId,
    summary,
    issues,
  };
}
