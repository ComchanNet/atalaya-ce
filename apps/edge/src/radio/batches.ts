import { MAX_FRAME_BYTES, type DiscoveredNode } from "@atalaya/protocol";

/** Room for the envelope and the radio id around the nodes of one message. */
const NODES_BUDGET = MAX_FRAME_BYTES - 1024;
/** The protocol's limit on nodes per node.discovered. */
const MAX_NODES = 500;

/**
 * A radio's contacts in messages that fit a frame. A full contact list (hundreds of nodes with
 * long names) is larger than one frame, so the batches go by size, not only by count.
 */
export function nodeBatches(nodes: DiscoveredNode[]): DiscoveredNode[][] {
  const batches: DiscoveredNode[][] = [];
  let batch: DiscoveredNode[] = [];
  let size = 0;
  for (const node of nodes) {
    const bytes = Buffer.byteLength(JSON.stringify(node)) + 1;
    if (batch.length && (size + bytes > NODES_BUDGET || batch.length === MAX_NODES)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(node);
    size += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
