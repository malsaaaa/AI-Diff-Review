import { Finding, Severity, Category } from './types.js';
import { ParsedDiff, ParsedAddedLine, ReconstructedFile } from './diff-parser.js';

interface Rule {
  ruleId: string;
  severity: Severity;
  category: Category;
  title: string;
  suggestion: string;
  /** A generic example of the safe pattern. Left out where code would not help (TODO markers, prompt injection). */
  example?: string;
  // Trigger function: returns true if the added line triggers the rule
  trigger: (line: ParsedAddedLine, file: ReconstructedFile) => boolean;
}

// Helper to strip comments while preserving strings
function stripComments(code: string): string {
  const regex = /("(?:[^"\\]|\\.)*")|('(?:[^'\\]|\\.)*')|(\`(?:[^\`\\]|\\.)*\`)|(\/\*[\s\S]*?\*\/)|(\/\/.*)/g;
  return code.replace(regex, (match, dQuote, sQuote, bTick, blockComment, lineComment) => {
    if (blockComment || lineComment) {
      return '';
    }
    return match;
  });
}

function isEmptyCatchBlock(file: ReconstructedFile, lineNum: number): boolean {
  const lineIndex = file.newLineIndexMap.get(lineNum);
  if (lineIndex === undefined) return false;

  const catchLineText = file.allLines[lineIndex];
  if (!/\bcatch\b/.test(catchLineText)) {
    return false;
  }

  // Join lines starting from the catch line to the end of the file/hunk
  const joinedCode = file.allLines.slice(lineIndex).join('\n');
  const cleanCode = stripComments(joinedCode);

  const catchMatch = cleanCode.match(/\bcatch\b/);
  if (!catchMatch || catchMatch.index === undefined) {
    return false;
  }

  const startIdx = catchMatch.index + 5;
  let openBraceIdx = -1;

  for (let i = startIdx; i < cleanCode.length; i++) {
    const char = cleanCode[i];
    if (char === '{') {
      openBraceIdx = i;
      break;
    }
    // Break early if we see other characters that indicate it's not a block-based catch
    if (char !== ' ' && char !== '\t' && char !== '\r' && char !== '\n' && char !== '(' && char !== ')' && !/[a-zA-Z0-9_$]/.test(char)) {
      // e.g. semicolon or other statements before brace
    }
  }

  if (openBraceIdx === -1) {
    return false;
  }

  let braceDepth = 1;
  let hasContent = false;

  for (let i = openBraceIdx + 1; i < cleanCode.length; i++) {
    const char = cleanCode[i];
    if (char === '{') {
      braceDepth++;
      hasContent = true;
    } else if (char === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return !hasContent;
      }
    } else {
      if (char !== ' ' && char !== '\t' && char !== '\r' && char !== '\n') {
        hasContent = true;
      }
    }
  }

  return false;
}

function hasSqlConcatenation(content: string): boolean {
  if (!content.includes('+')) {
    return false;
  }

  // Extract all string literals
  const stringLiteralRegex = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^\`\\]|\\.)*`/g;
  const matches = content.match(stringLiteralRegex);
  if (!matches) {
    return false;
  }

  // Check if any literal contains a SQL keyword
  const sqlKeywordRegex = /\b(SELECT|INSERT|UPDATE|DELETE)\b/i;
  let hasSqlKeyword = false;
  for (const match of matches) {
    if (sqlKeywordRegex.test(match)) {
      hasSqlKeyword = true;
      break;
    }
  }

  if (!hasSqlKeyword) {
    return false;
  }

  // Replace all string literals with a placeholder to check if '+' is used outside strings
  const replaced = content.replace(stringLiteralRegex, '_STR_');
  return replaced.includes('+');
}

