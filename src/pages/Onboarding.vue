<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { CURRENT_AGREEMENT_VERSION } from "@shared/constants/agreement";
import WindowControls from "@/components/layout/WindowControls.vue";
import StepLanguage from "@/components/onboarding/StepLanguage.vue";
import StepAppearance from "@/components/onboarding/StepAppearance.vue";
import StepPermissions from "@/components/onboarding/StepPermissions.vue";
import StepLibrary from "@/components/onboarding/StepLibrary.vue";
import StepLogin from "@/components/onboarding/StepLogin.vue";
import StepAgreement from "@/components/onboarding/StepAgreement.vue";

const { t } = useI18n();
const router = useRouter();
const settings = useSettingsStore();

/** 六步引导：语言、外观、权限、音乐库、账号、协议 */
const STEPS = [
  { key: "language", component: StepLanguage },
  { key: "appearance", component: StepAppearance },
  { key: "permissions", component: StepPermissions },
  { key: "library", component: StepLibrary },
  { key: "login", component: StepLogin },
  { key: "agreement", component: StepAgreement },
] as const;

const currentIndex = ref(0);
const direction = ref<"forward" | "backward">("forward");

const currentStep = computed(() => STEPS[currentIndex.value]);

/** 进度条填充宽度与右侧 n / 6 同源，避免分段权重与数字对不上 */
const progressPercent = computed(() => `${((currentIndex.value + 1) / STEPS.length) * 100}%`);
const isFirst = computed(() => currentIndex.value === 0);
const isLast = computed(() => currentIndex.value === STEPS.length - 1);

const goNext = async (): Promise<void> => {
  if (isLast.value) {
    await complete();
    return;
  }
  direction.value = "forward";
  currentIndex.value += 1;
};

const goBack = (): void => {
  if (isFirst.value) return;
  direction.value = "backward";
  currentIndex.value -= 1;
};

const completing = ref(false);

/** 保存协议版本和引导状态后进入主页 */
const complete = async (): Promise<void> => {
  if (completing.value) return;
  completing.value = true;
  try {
    if (!(await settings.setSystem("system.agreedAgreementVersion", CURRENT_AGREEMENT_VERSION)))
      return;
    if (!(await settings.setSystem("system.onboardingCompleted", true))) return;
    await router.replace("/");
  } finally {
    completing.value = false;
  }
};
</script>

<template>
  <div
    class="s-safe-page flex h-screen w-screen flex-col overflow-hidden bg-app pt-[var(--safe-top)] text-on-surface"
  >
    <div class="app-drag-region h-16 shrink-0 flex items-center justify-end px-3">
      <WindowControls direct-quit />
    </div>

    <div
      class="flex-1 min-h-0 flex flex-col items-center px-8 py-6 lt-compact:px-5 lt-compact:py-4"
    >
      <div class="w-full max-w-2xl flex-1 min-h-0 flex flex-col">
        <header class="flex items-center gap-4 mb-8 shrink-0">
          <div class="flex-1 min-w-0 h-1.5 overflow-hidden rounded-full bg-on-surface/12">
            <div
              class="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
              :style="{ width: progressPercent }"
            />
          </div>
          <span class="text-xs text-on-surface-variant/50 tabular-nums shrink-0">
            {{ currentIndex + 1 }} / {{ STEPS.length }}
          </span>
        </header>

        <div class="relative flex-1 min-h-0 flex flex-col">
          <Transition :name="direction === 'forward' ? 'slide-fwd' : 'slide-back'" mode="out-in">
            <component
              :is="currentStep.component"
              :key="currentStep.key"
              v-bind="isLast ? { loading: completing } : {}"
              @next="goNext"
              @back="goBack"
              @skip="goNext"
            />
          </Transition>
        </div>
      </div>
    </div>

    <footer class="shrink-0 text-center pt-3 pb-5">
      <span class="text-xs text-on-surface-variant/40">{{ t("onboarding.footer") }}</span>
    </footer>
  </div>
</template>

<style scoped>
.slide-fwd-enter-active,
.slide-fwd-leave-active,
.slide-back-enter-active,
.slide-back-leave-active {
  transition:
    opacity 0.24s ease,
    transform 0.24s ease;
}
.slide-fwd-enter-from {
  opacity: 0;
  transform: translateX(24px);
}
.slide-fwd-leave-to {
  opacity: 0;
  transform: translateX(-24px);
}
.slide-back-enter-from {
  opacity: 0;
  transform: translateX(-24px);
}
.slide-back-leave-to {
  opacity: 0;
  transform: translateX(24px);
}
</style>
