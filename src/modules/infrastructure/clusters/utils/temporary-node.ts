/** Bought by a scaling group past its target, for work that keeps nothing on disk. */
export function isTemporaryNode(node: {
  metadata?: Record<string, unknown> | null;
}): boolean {
  return node.metadata?.temporary === true;
}

/** The machines a cluster keeps once the ones added for a while are gone. */
export function nodesThatStay<
  T extends { metadata?: Record<string, unknown> | null },
>(nodes: T[] | null | undefined): T[] {
  return (nodes ?? []).filter((node) => !isTemporaryNode(node));
}
