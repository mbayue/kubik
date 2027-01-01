/**
 * The default routing chain a README documents in its KUBIK_ROUTING_CHAIN
 * table row, or null when the row or its backticked failover order is
 * missing. Callers must compare the result for equality, because a
 * substring match would accept a chain with appended Providers.
 */
export function extractDocumentedRoutingChain(readme: string): string | null {
  const row = readme
    .split(/\r?\n/)
    .find((line) => line.includes("KUBIK_ROUTING_CHAIN"));
  if (!row) return null;
  const match = row.match(/failover order \(`([^`]+)`\)/);
  return match ? match[1] : null;
}
