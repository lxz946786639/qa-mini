// P8.115：系统品牌 composable——各视图挂载时从 /api/status 拉取 brand（公开只读，
// 无鉴权），刷新页面即全局生效；拉取失败/缺字段 = 内置默认（EchoAnswer / 回响答）。
// 同步刷新浏览器页签标题（document.title = 「title · subtitle」）。
import { ref } from "vue";
import { resolveBrand, type Brand } from "../utils/brand";

export function useBrand() {
  const brand = ref<Brand>(resolveBrand(null));
  async function loadBrand() {
    try {
      const r = await fetch("/api/status");
      if (!r.ok) return;
      const d = (await r.json().catch(() => null)) as { brand?: { title?: unknown; subtitle?: unknown } } | null;
      brand.value = resolveBrand(d && d.brand);
    } catch { /* 保留默认 */ }
    document.title = brand.value.title + " · " + brand.value.subtitle;
  }
  return { brand, loadBrand };
}
