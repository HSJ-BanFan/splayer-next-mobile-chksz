<script setup lang="ts">
import defaultFallback from "@/assets/images/song.jpg";
import { useDecodedImage } from "@/composables/useDecodedImage";

export interface SImgProps {
  /** 图片地址 */
  src?: string;
  /** 占位图地址 */
  fallback?: string;
  /** alt 文字 */
  alt?: string;
}

const props = withDefaults(defineProps<SImgProps>(), {
  fallback: defaultFallback,
  alt: "",
});

const emit = defineEmits<{
  load: [el: HTMLImageElement];
}>();

const {
  decoded: isLoaded,
  imageRef,
  handleLoad: onLoad,
  handleError: onError,
} = useDecodedImage(() => props.src);

watch(isLoaded, (ready) => {
  if (ready && imageRef.value) emit("load", imageRef.value);
});
</script>

<template>
  <div class="relative isolate overflow-hidden">
    <!-- 占位图：封面加载完后淡出移除 -->
    <!-- inset-0 不能省：绝对定位留空 inset 时浏览器用静态位置定位，祖先若有 text-align:center
         （如播放栏的 button）会把它按零宽行内盒居中，导致占位图整体偏移半个边长 -->
    <Transition name="fade">
      <img
        v-if="!isLoaded"
        :src="fallback"
        :alt="alt"
        class="absolute inset-0 w-full h-full object-cover z-0"
      />
    </Transition>
    <!-- 占位图保留到异步解码完成，避免未解码的封面出现空白或半张 -->
    <Transition
      enter-active-class="transition-opacity duration-200"
      leave-active-class="transition-opacity duration-200"
      enter-from-class="opacity-0"
      leave-to-class="opacity-0"
    >
      <div v-if="src" :key="src" class="absolute inset-0 z-1">
        <img
          ref="imageRef"
          :src="src"
          :alt="alt"
          data-cover-image
          class="w-full h-full object-cover transition-opacity duration-200"
          :class="isLoaded ? 'opacity-100' : 'opacity-0'"
          decoding="async"
          loading="lazy"
          @load="onLoad"
          @error="onError"
        />
      </div>
    </Transition>
  </div>
</template>
