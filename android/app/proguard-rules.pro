# Capacitor 运行时与插件通过反射加载，必须整体保留
-keep class com.getcapacitor.** { *; }
-keep class com.splayer.next.plugins.** { *; }

# 反射调用的 @PluginMethod / @CapacitorPlugin 注解必须保留
-keepattributes *Annotation*, Signature, InnerClasses, EnclosingMethod

# androidx.media3 session 通过 Binder 跨进程回传，保留其公开 API
-keep class androidx.media3.session.** { *; }
-dontwarn androidx.media3.**

# OkHttp 5 在 JVM 上是多平台实现，无需警告
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# 保留行号信息便于定位线上崩溃
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# QuickJS JNI 原生桥接、异常与绑定类型需保留，避免 R8 混淆或裁剪反射/JNI 回调成员
-keepclasseswithmembers class com.dokar.quickjs.** {
    native <methods>;
}
-keep class com.dokar.quickjs.QuickJs { *; }
-keep class com.dokar.quickjs.QuickJsException { *; }
-keep class com.dokar.quickjs.QuickJsInterruptedException { *; }
-keep class com.dokar.quickjs.MemoryUsage { *; }
-keep class com.dokar.quickjs.StackLocation { *; }
-keep class com.dokar.quickjs.binding.** { *; }
-keep class com.dokar.quickjs.internal.** { *; }
-keep class com.splayer.next.plugins.quickjs.** { *; }
-dontwarn kotlin.UByteArray
