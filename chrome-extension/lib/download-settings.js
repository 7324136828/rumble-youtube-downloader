export const DEFAULT_PARALLEL_DOWNLOADS = 4;
export const MIN_PARALLEL_DOWNLOADS = 1;

/** Accept positive whole counts; the queue never exceeds available segments. */
export function normalizeParallelDownloads(value) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim()))
    return DEFAULT_PARALLEL_DOWNLOADS;
  const count = Number(value);
  if (!Number.isInteger(count) || count < MIN_PARALLEL_DOWNLOADS)
    return DEFAULT_PARALLEL_DOWNLOADS;
  return count;
}
