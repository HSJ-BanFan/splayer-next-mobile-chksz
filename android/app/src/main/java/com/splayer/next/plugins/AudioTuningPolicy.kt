/**
 * 均衡器频段映射与播放参数计算，供原生播放服务与 JVM 单测共用
 */
internal object AudioTuningPolicy {
    const val MIN_SPEED = 0.5f
    const val MAX_SPEED = 2.0f
    const val MIN_PITCH_SEMITONES = -12
    const val MAX_PITCH_SEMITONES = 12
    const val MIN_PREAMP_DB = 0f
    const val MAX_PREAMP_DB = 12f
    const val MAX_BANDS = 32
    private const val MAX_BAND_GAIN_DB = 24f
    private val EQUALIZER_FREQUENCIES_HZ = doubleArrayOf(31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0)

    /**
     * 校验均衡器请求，越界时抛出而非静默截断
     * @param bands - 请求频段增益 dB
     * @param preamp - 前置增益 dB
     */
    fun validateEqualizerRequest(bands: FloatArray, preamp: Float) {
        require(bands.isNotEmpty() && bands.size <= MAX_BANDS) { "均衡器频段数量无效" }
        require(bands.all { it.isFinite() && it in -MAX_BAND_GAIN_DB..MAX_BAND_GAIN_DB }) { "均衡器频段增益超出范围" }
        require(preamp.isFinite() && preamp in MIN_PREAMP_DB..MAX_PREAMP_DB) { "前置增益仅支持 0 至 12 dB" }
    }

    /**
     * 校验速度与音调设置
     * @param speed - 播放倍率
     * @param semitones - 半音偏移
     */
    fun validatePlayback(speed: Float, semitones: Float) {
        require(speed.isFinite() && speed in MIN_SPEED..MAX_SPEED) { "播放速度超出范围" }
        require(semitones.isFinite() && semitones in MIN_PITCH_SEMITONES.toFloat()..MAX_PITCH_SEMITONES.toFloat() && semitones == semitones.toInt().toFloat()) { "音调偏移必须为 -12 至 12 的整数半音" }
    }

    /**
     * 计算 ExoPlayer 的独立音调因子
     * @param speed - 播放倍率
     * @param semitones - 半音偏移
     * @param pitchSync - true 时按半音独立移调，false 时随速度磁带变调并忽略半音偏移
     * @returns 大于 0 的音调倍率
     */
    fun pitchFactor(speed: Float, semitones: Int, pitchSync: Boolean): Float =
        if (pitchSync) Math.pow(2.0, semitones / 12.0).toFloat() else speed

    /**
     * 把界面频段增益映射到设备真实频段
     *
     * 数量一致时按索引直连；旧版固定 10 段用对数频率线性插值到设备中心频率，其它数量按索引重采样；
     * 任一结果都裁剪到设备真实范围，避免窄范围设备拒绝整组均衡设置
     * @param gains - 界面频段增益 dB
     * @param centersHz - 设备真实中心频率 Hz
     * @param minDb - 设备最小增益 dB
     * @param maxDb - 设备最大增益 dB
     * @returns 与设备频段一一对应的增益 dB
     */
    fun mapBandGains(gains: FloatArray, centersHz: DoubleArray, minDb: Float, maxDb: Float): FloatArray {
        require(gains.isNotEmpty() && centersHz.isNotEmpty()) { "均衡器频段为空" }
        val result = FloatArray(centersHz.size)
        if (gains.size == centersHz.size) {
            for (index in gains.indices) result[index] = gains[index].coerceIn(minDb, maxDb)
            return result
        }
        if (gains.size == EQUALIZER_FREQUENCIES_HZ.size) {
            for (index in centersHz.indices) {
                val frequency = centersHz[index].coerceAtLeast(1.0)
                result[index] = logInterpolate(EQUALIZER_FREQUENCIES_HZ, gains, frequency).coerceIn(minDb, maxDb)
            }
            return result
        }
        for (index in result.indices) {
            val source = index.toFloat() * (gains.size - 1) / result.size.coerceAtLeast(1)
            val lower = source.toInt().coerceIn(0, gains.size - 1)
            val upper = (lower + 1).coerceAtMost(gains.size - 1)
            val gain = gains[lower] + (gains[upper] - gains[lower]) * (source - lower)
            result[index] = gain.coerceIn(minDb, maxDb)
        }
        return result
    }

    /**
     * 对一组控制点按对数频率插值
     * @param frequencies - 升序中心频率
     * @param gains - 与频率同长的增益
     * @param target - 目标频率
     * @returns 插值增益
     */
    private fun logInterpolate(frequencies: DoubleArray, gains: FloatArray, target: Double): Float {
        if (target <= frequencies.first()) return gains.first()
        if (target >= frequencies.last()) return gains.last()
        for (index in 1 until frequencies.size) {
            if (target <= frequencies[index]) {
                val lower = frequencies[index - 1]
                val upper = frequencies[index]
                val ratio = (kotlin.math.ln(target) - kotlin.math.ln(lower)) / (kotlin.math.ln(upper) - kotlin.math.ln(lower))
                return (gains[index - 1] + (gains[index] - gains[index - 1]) * ratio).toFloat()
            }
        }
        return gains.last()
    }
}