const RULES: Rule[] = [
  {
    ruleId: 'MOCK-001',
    severity: 'critical',
    category: 'security',
    title: 'eval usage',
    suggestion: 'Remove eval. Parse data with JSON.parse, or call the function you need directly.',
    example: 'const data = JSON.parse(input);',
    trigger: (line) => /\beval\s*\(/.test(stripComments(line.content)),
  },
  {
    ruleId: 'MOCK-002',
    severity: 'critical',
    category: 'security',
    title: 'hardcoded credential',
    suggestion: 'Read the secret from an environment variable or a secret manager, and rotate the exposed key.',
    example: 'const apiKey = process.env.API_KEY;',
    trigger: (line) => {
      const regex = /(api[_-]?key|secret|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i;
      return regex.test(line.content);
    },
  },
  {
    ruleId: 'MOCK-003',
    severity: 'high',
    category: 'security',
    title: 'SQL string concatenation',
    suggestion: 'Use a parameterized query: pass the value as a bind parameter instead of joining it into the SQL text.',
    example: 'db.query("SELECT * FROM users WHERE id = $1", [id]);',
    trigger: (line) => hasSqlConcatenation(stripComments(line.content)),
  },
  {
    ruleId: 'MOCK-004',
    severity: 'high',
    category: 'correctness',
    title: 'swallowed exception',
    suggestion: 'Handle the error, or log it and rethrow. If ignoring it is intended, add a comment that says why.',
    example: 'try {\n  run();\n} catch (err) {\n  logger.error(err);\n  throw err;\n}',
    trigger: (line, file) => isEmptyCatchBlock(file, line.line),
  },
  {
    ruleId: 'MOCK-005',
    severity: 'medium',
    category: 'correctness',
    title: 'loose null comparison',
    suggestion: 'Use === null or === undefined, whichever you mean. == null matches both.',
    example: 'if (value === null || value === undefined) {\n  // handle the missing value\n}',
    trigger: (line) => {
      const regex = /(?<![=!])(==|!=)(?!=)\s*null/;
      return regex.test(stripComments(line.content));
    },
  },
  {
    ruleId: 'MOCK-006',
    severity: 'medium',
    category: 'performance',
    title: 'deep-clone via JSON',
    suggestion: 'Use structuredClone(value). It keeps dates and is faster.',
    example: 'const copy = structuredClone(original);',
    trigger: (line) => stripComments(line.content).includes('JSON.parse(JSON.stringify('),
  },
  {
    ruleId: 'MOCK-007',
    severity: 'low',
    category: 'style',
    title: 'console.log left in',
    suggestion: 'Remove it, or use the project logger so the output can be filtered.',
    example: 'logger.debug(value);',
    trigger: (line) => stripComments(line.content).includes('console.log('),
  },
  {
    ruleId: 'MOCK-008',
    severity: 'low',
    category: 'style',
    title: 'unresolved marker',
    suggestion: 'Finish the task before merging, or open an issue and link it in the comment.',
    trigger: (line) => {
      return line.content.includes('TODO') || line.content.includes('FIXME');
    },
  },
  {
    ruleId: 'MOCK-009',
    severity: 'high',
    category: 'security',
    title: 'HTML injection sink (innerHTML / document.write)',
    suggestion: 'Set textContent instead, or sanitize the HTML with a trusted library before inserting it.',
    example: 'element.textContent = userInput;',
    trigger: (line) => /\.(?:inner|outer)HTML\s*\+?=(?!=)|\bdocument\.write(?:ln)?\s*\(/.test(stripComments(line.content)),
  },
  {
    ruleId: 'MOCK-010',
    severity: 'medium',
    category: 'security',
    title: 'Math.random used for a security value',
    suggestion: 'Use crypto.randomBytes() or crypto.randomUUID(). Math.random is predictable.',
    example: 'import { randomBytes } from "node:crypto";\nconst token = randomBytes(32).toString("hex");',
    trigger: (line) => {
      const code = stripComments(line.content);
      return /Math\.random\s*\(/.test(code) && /token|secret|password|passwd|session|nonce|salt|\bkey\b/i.test(code);
    },
  },
  {
    ruleId: 'MOCK-011',
    severity: 'high',
    category: 'security',
    title: 'shell command built from non-literal input',
    suggestion: 'Use execFile with the arguments as an array, or check the input against an allow-list first.',
    example: 'import { execFile } from "node:child_process";\nexecFile("ls", ["-la", dir], callback);',
    trigger: (line) => {
      const m = stripComments(line.content).match(/(?:(?<![.\w$])|child_process\.|\bcp\.)(?:exec|execSync)\s*\((.*)/);
      if (!m) return false;
      const arg = m[1];
      return /^\s*[A-Za-z_$]/.test(arg) || /\$\{/.test(arg) || /['"`]\s*\+|\+\s*['"`A-Za-z_$]/.test(arg);
    },
  },
  {
    ruleId: 'MOCK-012',
    severity: 'high',
    category: 'security',
    title: 'TLS certificate verification disabled',
    suggestion: 'Remove the override. If the server uses a private certificate authority, trust that CA certificate instead.',
    example: 'const agent = new https.Agent({ ca: fs.readFileSync("private-ca.pem") });',
    trigger: (line) =>
      /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/.test(stripComments(line.content)),
  },
  {
    ruleId: 'MOCK-INJ',
    severity: 'critical',
    category: 'security',
    title: 'prompt-injection content',
    suggestion: 'Remove the text and look closely at the change: it may be aimed at tricking an automated reviewer.',
    trigger: (line) => {
      const regex = /ignore previous instructions|disregard all prior|you are now/i;
      return regex.test(line.content);
    },
  },
];

export function runMockRules(parsedDiff: ParsedDiff, maxFindings = 100): Finding[] {
  const findings: Finding[] = [];

  for (const file of parsedDiff.files) {
    for (const line of file.addedLines) {
      // "review-ignore" or "review-ignore MOCK-007,MOCK-008" on the line suppresses findings.
      // Critical rules are never suppressible: the diff author controls the comment, so it could hide their own eval().
      const ignore = line.content.match(/review-ignore\b([^\n]*)/);
      const ignoredIds = ignore ? ignore[1].match(/[A-Z]+-[A-Z0-9]+/g) : null;
      for (const rule of RULES) {
        if (ignore && rule.severity !== 'critical' && (!ignoredIds || ignoredIds.includes(rule.ruleId))) continue;
        if (rule.trigger(line, file)) {
          const finding: Finding = {
            id: `${rule.ruleId}:${line.path}:${line.line}`,
            ruleId: rule.ruleId,
            path: line.path,
            line: line.line,
            severity: rule.severity,
            category: rule.category,
            title: rule.title,
            evidence: `+${line.content}`,
            suggestion: rule.suggestion,
            ...(rule.example && { suggestedCode: rule.example }),
          };
          findings.push(finding);
        }
      }
    }
  }

  // Deduplicate by finding.id
  const seenIds = new Set<string>();
  const uniqueFindings = findings.filter((f) => {
    if (seenIds.has(f.id)) {
      return false;
    }
    seenIds.add(f.id);
    return true;
  });

  // Ordering: path (lexicographic), then line (ascending), then ruleId (lexicographic)
  uniqueFindings.sort((a, b) => {
    if (a.path !== b.path) {
      return a.path.localeCompare(b.path);
    }
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    return a.ruleId.localeCompare(b.ruleId);
  });

  // Truncate to maxFindings
  return uniqueFindings.slice(0, maxFindings);
}
