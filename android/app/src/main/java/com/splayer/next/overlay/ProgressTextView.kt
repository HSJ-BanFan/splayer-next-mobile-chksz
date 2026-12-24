package com.splayer.next.overlay

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.os.SystemClock
import android.text.Layout
import android.util.Log
import android.view.animation.LinearInterpolator
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.max

/**
 * 按像素推进的高亮文本
 *
 * 用「未播放色画一遍整段 + 裁剪到已播放区域再用已播放色画一遍」代替沿用整字的
 * `ForegroundColorSpan` 切换，高亮边缘可以停在两个字之间任意像素上，逐字歌词因此是连续推进
 * 而不是一个字一个字地跳。排版交给 `TextView`；横排装不下时整段按跑马灯平移，其余情况按进度滚动
 * @param context - 上下文
 */
internal class ProgressTextView(context: Context) : TextView(context) {
    private companion object {
        /** 播放边缘走到视口这个比例就开始滚动，让下一段在贴到边界之前先露出来 */
        private const val SCROLL_TRIGGER_RATIO = 0.62f

        /** 停止跟滚后落位到整字边界的过渡时长 */
        private const val SCROLL_SETTLE_MS = 160L

        /** 截断处的省略号，只在被钳制且不滚动的横排里出现 */
        private const val ELLIPSIS = "…"

        /** 跑马灯速度，单位 dp/s：慢到看得清，又不至于一句唱完还没走到行尾 */
        private const val MARQUEE_SPEED_DP_PER_SEC = 56f

        /** 跑马灯停在行首的时长，留出看清开头的时间 */
        private const val MARQUEE_START_HOLD_MS = 700L

        /** 偏移变化不到该像素值就不重绘，行首行尾的停顿期间不空转 */
        private const val MARQUEE_REDRAW_PX = 0.5f
    }

    /** 已播放区域的颜色 */
    var playedColor: Int = Color.WHITE
        set(value) {
            field = value
            invalidate()
        }

    /** 未播放区域的颜色 */
    var unplayedColor: Int = Color.WHITE
        set(value) {
            field = value
            invalidate()
        }

    /** 是否竖排，竖排时进度沿 y 轴推进，横排沿 x 轴推进 */
    var vertical: Boolean = false

    /** 实际触发绘制的次数，供逐字推进的性能统计读取 */
    var renderCount: Int = 0
        private set

    /** 清零绘制计数，窗口重新显示时调用，避免把上一条歌词的数据算进来 */
    fun resetRenderCount() {
        renderCount = 0
    }

    /** 当前进度，0-1 */
    private var ratio: Float = 0f

    /** 已播放像素长度，用于过滤不足 1px 的推进 */
    private var playedPx: Int = 0

    /** 缓存的总长度：横排为各行宽度之和，竖排为排版高度 */
    private var totalLength: Float = 0f

    /** 是否允许内部滚动，只有设置了横排宽度上限或竖排高度上限时才打开 */
    var scrollEnabled: Boolean = false

    /** 截断处是否不画省略号，切句叠层整行淡出时按整字收边即可，补省略号反而突兀 */
    var hideEllipsis: Boolean = false

    /** 当前滚动偏移，横排是 x、竖排是 y，单位 px */
    private var scrollOffset = 0f

    /** 滚动目标值，跟随播放时与连续偏移一致，暂停后落在整字边界上 */
    private var scrollTarget = 0f

    /** 播放中为 true：纵向偏移连续跟随已播放边缘；暂停后落位到整字边界 */
    var scrollPlaying: Boolean = false
        private set

    /** 静止时是否吸附到整字边界，切句叠层复制的是运动中画面，需要保持原偏移 */
    var settleToGlyphWhenIdle: Boolean = true

    /** 暂停落位后重新起播时保留的偏移下限，避免起播瞬间回跳到落位前的连续偏移 */
    private var resumeFloor = 0f

    /** 起播时落位造成的偏差幅度，连续偏移跌出这个范围视为向后拖动定位 */
    private var resumeSpan = 0f

    /** 滚动动画的起止偏移，过渡期间按纯逻辑插值函数计算当前偏移 */
    private var scrollAnimStart = 0f
    private var scrollAnimTarget = 0f

