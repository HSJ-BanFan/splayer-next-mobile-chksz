import { computed, getCurrentScope, onScopeDispose, ref } from "vue";
import type { OnlineFeature, OnlineSurface, OnlineSurfaceAvailability } from "@shared/types/online";
import type { Platform, PlatformProfile } from "@shared/types/platform";
import { platform as runtimePlatform } from "@/platform/capabilities";
import { useUserStore } from "@/stores/user";
import { useDataStore } from "@/stores/data";
import {
  getOnlineRoutingPreferences,
  onOnlineRoutingPreferencesChange,
} from "@/composables/usePreferredPlatform";

/** 账号相关卡片的界面呈现，仅影响引导展示而不代表实际认证状态 */
export type AccountPresentation = "guest" | "authenticated";

/** 账号界面呈现策略 */
export interface AccountPresentationPolicy {
  presentation: AccountPresentation;
  /** 为 true 时不展示登录权益、引导、推荐或查看类卡片、弹窗与提示 */
  suppressUpsellCards: boolean;
}

/** 各在线界面入口对应的底层能力 */
const SURFACE_FEATURES: Readonly<Record<OnlineSurface, OnlineFeature>> = {
  personalFm: "recommend",
  dailyRecommend: "recommend",
  heartMode: "recommend",
  likedSongs: "user",
  favorites: "user",
  homeDiscover: "recommend",
};

/** 一次在线功能解析所依赖的登录状态 */
interface OnlineSurfaceContext {
  selectedPlatform: Platform;
  fallbackToNetease: boolean;
  neteaseAuthenticated: boolean;
}

/**
 * 解析单个在线入口的真实可用性
 *
 * 当前阶段只有网易云账号接入登录与在线能力，其他平台缺少真实提供方时按偏好走网易云兜底
 * @param surface - 界面入口
 * @param context - 当前首选平台、兜底策略与网易云登录态
 * @returns 可展示、需要登录或不可用的明确结论
 */
const resolveSurface = (
  surface: OnlineSurface,
  context: OnlineSurfaceContext,
): OnlineSurfaceAvailability => {
  const feature = SURFACE_FEATURES[surface];
  const usesNetease = context.selectedPlatform === "netease" || context.fallbackToNetease;
  if (!usesNetease) {
    return {
      surface,
      state: "unavailable",
      selectedPlatform: context.selectedPlatform,
      feature,
      fallback: false,
    };
  }
  const fallback = context.selectedPlatform !== "netease";
  const base = {
    surface,
    selectedPlatform: context.selectedPlatform,
    feature,
    providerPlatform: "netease" as const,
    providerId: "official:netease",
    fallback,
  };
  if (context.neteaseAuthenticated) {
    return { ...base, state: "available" };
  }
  return { ...base, state: "loginRequired", loginPlatform: "netease" };
};

/**
 * 响应式解析首页与账号内容页的真实在线入口
 * @returns 全部入口的可用性、当前平台账号资料、账号呈现策略与主动刷新方法
 */
export const useOnlineFeatures = () => {
  const user = useUserStore();
  const data = useDataStore();
  const preferences = ref(getOnlineRoutingPreferences());
  const unsubscribe = onOnlineRoutingPreferencesChange((next) => {
    preferences.value = next;
  });
  if (getCurrentScope()) onScopeDispose(unsubscribe);

  /** 当前账号入口所属平台，Android 上仅网易云提供账号资料 */
  const accountPlatform = computed<Platform>(() =>
    runtimePlatform === "android" ? "netease" : preferences.value.preferredPlatform,
  );
  /** 当前平台的账号资料，未登录为 null */
  const accountProfile = computed<PlatformProfile | null>(() => {
    const target = accountPlatform.value;
    if (target === "netease") {
      const profile = user.profile;
      if (!profile) return null;
      return {
        userId: String(profile.userId),
        nickname: profile.nickname,
        avatarUrl: profile.avatarUrl ?? "",
        isVip: (profile.vipType ?? 0) > 0,
      };
    }
    return data.getPlatformProfile(target);
  });
  const account = {
    platform: accountPlatform,
    profile: accountProfile,
    isLoggedIn: computed(() => accountProfile.value !== null),
    adapter: computed(() => null),
    refresh: async (): Promise<PlatformProfile | null> => accountProfile.value,
  };

  const availability = computed<Record<OnlineSurface, OnlineSurfaceAvailability>>(() => {
    const context: OnlineSurfaceContext = {
      selectedPlatform: preferences.value.preferredPlatform,
      fallbackToNetease: preferences.value.fallbackToNetease,
      neteaseAuthenticated: user.isLoggedIn,
    };
    return {
      personalFm: resolveSurface("personalFm", context),
      dailyRecommend: resolveSurface("dailyRecommend", context),
      heartMode: resolveSurface("heartMode", context),
      likedSongs: resolveSurface("likedSongs", context),
      favorites: resolveSurface("favorites", context),
      homeDiscover: resolveSurface("homeDiscover", context),
    };
  });

  /** 界面呈现策略，独立于真实登录态，供登录引导类卡片决定是否展示 */
  const accountPresentation = computed<AccountPresentationPolicy>(() => ({
    presentation: user.isLoggedIn ? "authenticated" : "guest",
    suppressUpsellCards: false,
  }));
  /** 是否抑制登录权益、引导与推荐类卡片 */
  const suppressUpsellCards = computed(() => accountPresentation.value.suppressUpsellCards);

  return {
    availability,
    account,
    accountPresentation,
    suppressUpsellCards,
    refreshAvailability: () => {
      preferences.value = getOnlineRoutingPreferences();
    },
  };
};
