export interface PrHeadVerificationResult {
  ok: boolean;
  eventName: string;
  checkoutSha: string;
  checkoutTree: string;
  prHeadSha: string | null;
  prBaseSha: string | null;
  prHeadTree: string | null;
  checkoutTreeEqualsPrHeadTree: boolean | null;
}

export interface CiProvenanceRecord {
  generatedAt: string;
  job: string;
  eventName: string | null;
  runId: string | null;
  runAttempt: string | null;
  githubSha: string | null;
  prHeadSha: string | null;
  prHeadTree: string | null;
  prBaseSha: string | null;
  githubRef: string | null;
  headRef: string | null;
  checkoutSha: string;
  checkoutTree: string;
  gitHeadSha: string;
  gitTreeSha: string;
  checkoutTreeEqualsPrHeadTree: boolean | null;
}

export function resolveAndVerifyPrHead(options?: {
  env?: Record<string, string | undefined>;
  git?: (args: string[]) => string;
  appendGithubEnv?: (line: string) => void;
}): PrHeadVerificationResult;

export function buildAndVerifyProvenance(options?: {
  job?: string;
  outputPath?: string;
  env?: Record<string, string | undefined>;
  git?: (args: string[]) => string;
  writeFile?: boolean;
}): CiProvenanceRecord;
