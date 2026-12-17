import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";

export type RelayContentType = "application/gzip" | "application/octet-stream";

/**
 * Store a session relay payload in Convex File Storage with an explicit MIME
 * type so Convex Node storage actions send valid Content-Type headers.
 */
export async function storeRelayBlob(
  ctx: Pick<ActionCtx, "storage">,
  payload: Blob | Uint8Array,
  contentType: RelayContentType,
): Promise<Id<"_storage">> {
  let blob: Blob;
  if (payload instanceof Blob) {
    blob =
      payload.type === contentType
        ? payload
        : new Blob([await payload.arrayBuffer()], { type: contentType });
  } else {
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    blob = new Blob([copy], { type: contentType });
  }
  return await ctx.storage.store(blob);
}