    /** 复用的滚动动画，只负责推进 0-1 的线性进度，具体偏移由策略函数插值 */
    private val scrollAnimator = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = SCROLL_SETTLE_MS
        interpolator = LinearInterpolator()
    }

    /** 滚动动画的起始时刻，动画结束时用来算这一段的时长 */
    private var scrollStartedAt = 0L

    /** 当前滚动偏移，供几何日志读取 */
    val scrollAmount: Float
        get() = scrollOffset

    /** 是否走横向跑马灯，横排单行时打开，文本放得下就完全不动 */
    var marqueeEnabled: Boolean = false

    /** 当前行已经唱过的时长，跑马灯的相位只由它推算，丢帧或暂停后恢复都不会跑偏 */
    var marqueeElapsed: Long = 0L
        private set

    /** 最近一次绘制用的滚动偏移，跑马灯与进度滚动共用，供几何日志读取 */
    var drawnOffset: Float = 0f
        private set

    /** 当前进度，供切句过渡把旧主行的画面复制到叠层 */
    val playedRatio: Float
        get() = ratio

    /**
     * 直接落位滚动偏移，供切句过渡把旧主行的滚动位置复制到叠层
     * @param amount - 目标偏移，单位 px，负数按 0 处理
     */
    fun snapScrollTo(amount: Float) {
        scrollAnimator.cancel()
        val clamped = amount.coerceAtLeast(0f)
        scrollOffset = clamped
        scrollTarget = clamped
        invalidate()
    }

    init {
        scrollAnimator.addUpdateListener { animation ->
            scrollOffset = LyricScrollPolicy.interpolate(
                scrollAnimStart,
                scrollAnimTarget,
                animation.animatedValue as Float,
            )
            invalidate()
        }
        scrollAnimator.addListener(object : AnimatorListenerAdapter() {
            override fun onAnimationStart(animation: Animator) {
                scrollStartedAt = SystemClock.elapsedRealtime()
            }

            override fun onAnimationEnd(animation: Animator) {
                Log.d("LyricOverlay", "autoscroll end offset=${scrollOffset.toInt()} ms=${SystemClock.elapsedRealtime() - scrollStartedAt}")
            }
        })
    }

    /** 换行或尺寸变化后把滚动与跑马灯一起归零，新的一句从行首开始显示 */
    fun resetScroll() {
        scrollAnimator.cancel()
        scrollOffset = 0f
        scrollTarget = 0f
        clearResumeFloor()
        marqueeElapsed = 0L
        drawnOffset = 0f
        invalidate()
    }

    /**
     * 切换滚动跟随状态
     * @param playing - 播放中为 true，暂停或停止为 false
     */
    fun setScrollPlaying(playing: Boolean) {
        if (scrollPlaying == playing) return
        scrollPlaying = playing
        if (playing) rememberResumeFloor() else clearResumeFloor()
        if (!playing && scrollEnabled) invalidate()
    }

    /** 记录起播瞬间落位边界比连续偏移多出的距离，作为重新跟滚前的下限 */
    private fun rememberResumeFloor() {
        val layout = layout
        val viewport = verticalViewport()
        if (!scrollEnabled || layout == null || viewport <= 0f || totalLength <= viewport) {
            clearResumeFloor()
            return
        }
        val bounds = glyphBounds(layout)
        val rawNow = LyricScrollPolicy.followOffset(
            (ratio * totalLength).toInt().toFloat(),
            viewport,
            SCROLL_TRIGGER_RATIO,
            LyricScrollPolicy.maxAlignedOffset(bounds, viewport),
        )
        resumeFloor = scrollOffset
        resumeSpan = (scrollOffset - rawNow).coerceAtLeast(0f)
    }

    /** 清除起播下限，暂停、换行或重置时调用 */
    private fun clearResumeFloor() {
        resumeFloor = 0f
        resumeSpan = 0f
    }

    /**
     * 停止跟滚后把偏移对齐到整字边界
     *
     * 只对纵向滚动生效；落位动画途中仍按连续偏移绘制，结束后上下边缘只剩完整字形
     */
    fun settleScroll() {
        if (!scrollEnabled || !isAttachedToWindow) return
        val layout = layout ?: return
        val viewport = verticalViewport()
        if (viewport <= 0f) return
        val bounds = glyphBounds(layout)
        val target = LyricScrollPolicy.snapUp(scrollOffset, bounds)
            .coerceAtMost(LyricScrollPolicy.maxAlignedOffset(bounds, viewport))
        if (abs(target - scrollOffset) < MARQUEE_REDRAW_PX) {
            scrollAnimator.cancel()
            scrollOffset = target
            scrollTarget = target
            invalidate()
            return
        }
        startScrollAnimation(target)
    }

    /**
     * 从当前偏移平滑过渡到对齐后的目标偏移
     * @param target - 目标偏移，px，必须落在字形边界上
     */
    private fun startScrollAnimation(target: Float) {
        scrollAnimator.cancel()
        scrollAnimStart = scrollOffset
        scrollAnimTarget = target
        scrollTarget = target
        scrollAnimator.start()
    }

    /** 纵向滚动的可视高度，扣掉上下内边距 */
    private fun verticalViewport(): Float =
        (height - compoundPaddingTop - compoundPaddingBottom).coerceAtLeast(0).toFloat()

    /**
     * 跟随已播放边缘推进纵向滚动
     *
     * 播放中偏移按像素连续增长，不再吸附到整字边界，逐帧只改平移量；暂停或拖动定位时
     * 直接落位到整字边界，保证静止画面上下都只出现完整字形
     * @param edge - 已播放像素长度，纵向为 y 方向
     */
    private fun followPlayedEdge(edge: Int) {
        if (!scrollEnabled) return
        val layout = layout ?: return
        val viewport = verticalViewport()
        if (viewport <= 0f || totalLength <= viewport) return
        val bounds = glyphBounds(layout)
        val maxOffset = LyricScrollPolicy.maxAlignedOffset(bounds, viewport)
        val raw = LyricScrollPolicy.followOffset(
            edge.toFloat(),
            viewport,
            SCROLL_TRIGGER_RATIO,
            maxOffset,
        )
        if (scrollPlaying) {
            scrollAnimator.cancel()
            var next = raw
            if (resumeFloor > 0f) {
                // 连续偏移追上落位边界前先停在原地，跌出落位偏差说明是向后定位，立即放开
                if (raw >= resumeFloor || raw < resumeFloor - resumeSpan - 1f) {
                    clearResumeFloor()
                } else {
                    next = resumeFloor
                }
            }
            scrollTarget = next
            // 不足半像素的推进先不重绘，差值在后续帧累计后再一起画出来
            if (abs(next - scrollOffset) < MARQUEE_REDRAW_PX) return
            scrollOffset = next
            invalidate()
            return
        }
        val aligned = LyricScrollPolicy.snapUp(raw, bounds).coerceAtMost(maxOffset)
        if (abs(aligned - scrollOffset) < MARQUEE_REDRAW_PX && !scrollAnimator.isRunning) return
        scrollAnimator.cancel()
        scrollOffset = aligned
        scrollTarget = aligned
        invalidate()
    }

    /**
     * 推进跑马灯
     *
     * 偏移只由行内已播放的时长推算，暂停、丢帧、拖动进度条之后都不会停在错误的位置；
     * 预测出来的偏移没跨过半个像素就不重绘，行首与行尾的停顿期间一帧都不会多画
     * @param elapsed - 当前行已播放的时长，毫秒
     */
    fun setMarqueeElapsed(elapsed: Long) {
        if (!marqueeEnabled || elapsed == marqueeElapsed) return
        marqueeElapsed = elapsed
        val layout = layout ?: return
        val distance = marqueeDistanceOf(layout)
        if (distance <= 0f) return
        if (abs(marqueeOffsetAt(elapsed, distance) - drawnOffset) < MARQUEE_REDRAW_PX) return
        postInvalidateOnAnimation()
    }

    /**
     * 跑马灯需要滚多远
     *
     * 视口装不下才滚；距离取超宽部分并向上对齐到整字边界，停在行尾时左侧正好从一个整字开始、
     * 右侧留一点空白，两端都不会切出半个字
     * @param layout - 当前排版
     * @returns 滚动距离，px，文本放得下时为 0
     */
    private fun marqueeDistanceOf(layout: Layout): Float {
        val usable = (width - compoundPaddingLeft - compoundPaddingRight).toFloat()
        if (usable <= 0f) return 0f
        val overflow = layout.getLineWidth(0) - usable
        if (overflow <= 0f) return 0f
        return snapToGlyph(overflow, layout)
    }

    /**
     * 跑马灯的偏移
     *
     * 行首停顿后单向滚到行尾并一直停住，换句时随滚动基准清零；时长由距离与速度决定，
     * 于是同一句歌词的偏移只跟已经唱过的时长有关，回算不累积误差且不会中途弹回
     * @param elapsed - 当前行已播放的时长，毫秒
     * @param distance - 需要滚动的距离，px
     * @returns 横向偏移，px
     */
    private fun marqueeOffsetAt(elapsed: Long, distance: Float): Float {
        val speedPx = MARQUEE_SPEED_DP_PER_SEC * resources.displayMetrics.density
        return LyricScrollPolicy.marqueeOffset(elapsed, distance, speedPx, MARQUEE_START_HOLD_MS)
    }

    /**
     * 把滚动偏移对齐到整字边界
     *
     * 视口首字只允许整字进出：偏移向上取整到下一个字形起点，动画中间的每一帧也要走这里，
     * 因此任何一帧都不会在边界上留下 1-3px 的残边；横排按字符宽度累加，竖排按整行高度累加
     * @param offset - 期望的滚动偏移，px
     * @param layout - 当前排版
     * @returns 不小于 `offset` 的最小字形边界
     */
    private fun snapToGlyph(offset: Float, layout: Layout): Float =
        LyricScrollPolicy.snapUp(offset, glyphBounds(layout))

    /**
     * 整字边界表，同一份排版只算一次
     *
     * 逐帧滚动时每帧都要对齐，逐字 measureText 是 JNI 调用，缓存后一帧只做一次比较
     * @param layout - 当前排版
     * @returns 从小到大的字形边界，第一个为 0、最后一个为总长
     */
    private fun glyphBounds(layout: Layout): FloatArray {
        if (glyphBoundsLayout === layout) return glyphBoundsCache
        val count = if (vertical) {
            layout.lineCount
        } else {
            layout.getLineEnd(0) - layout.getLineStart(0)
        }
        val bounds = FloatArray(count + 1)
        if (vertical) {
            var acc = 0f
            for (line in 0 until count) {
                acc += (layout.getLineBottom(line) - layout.getLineTop(line)).toFloat()
                bounds[line + 1] = acc
            }
        } else {
            val start = layout.getLineStart(0)
            var acc = 0f
            for (i in 0 until count) {
                acc += paint.measureText(layout.text, start + i, start + i + 1)
                bounds[i + 1] = acc
            }
        }
        glyphBoundsLayout = layout
        glyphBoundsCache = bounds
        return bounds
    }

    /** 复用裁剪路径，绘制过程中不分配新对象 */
    private val clipPath = Path()

    /** 整字边界表及其对应的排版，排版换了就重算 */
    private var glyphBoundsLayout: Layout? = null
    private var glyphBoundsCache = FloatArray(0)

    /** 截断用的裁剪路径，同样复用 */
    private val textClip = Path()

    /** 上一次截断日志的键，避免每帧重复打同一行 */
    private var lastEllipsizeKey = ""

    /** 上一次裁切日志的键，只在裁切点变化时打印 */
    private var lastClipKey = ""

    /**
     * 设置播放进度
     * @param value - 0 到 1 的比例，超出范围会被截断
     */
    fun setPlayedRatio(value: Float) {
        ratio = value.coerceIn(0f, 1f)
        if (totalLength <= 0f) {
            // 还没排版，像素长度算不出来，等 onDraw 里按新长度补算
            playedPx = -1
            renderCount++
            postInvalidateOnAnimation()
            return
        }
        val px = (ratio * totalLength).toInt()
        if (px == playedPx) return
        playedPx = px
        renderCount++
        // 只在像素级变化时排队重绘，60fps 的帧回调里绝大多数调用到这里就返回
        postInvalidateOnAnimation()
        followPlayedEdge(px)
    }

    /** 文本或排版变化后，之前缓存的长度与像素进度都失效 */
    override fun onTextChanged(text: CharSequence?, start: Int, lengthBefore: Int, lengthAfter: Int) {
        super.onTextChanged(text, start, lengthBefore, lengthAfter)
        totalLength = 0f
        playedPx = -1
    }

    override fun onDraw(canvas: Canvas) {
        val layout = layout
        if (layout == null) {
            super.onDraw(canvas)
            return
        }
        refreshTotalLength(layout)
        if (playedPx < 0) playedPx = (ratio * totalLength).toInt()
        val target = playedPx.coerceIn(0, totalLength.toInt())

        val paint = paint
        val previousColor = paint.color
        // 和 TextView 自身一样把排版坐标平移到内容区左上角，padding 与 gravity 的偏移才不会让裁剪错位；
        // 横排装不下时走跑马灯、竖排超长时走进度滚动，两者互斥，共用同一份平移量；
        // 运动中按像素平移，只有静止或停顿落位时才对齐到整字边界
        val distance = if (marqueeEnabled) marqueeDistanceOf(layout) else 0f
        val marquee = marqueeOffsetAt(marqueeElapsed, distance)
        val marqueeSettled = marquee <= 0f || marquee >= distance
        val boundaries = if (distance > 0f || scrollEnabled) glyphBounds(layout) else null
        val scrollAnimating = scrollEnabled && scrollAnimator.isRunning
        val scrollIdleSnap = scrollEnabled && !scrollAnimating && !scrollPlaying && settleToGlyphWhenIdle
        val offset = when {
            distance > 0f && boundaries != null ->
                if (marqueeSettled) LyricScrollPolicy.snapUp(marquee, boundaries) else marquee
            scrollEnabled && boundaries != null ->
                if (scrollIdleSnap) {
                    LyricScrollPolicy.snapDown(scrollOffset, boundaries)
                } else {
                    scrollOffset.coerceAtLeast(0f)
                }
            else -> 0f
        }
        drawnOffset = offset
        // 运动中的帧按视口矩形裁切，允许字形从边缘滚进滚出；静止后按完整字形边界收边
        val moving = (distance > 0f && !marqueeSettled) ||
            (
                scrollEnabled && boundaries != null && !scrollIdleSnap &&
                    abs(offset - LyricScrollPolicy.snapDown(offset, boundaries)) > 0.01f
                )
        val cut = if (moving) null else truncateCut(layout, offset)
        canvas.save()
        canvas.translate(
            compoundPaddingLeft.toFloat() - if (vertical) 0f else offset,
            extendedPaddingTop.toFloat() - if (vertical) offset else 0f,
        )
        if (moving) {
            if (vertical) {
                // 纵向滚动途中上下允许半个字滚出视口，按纵向视口矩形裁切
                canvas.clipRect(0f, offset, layout.width.toFloat(), offset + verticalViewport())
            } else {
                val usable = (width - compoundPaddingLeft - compoundPaddingRight).toFloat()
                canvas.clipRect(offset, 0f, offset + usable, layout.height.toFloat())
            }
        } else if (cut != null) {
            // 内容被视口切掉时按字形边界裁剪，半个字不留在边界上
            canvas.clipPath(truncateClip(layout, cut))
        }
        paint.color = unplayedColor
        layout.draw(canvas)
        if (target > 0) {
            canvas.save()
            canvas.clipPath(playedClip(layout, target.toFloat()))
            paint.color = playedColor
            layout.draw(canvas)
            canvas.restore()
        }
        canvas.restore()
        if (cut != null && cut.ellipsis) {
            paint.color = if (target >= cut.cutX) playedColor else unplayedColor
            canvas.drawText(
                ELLIPSIS,
                compoundPaddingLeft + cut.cutX,
                extendedPaddingTop + cut.baseline,
                paint,
            )
        }
        paint.color = previousColor
    }

    /**
     * 按字形边界求截断位置
     *
     * 内容超出视口时（宽度钳制未滚动、滚动到中段、竖排高度钳制）逐字累加
     * `measureText`/行高，停在最后一个完整字上，半个字不留在边界外侧；横排非滚动且不走跑马灯时
     * 再在截断处补一个省略号，滚动与跑马灯状态下不发省略号（整行平移，位置每帧都在变）
     * @param layout - 当前排版
     * @param offset - 本次绘制使用的滚动偏移，已对齐到整字边界
     * @returns 截断界限与是否需要省略号，未越界返回 null
     */
    private fun truncateCut(layout: Layout, offset: Float): TruncateCut? {
        if (vertical) {
            val usable = (height - compoundPaddingTop - compoundPaddingBottom).toFloat()
            if (usable <= 0f) return null
            val bounds = glyphBounds(layout)
            // 上下边界都落在字形边界上，视口高度不是字高整数倍时底部留白而不是露半个字
            val window = LyricScrollPolicy.visibleGlyphWindow(bounds, offset, usable)
            if (window.end >= bounds[bounds.size - 1]) return null
            logClip(window.end, offset + usable)
            return TruncateCut(layout.width.toFloat(), window.end, false, 0f)
        }
        val usable = (width - compoundPaddingLeft - compoundPaddingRight).toFloat()
        if (usable <= 0f) return null
        val limit = offset + usable
        val last = layout.lineCount - 1
        if (last < 0) return null
        val start = layout.getLineStart(last)
        val end = layout.getLineEnd(last)
        if (end - start <= 0) return null
        // 整行放得下就不要裁，否则给省略号预留的宽度会把最后一个字挤掉
        if (paint.measureText(layout.text, start, end) <= limit) return null
        // 滚动、跑马灯或叠层淡出时不发省略号，截断处直接收边；其余情况给它留出位置
        val ellipsis = !scrollEnabled && !hideEllipsis && !marqueeEnabled
        val ellipsisWidth = if (ellipsis) paint.measureText(ELLIPSIS) else 0f
        val text = layout.text
        var acc = 0f
        var kept = 0
        for (i in start until end) {
            val advance = paint.measureText(text, i, i + 1)
            if (acc + advance > limit - ellipsisWidth) break
            acc += advance
            kept++
        }
        if (kept >= end - start) return null
        if (ellipsis) {
            val key = "$kept/${end - start}/${limit.toInt()}"
            if (key != lastEllipsizeKey) {
                lastEllipsizeKey = key
                Log.d("LyricOverlay", "ellipsize keep=$kept total=${end - start} limit=${limit.toInt()}")
            }
        }
        logClip(acc, limit)
        val baseline = layout.getLineBaseline(last).toFloat()
        return TruncateCut(acc, layout.height.toFloat(), ellipsis, baseline)
    }

    /**
     * 打印裁切点，验收时要能对上"最右是完整字形"
     * @param cut - 裁切位置，横排是 x 像素、竖排是 y 像素
     * @param limit - 本次裁切对应的可视界限
     */
    private fun logClip(cut: Float, limit: Float) {
        val key = "${cut.toInt()}/${limit.toInt()}/$scrollEnabled/$vertical"
        if (key == lastClipKey) return
        lastClipKey = key
        val axis = if (vertical) "y" else "x"
        Log.d(
            "LyricOverlay",
            "clip $axis=${cut.toInt()} limit=${limit.toInt()} scroll=$scrollEnabled vertical=$vertical",
        )
    }

    /**
     * 截断用的裁剪路径
     * @param layout - 当前排版
     * @param cut - 截断界限，横排取 x、竖排取 y
     * @returns 复用的裁剪路径
     */
    private fun truncateClip(layout: Layout, cut: TruncateCut): Path {
        textClip.rewind()
        if (vertical) {
            textClip.addRect(0f, 0f, layout.width.toFloat(), cut.cutY, Path.Direction.CW)
            return textClip
        }
        val last = layout.lineCount - 1
        for (line in 0 until last) {
            textClip.addRect(
                0f,
                layout.getLineTop(line).toFloat(),
                layout.width.toFloat(),
                layout.getLineBottom(line).toFloat(),
                Path.Direction.CW,
            )
        }
        textClip.addRect(
            0f,
            layout.getLineTop(last).toFloat(),
            cut.cutX,
            layout.getLineBottom(last).toFloat(),
            Path.Direction.CW,
        )
        return textClip
    }

    /**
     * 截断结果
     * @param cutX - 横排裁剪到的 x 偏移，px
     * @param cutY - 竖排裁剪到的 y 偏移，px
     * @param ellipsis - 是否需要在截断处补省略号
     * @param baseline - 省略号基线，px
     */
    private class TruncateCut(
        val cutX: Float,
        val cutY: Float,
        val ellipsis: Boolean,
        val baseline: Float,
    )

    /**
     * 重算缓存的排版总长度
     * @param layout - 当前排版
     */
    private fun refreshTotalLength(layout: Layout) {
        val total = if (vertical) {
            layout.height.toFloat()
        } else {
            var sum = 0f
            for (line in 0 until layout.lineCount) sum += layout.getLineWidth(line)
            sum
        }
        if (total != totalLength) totalLength = total
    }

    /**
     * 已播放区域的裁剪路径
     *
     * 横排按行累加宽度，已走完的行整行裁满，正在推进的行裁到前缀宽度；竖排直接按 y 裁剪
     * @param layout - 当前排版
     * @param played - 已播放像素长度
     * @returns 复用的裁剪路径
     */
    private fun playedClip(layout: Layout, played: Float): Path {
        clipPath.rewind()
        if (vertical) {
            clipPath.addRect(0f, 0f, width.toFloat(), played, Path.Direction.CW)
            return clipPath
        }
        var consumed = 0f
        for (line in 0 until layout.lineCount) {
            val lineWidth = layout.getLineWidth(line)
            val take = (played - consumed).coerceIn(0f, lineWidth)
            if (take <= 0f) break
            val left = layout.getLineLeft(line)
            clipPath.addRect(
                left,
                layout.getLineTop(line).toFloat(),
                left + take,
                layout.getLineBottom(line).toFloat(),
                Path.Direction.CW,
            )
            if (take < lineWidth) break
            consumed += lineWidth
        }
        return clipPath
    }
}
