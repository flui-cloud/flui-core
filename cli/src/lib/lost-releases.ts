export interface LostRelease {
  revisionNumber: number;
  imageRef: string;
  releasedAt: string;
}

export interface ImageVersionDeleted {
  deleted: boolean;
  /** Absent from an API older than this. */
  cannotRestore?: LostRelease[];
}

export function lostReleasesLine(lost: LostRelease[]): string {
  const numbers = lost.map((r) => `#${r.revisionNumber}`).join(', ');
  return lost.length === 1
    ? `Release ${numbers} ran this image and can no longer be restored.`
    : `Releases ${numbers} ran this image and can no longer be restored.`;
}
