// P8.115：系统品牌（全局标题/副标题）——单一兜底口径。
// 数据来源 /api/status.brand（服务端 brandOf 已解析：空串/缺省 = 内置默认）；
// 本函数供「解析前」的原始值（/api/config 原样值 / 请求失败）兜底，与服务端口径一致。
export interface Brand {
  title: string; // 主标题（默认 EchoAnswer）
  subtitle: string; // 副标题（默认 回响答）
}

export const DEFAULT_BRAND: Brand = { title: "EchoAnswer", subtitle: "回响答" };

export function resolveBrand(b: { title?: unknown; subtitle?: unknown } | null | undefined): Brand {
  const t = b && typeof b.title === "string" ? b.title.trim() : "";
  const s = b && typeof b.subtitle === "string" ? b.subtitle.trim() : "";
  return { title: t || DEFAULT_BRAND.title, subtitle: s || DEFAULT_BRAND.subtitle };
}
