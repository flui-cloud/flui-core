/** Where a promoted version comes from. No name: whoever reads this one may not see the other application. */
export interface PromotedFrom {
  applicationId: string;
  revisionNumber: number;
  commitSha: string | null;
  digest: string;
  /** `unknown` was accepted by whoever asked, and is still unknown when it is promoted again. */
  buildValues: 'none' | 'unknown';
  /** The code of the temporary instance it was tried in, which may be gone by now. */
  temporaryInstance?: string;
}
