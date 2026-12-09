export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type Category = 'security' | 'correctness' | 'performance' | 'style';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed';
export type Provider = 'mock' | 'llm';

export interface Finding {
  id: string; // "<ruleId>:<path>:<line>"
  ruleId: string;
  path: string;
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  evidence: string;
  /** How to fix it. Set by the rules reviewer; the llm reviewer does not provide one yet. */
  suggestion?: string;
  /** Code for the fix. The rules reviewer gives a generic example; the llm reviewer writes it for the offending line. */
  suggestedCode?: string;
}

export interface JobUsage {
  inputBytes: number;
  chunks: number;
  cacheHit: boolean;
  /** Present only when some LLM chunks failed and the findings are incomplete. */
  failedChunks?: number;
}

export interface ReviewOptions {
  provider: Provider;
  maxFindings: number;
  /** How long the finished review is kept, in hours. Absent on reviews saved before this was a choice. */
  ttlHours?: number;
}

export interface SSEEvent {
  event: 'status' | 'finding' | 'done';
  data: string;
}

/** A person's comment on one line of a review. `key` is "<path>:L<old line>" or "<path>:R<new line>". */
export interface ReviewComment {
  id: string;
  key: string;
  author: string;
  /** Set only when the author was signed in with GitHub, so the name is verified. */
  login?: string;
  body: string;
  createdAt: number;
}

export interface Job {
  jobId: string;
  status: JobStatus;
  diff: string;
  options: ReviewOptions;
  findings?: Finding[];
  error?: {
    code: string;
    message: string;
  };
  usage: JobUsage;
  events: SSEEvent[];
  comments?: ReviewComment[];
  createdAt: number;
  updatedAt: number;
}

export interface IdempotencyRecord {
  jobId: string;
  bodyHash: string;
}

/** A personal API key. Only a hash of the key is stored, so it can be shown once and never read back. */
export interface ApiKey {
  id: string;
  /** GitHub username of the owner, lower case. */
  login: string;
  name: string;
  /** The first characters of the key, so the owner can tell their keys apart. */
  prefix: string;
  hash: string;
  createdAt: number;
}
