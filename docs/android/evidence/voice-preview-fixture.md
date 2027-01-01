# 语音预览验证音频

voice-preview-660hz.wav 是本仓为 Android 语音预览回归生成的 3 秒 660 Hz 单声道 PCM WAV，采样率 22050 Hz

音频由正弦函数生成，不包含用户声音、第三方内容或凭据。真实播放器验证使用 HTTPS raw 地址，并用独立隔离测试包的 AudioPlaybackCapture 区分 220 Hz 主音乐与 660 Hz 预览

此文件仅用于可重复验证，不进入产品歌曲队列、缓存或发行配置
