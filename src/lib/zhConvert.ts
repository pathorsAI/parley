// OpenCC dictionaries are large, so they're code-split out of the main bundle
// and loaded lazily. Loading on the FIRST transcript event delayed the first
// caption (and the first dictation) by the whole dictionary parse — so entry
// points that will convert soon call preloadZhConverter() at startup instead.
//
// Characters only (`tw`), deliberately not Taiwan phrases (`twp`). `twp`
// would fix 網絡→網路 or 軟件→軟體, but on one heavy user's 1,041 real
// dictations it changed 28% of them, many wrongly for Taiwanese: 文件→檔案,
// 權限→許可權, 類型→型別, 支持→支援, 優化→最佳化, 發佈→釋出. A phrase table cannot
// tell 「我支持你」 from Mainland IT jargon, so vocabulary is left to the
// polish pass, which sees the sentence (polish.ts, TAIWAN_USAGE_LINE).
let convertPromise: Promise<(s: string) => string> | null = null;

async function getConverter(): Promise<(s: string) => string> {
  convertPromise ??= import("opencc-js/cn2t").then((OpenCC) =>
    OpenCC.Converter({ from: "cn", to: "tw" })
  );
  return convertPromise;
}

/**
 * Kick off the dictionary load in the background so the first real
 * {@link toTraditional} call doesn't pay it on the critical path. Idempotent.
 * A failed load is uncached so the on-demand path retries (and surfaces the
 * error to its caller) instead of pinning a rejected promise forever.
 */
export function preloadZhConverter(): void {
  getConverter().catch(() => {
    convertPromise = null;
  });
}

export async function toTraditional(text: string): Promise<string> {
  if (!text) return text;
  const convert = await getConverter();
  return convert(text);
}
