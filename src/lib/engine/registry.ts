import { ARCHIVE_DEEP_MODULES } from "./modules-archive-deep";
import { DEEP_MODULES } from "./modules-deep";
import { INFRA_MODULES } from "./modules-infra";
import { NETWORK_MODULES } from "./modules-network";
import { SOCIAL_MODULES } from "./modules-social";
import { WEB_MODULES } from "./modules-web";
import { CATALOG_MODULES_1 } from "./modules-catalog";
import { CATALOG_MODULES_2 } from "./modules-catalog2";
import { ANALYTICS_MODULES } from "./modules-analytics";
import { INTEL_V3_MODULES } from "./modules-intel-v3";
import { IMAGE_MODULES } from "./modules-image";
import { PLATFORM2_MODULES } from "./modules-platforms2";
import { CONTENT_MODULES } from "./modules-content";
import { SM_DEEP_MODULES } from "./modules-sm-deep";
import { DOWNLOADABLE_PACKS, findPack, getPacksStateSync, loadPacksState } from "./downloadable-packs";
import type { ModuleDef } from "./types";
import type { ModuleInfo } from "@/lib/types";

const ORDER = [
  "username_enum",
  "wmn_enum",
  "dl_arab_osint",
  "dl_sherlock",
  "dl_maigret_sec",
  "external_tools",
  "name_pivot",
  "name_variants",
  "keybase_pgp",
  "dev_packages",
  "email_osint",
  "holehe_email",
  "dl_holehe_plus",
  "dl_breach_hudson",
  "phone_intel",
  "phone_scan",
  "dl_phone_gulf",
  "x_profile",
  "x_osint",
  "x_engagement",
  "x_media",
  "x_archive_tweets",
  "x_archive",
  "x_deleted",
  "github",
  "github_patch",
  "dl_git_js_secrets",
  "followers_graph",
  "telegram_osint",
  "tiktok",
  "tiktok_deep",
  "tiktok_social",
  "instagram_osint",
  "snapchat_osint",
  "youtube_osint",
  "youtube_deep",
  "reddit_osint",
  "bluesky_osint",
  "fediverse_osint",
  "linkhub_osint",
  "crypto_osint",
  "person_osint",
  "org_registry",
  "profile_card",
  "social_activity",
  "wayback_profile_history",
  "archive_deep",
  "archive_content",
  "web_content",
  "page_scrape",
  "page_watch",
  "domain_intel",
  "subdomain_passive",
  "dl_subfinder_wellknown",
  "dl_urlscan_waymore",
  "typosquat",
  "mcp_engine",
  "ip_intel",
  "web_search",
  "ddg_search",
  "wayback",
  "url_harvest",
  "archive_harvest",
  "image_osint",
  "face_intel",
  "dl_face_biometrics",
  "image_reverse",
  "image_forensics",
  "identity_report",
  "alias_families",
  "graph_analytics",
  "tracker_correlator",
];

const PACK_MODULES: ModuleDef[] = DOWNLOADABLE_PACKS.map((p) => p.moduleDef);

export const MODULES: ModuleDef[] = [
  ...SOCIAL_MODULES,
  ...DEEP_MODULES,
  ...NETWORK_MODULES,
  ...ARCHIVE_DEEP_MODULES,
  ...WEB_MODULES,
  ...INFRA_MODULES,
  ...CATALOG_MODULES_1,
  ...CATALOG_MODULES_2,
  ...PLATFORM2_MODULES,
  ...CONTENT_MODULES,
  ...SM_DEEP_MODULES,
  ...ANALYTICS_MODULES,
  ...INTEL_V3_MODULES,
  ...IMAGE_MODULES,
  ...PACK_MODULES,
].sort((a, b) => {
  const ia = ORDER.indexOf(a.id);
  const ib = ORDER.indexOf(b.id);
  return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
});

export const MODULE_MAP = new Map(MODULES.map((m) => [m.id, m]));

function buildModuleInfos(packState: Record<string, { installed?: boolean; enabled?: boolean }>): ModuleInfo[] {
  return MODULES.filter((m) => m.id !== "external_tools" && m.id !== "dl_face_biometrics").map((m) => {
    const pack = findPack(m.id);
    if (!pack) {
      return {
        id: m.id,
        name: m.name,
        category: m.category,
        accepts: m.accepts,
        description: m.description,
        post: Boolean(m.post),
        collect: m.collect ?? null,
      };
    }
    const st = packState[pack.id];
    return {
      id: m.id,
      name: m.name,
      category: m.category,
      accepts: m.accepts,
      description: m.description,
      post: Boolean(m.post),
      collect: m.collect ?? null,
      downloadable: true,
      installed: Boolean(st?.installed),
      enabled: Boolean(st?.installed && st.enabled !== false),
      sizeEstimate: pack.sizeEstimate,
      badge: pack.badge,
    };
  });
}

export function moduleInfos(): ModuleInfo[] {
  return buildModuleInfos(getPacksStateSync());
}

export async function moduleInfosLive(): Promise<ModuleInfo[]> {
  const st = await loadPacksState();
  return buildModuleInfos(st);
}
