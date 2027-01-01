// أنواع مشتركة لملخص التحقيق (تُستخدم في الخادم والواجهة معاً).

export interface PlatformSummaryItem {
  id: number;
  type: string;
  platform: string;
  handle: string;
  url: string | null;
  name: string;
  followers: number | null;
  following: number | null;
  posts: number | null;
  created: string | null;
  lastActive: string | null;
  avatar: string | null;
  relevance: number;
  corroborated: boolean;
  reasons: string[];
  collisionWarning: string | null;
}

export interface ConnectionParent {
  id: number;
  platform: string;
  handle: string;
}

/** صف متابِع/متابَع: يُخزَّن كجدول داخل نتائج الحساب الأب (لا كعقدة في الخريطة) */
export interface ConnectionItem {
  /** مفتاح ثابت للصف: type:value:kind */
  key: string;
  /** معرّف الكيان إن رُقّي الصف لكيان (أو كيان قديم من الإصدارات السابقة) — null إن بقي صفاً في الجدول */
  entityId: number | null;
  /** هل الكيان المرتبط ظاهر في الخريطة (رُقّي يدوياً) */
  promoted: boolean;
  type: string;
  value: string;
  name: string;
  avatar: string | null;
  url: string | null;
  kind: "follower" | "following" | "connection";
  source: string;
  parents: ConnectionParent[];
  relevance: number;
}

export interface ConnectionAccountRow {
  id: number;
  platform: string;
  handle: string;
  url: string | null;
  corroborated: boolean;
  followersListed: number;
  followingListed: number;
  followersTotal: number | null;
  followingTotal: number | null;
}

export interface MutualRow {
  key: string;
  entityId: number | null;
  url: string | null;
  type: string;
  value: string;
  name: string;
  avatar: string | null;
  links: number;
  accounts: string[];
}

export interface ConnectionsSummary {
  accounts: ConnectionAccountRow[];
  followers: ConnectionItem[];
  following: ConnectionItem[];
  /** صلات بلا اتجاه معروف (مثل قوائم GitHub المدمجة) */
  others: ConnectionItem[];
  mutual: MutualRow[];
  totals: { followers: number; following: number; others: number; mutual: number };
}

export interface AliasRow {
  value: string;
  kind: "username" | "platform" | "historic" | "variant";
  platform: string | null;
  corroborated: boolean;
  source: string;
}

export interface ArchiveTimelinePoint {
  at: string | null;
  archive: string;
  name: string;
  handle: string | null;
  followers: number | null;
  following: number | null;
  posts: number | null;
  avatar: string | null;
  bio: string;
}

export interface ArchiveAvatarCluster {
  dhash: string;
  count: number;
  first: string | null;
  last: string | null;
  url: string;
}

export interface ArchiveProfileRow {
  entityId: number;
  platform: string;
  handle: string;
  url: string | null;
  snapshots: number;
  sampled: number;
  first: string | null;
  last: string | null;
  names: string[];
  handles: string[];
  bios: string[];
  followerTrend: { at: string | null; followers: number }[];
  avatarClusters: ArchiveAvatarCluster[];
  timeline: ArchiveTimelinePoint[];
  corroborated: boolean;
}

export interface EmailRegisteredSite {
  site: string;
  category?: string;
  url?: string | null;
  username?: string | null;
  displayName?: string | null;
  note?: string | null;
}

export interface EmailIntelItem {
  entityId: number;
  email: string;
  provider: string | null;
  disposable: boolean;
  checkedSites: number;
  registeredSites: EmailRegisteredSite[];
  gravatar: {
    exists: boolean;
    displayName?: string | null;
    username?: string | null;
    location?: string | null;
    bio?: string | null;
    avatar?: string | null;
  } | null;
}

export interface BreachStealerSample {
  date?: string | null;
  os?: string | null;
  ip?: string | null;
  computer?: string | null;
  malware?: string | null;
  topPasswords?: string[];
  topLogins?: string[];
}

export interface BreachIntelItem {
  entityId: number;
  target: string;
  targetType: string;
  exposed: boolean;
  infostealerCompromised: boolean;
  stealerRecords: number;
  totalUserServices: number;
  totalCorporateServices: number;
  stealerSamples: BreachStealerSample[];
  leakcheckCount: number;
  leakcheckFields: string[];
  leakcheckSources: { name?: string; date?: string }[];
  xonBreaches: {
    name?: string;
    domain?: string;
    date?: string;
    dataClasses?: string[];
    passwordRisk?: string;
    records?: number;
  }[];
  pastesCount: number;
  publicGists: string[];
}

export interface ExtractedPostSample {
  platform: string;
  handle: string;
  text: string;
  url?: string | null;
  at?: string | null;
  likes?: number | null;
  replies?: number | null;
  views?: number | null;
}

export interface ExtractedIntelSummary {
  kunyas: string[];
  roles: string[];
  facts: { kind: string; label?: string; value: string; source: string; quote?: string }[];
  gitAuthors: { user: string; name: string; email: string; commits: number; ownership?: string }[];
  recentPosts: ExtractedPostSample[];
}

export interface SummaryDTO {
  target: {
    seed: string;
    type: string;
    names: { value: string; relevance: number }[];
    locations: { value: string; relevance: number }[];
    emails: { value: string; relevance: number }[];
    phones: { value: string; relevance: number }[];
    cryptos: { value: string; label?: string | null; relevance: number }[];
    bios: { platform: string; handle: string; bio: string; corroborated: boolean }[];
  };
  platforms: PlatformSummaryItem[];
  friends: { id: number; type: string; value: string; relation: string; relevance: number }[];
  content: { tweets: number; replies: number; comments: number; media: number; archived: number };
  links: { domains: string[]; ips: string[]; urls: number };
  emailIntel?: EmailIntelItem[];
  breachIntel?: BreachIntelItem[];
  extractedIntel?: ExtractedIntelSummary;
  /** حد الإثبات المطبّق (قابل للتخصيص) */
  verifiedThreshold: number;
  /** بيانات دون حد الإثبات — تُعرض في قسم «غير مثبت» منفصل */
  unverified: { id: number; type: string; value: string; relevance: number; source: string }[];
  quality: {
    total: number;
    confirmed: number;
    unverifiedHandles: number;
    high: number;
    medium: number;
    low: number;
    dropped: number;
  };
  connections: ConnectionsSummary;
  aliases: AliasRow[];
  archive: ArchiveProfileRow[];
  limits: string[];
  generatedAt: string;
}
