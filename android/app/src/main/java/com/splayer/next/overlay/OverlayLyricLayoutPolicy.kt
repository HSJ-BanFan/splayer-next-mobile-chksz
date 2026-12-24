package com.splayer.next.overlay

/**
 * 竖排歌词固定字号与列高策略
 */
internal object OverlayLyricLayoutPolicy {
    /** 未设置列高上限时保留的屏幕高度比例，避免整列被系统屏幕裁掉 */
    private const val FALLBACK_HEIGHT_PERCENT = 84

    /** 一列歌词的字符与字号，字号始终沿用用户设置 */
    data class Column(val chars: List<Char>, val fontSizeSp: Float)

    /** 竖排第二列的排版输入及其用途 */
    data class SecondColumn(val column: Column, val isTranslation: Boolean)

    /**
     * 生成竖排一列的排版输入
     * @param text - 歌词原文
     * @param configuredFontSizeSp - 用户设置的字号，单位 sp
     * @returns 去空白后的字符序列与固定字号
     */
    fun column(text: String, configuredFontSizeSp: Float): Column = Column(
        text.trim().filterNot { it.isWhitespace() || it == '\u3000' }.toList(),
        configuredFontSizeSp,
    )

    /**
     * 选择竖排第二列的内容
     *
     * 开启翻译且有可显示译文时由译文占用原本的下一句槽位；否则恢复原有的下一句显示规则
     * @param translation - 当前行的译文
     * @param nextLineText - 下一句原文，不存在时为 null
     * @param showTranslation - 是否开启翻译
     * @param doubleLine - 是否显示下一句
     * @param configuredFontSizeSp - 用户设置的歌词字号，单位 sp
     * @returns 第二列内容与用途，没有可显示内容时为 null
     */
    fun secondColumn(
        translation: String,
        nextLineText: String?,
        showTranslation: Boolean,
        doubleLine: Boolean,
        configuredFontSizeSp: Float,
    ): SecondColumn? {
        if (showTranslation) {
            val translated = column(translation, configuredFontSizeSp)
            if (translated.chars.isNotEmpty()) return SecondColumn(translated, isTranslation = true)
        }
        if (!doubleLine || nextLineText == null) return null
        val next = column(nextLineText, configuredFontSizeSp)
        if (next.chars.isEmpty()) return null
        return SecondColumn(next, isTranslation = false)
    }

    /**
     * 计算竖排列的可视高度，长句超出时由滚动显示完整内容
     * @param configuredCapPx - 用户设置的列高上限，单位 px，0 表示未设置
     * @param screenHeightPx - 当前屏幕高度，单位 px
     * @returns 列的最大高度，单位 px
     */
    fun viewportPx(configuredCapPx: Int, screenHeightPx: Int): Int {
        if (configuredCapPx > 0) return configuredCapPx
        if (screenHeightPx <= 0) return 0
        return screenHeightPx * FALLBACK_HEIGHT_PERCENT / 100
    }
}

/** 样式快照变化对歌词窗口的影响范围 */
internal enum class OverlayStyleUpdate {
    /** 没有任何字段变化 */
    NONE,

    /** 只有锁定状态变化，只需切换触摸穿透与窗口透明度 */
    TOUCH_ONLY,

    /** 排版或外观变化，需要完整重绘 */
    FULL,
}

/**
 * 判断两份样式快照之间需要执行哪一级更新
 * @param previous - 当前已应用的样式
 * @param next - 新下发的样式
 * @returns 无变化、仅触摸状态变化或需要完整重绘
 */
internal fun classifyOverlayStyleUpdate(previous: OverlayStyle, next: OverlayStyle): OverlayStyleUpdate =
    when {
        previous == next -> OverlayStyleUpdate.NONE
        previous.copy(locked = next.locked) == next -> OverlayStyleUpdate.TOUCH_ONLY
        else -> OverlayStyleUpdate.FULL
    }
