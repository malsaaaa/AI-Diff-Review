import { Finding, Severity } from './types.js';

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = {
  critical: 'error',
  high: 'error',
  medium: 'warning',
  low: 'note',
};

/** SARIF 2.1.0 log, accepted by GitHub code scanning and most IDEs. */
export function toSarif(findings: Finding[]) {
  const rules = new Map<string, Finding>();
  for (const f of findings) if (!rules.has(f.ruleId)) rules.set(f.ruleId, f);

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'ai-diff-review',
            rules: [...rules.values()].map((f) => ({
              id: f.ruleId,
              shortDescription: { text: f.title },
              ...(f.suggestion && {
                help: {
                  text: f.suggestion,
                  ...(f.suggestedCode && { markdown: `${f.suggestion}\n\n\`\`\`\n${f.suggestedCode}\n\`\`\`` }),
                },
              }),
              properties: { category: f.category, severity: f.severity },
            })),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: LEVEL[f.severity],
          message: { text: f.suggestion ? `${f.title}. ${f.suggestion}` : f.title },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.path },
                region: { startLine: f.line, snippet: { text: f.evidence.replace(/^\+/, '') } },
              },
            },
          ],
        })),
      },
    ],
  };
}
