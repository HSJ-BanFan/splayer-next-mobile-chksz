import { isLocaleCode } from "@shared/types/settings";
import type { LocaleCode } from "@shared/types/settings";

interface MainMessages {
  prev: string;
  play: string;
  pause: string;
  next: string;
  addToLiked: string;
  removeFromLiked: string;
  shuffle: string;
  sequential: string;
  repeatList: string;
  repeatOne: string;
  openDesktopLyric: string;
  closeDesktopLyric: string;
  openDynamicIsland: string;
  closeDynamicIsland: string;
  openTaskbarLyric: string;
  closeTaskbarLyric: string;
  loginNetease: string;
  quit: string;
}

const messages: Record<LocaleCode, MainMessages> = {
  "zh-CN": {
    prev: "上一曲",
    play: "播放",
    pause: "暂停",
    next: "下一曲",
    addToLiked: "添加到我喜欢",
    removeFromLiked: "从我喜欢中移除",
    shuffle: "随机播放",
    sequential: "顺序播放",
    repeatList: "列表循环",
    repeatOne: "单曲循环",
    openDesktopLyric: "开启桌面歌词",
    closeDesktopLyric: "关闭桌面歌词",
    openDynamicIsland: "开启灵动岛",
    closeDynamicIsland: "关闭灵动岛",
    openTaskbarLyric: "开启任务栏歌词",
    closeTaskbarLyric: "关闭任务栏歌词",
    loginNetease: "登录 NCM",
    quit: "退出",
  },
  "zh-TW": {
    prev: "上一首",
    play: "播放",
    pause: "暫停",
    next: "下一首",
    addToLiked: "加入我喜歡的音樂",
    removeFromLiked: "從我喜歡的音樂中移除",
    shuffle: "隨機播放",
    sequential: "依序播放",
    repeatList: "清單循環",
    repeatOne: "單曲循環",
    openDesktopLyric: "開啟桌面歌詞",
    closeDesktopLyric: "關閉桌面歌詞",
    openDynamicIsland: "開啟動態島",
    closeDynamicIsland: "關閉動態島",
    openTaskbarLyric: "開啟工作列歌詞",
    closeTaskbarLyric: "關閉工作列歌詞",
    loginNetease: "登入 NCM",
    quit: "結束",
  },
  "en-US": {
    prev: "Previous",
    play: "Play",
    pause: "Pause",
    next: "Next",
    addToLiked: "Add to Liked",
    removeFromLiked: "Remove from Liked",
    shuffle: "Shuffle",
    sequential: "Sequential",
    repeatList: "Repeat All",
    repeatOne: "Repeat One",
    openDesktopLyric: "Open Desktop Lyric",
    closeDesktopLyric: "Close Desktop Lyric",
    openDynamicIsland: "Open Dynamic Island",
    closeDynamicIsland: "Close Dynamic Island",
    openTaskbarLyric: "Open Taskbar Lyric",
    closeTaskbarLyric: "Close Taskbar Lyric",
    loginNetease: "Log in to NCM",
    quit: "Quit",
  },
  "ja-JP": {
    prev: "前の曲",
    play: "再生",
    pause: "一時停止",
    next: "次の曲",
    addToLiked: "お気に入りに追加",
    removeFromLiked: "お気に入りから削除",
    shuffle: "シャッフル再生",
    sequential: "順番に再生",
    repeatList: "リストリピート",
    repeatOne: "1 曲リピート",
    openDesktopLyric: "デスクトップ歌詞を表示",
    closeDesktopLyric: "デスクトップ歌詞を閉じる",
    openDynamicIsland: "ダイナミックアイランドを表示",
    closeDynamicIsland: "ダイナミックアイランドを閉じる",
    openTaskbarLyric: "タスクバー歌詞を表示",
    closeTaskbarLyric: "タスクバー歌詞を閉じる",
    loginNetease: "NCM にログイン",
    quit: "終了",
  },
};

let currentLocale: LocaleCode = "zh-CN";

/** 获取翻译文本 */
export const t = (key: keyof MainMessages): string => messages[currentLocale][key];

/**
 * 切换语言，返回是否发生变化
 *
 * 主进程词表只覆盖内置语言，插件注册的语言一律按英文处理，避免读不到词条时崩溃
 * @param locale - 目标语言，可能是插件注册的语言代码
 * @returns 是否发生变化
 */
export const setLocale = (locale: string): boolean => {
  const next = isLocaleCode(locale) ? locale : "en-US";
  if (currentLocale === next) return false;
  currentLocale = next;
  return true;
};

/** 获取当前语言 */
export const getLocale = (): LocaleCode => currentLocale;
