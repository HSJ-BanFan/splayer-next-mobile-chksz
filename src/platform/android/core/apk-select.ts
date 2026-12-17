/**
 * 安装包挑选规则
 *
 * 发布页同时提供分架构包与通用包，蓝奏云与 GitHub 附件共用同一套降级链，
 * 保证两边选中的是同一个变体
 */

/** 已知 ABI，其余取值一律按通用包处理 */
const KNOWN_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]);

/** 通用安装包的文件名标识 */
const UNIVERSAL = "universal";

/**
 * 归一化设备 ABI
 * @param abi - 原生上报的 ABI
 * @returns 已知 ABI，未知时返回 universal
 */
export const normalizeAbi = (abi: string): string => {
  const value = abi.trim().toLowerCase();
  return KNOWN_ABIS.has(value) ? value : UNIVERSAL;
};

/**
 * 按「精确版本的分架构包 → 任意该架构包 → 通用包」的顺序挑选安装包
 * @param names - 候选文件名，顺序即优先级
 * @param version - 目标版本号，用于优先命中精确命名的包
 * @param abi - 设备 ABI，未知时只认通用包
 * @returns 命中候选的下标，没有可用安装包时为 -1
 */
export const pickApkIndex = (names: string[], version: string, abi: string): number => {
  const target = normalizeAbi(abi);
  const lower = names.map((name) => name.trim().toLowerCase());
  if (target !== UNIVERSAL) {
    const exact = lower.indexOf(`splayer-next-${version}-${target}.apk`.toLowerCase());
    if (exact >= 0) return exact;
    // 以 `-<abi>.apk` 结尾才不会把 x86 设备引到 x86_64 包上
    const sameAbi = lower.findIndex(
      (name) => name.endsWith(`-${target}.apk`) || name.includes(`-${target}-`),
    );
    if (sameAbi >= 0) return sameAbi;
  }
  // 固定名称仅供 README 下载，应用内更新优先选带版本号的通用包，冷启动才能还原更新信息
  const exactUniversal = lower.indexOf(`splayer-next-${version}-${UNIVERSAL}.apk`.toLowerCase());
  if (exactUniversal >= 0) return exactUniversal;
  return lower.findIndex((name) => name.endsWith(".apk") && name.includes(UNIVERSAL));
};
