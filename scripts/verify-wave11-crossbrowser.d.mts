export interface CrossbrowserSourceIdentity {
  checkoutSha: string | null;
  checkoutTree: string | null;
  gitHeadSha: string | null;
  gitTreeSha: string | null;
  prHeadSha: string | null;
  prHeadTree: string | null;
  checkoutTreeEqualsPrHeadTree: boolean | null;
  githubRunId: string | null;
  githubRunAttempt: string | null;
  githubRef: string | null;
  githubSha: string | null;
  githubJob: string | null;
}

export function collectSourceIdentity(): CrossbrowserSourceIdentity;
