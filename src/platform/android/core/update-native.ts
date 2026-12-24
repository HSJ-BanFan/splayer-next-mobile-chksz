/**
 * 原生更新插件 SplayerUpdate 的类型化封装
 *
 * 下载、通知栏进度与安装都由原生侧完成，渲染层只负责发起与展示
 */

import type { PluginListenerHandle } from "@capacitor/core";
import { registerNativePlugin, subscribeNativeEvent } from "../native";

/** 原生下载阶段，是 UpdatePhase 的子集 */
export type NativeUpdatePhase = "idle" | "downloading" | "downloaded" | "installing" | "error";

/** 原生下载快照，与通知栏进度同源 */
export interface NativeUpdateSnapshot {
  /** 当前阶段 */
  phase: NativeUpdatePhase;
  /** 百分比 0-100 */
  percent: number;
  /** 已下载字节数 */
  bytes: number;
  /** 安装包总字节数，未知为 0 */
  total: number;
  /** 安装包文件名 */
  fileName: string;
  /** 安装包在应用私有目录中的路径 */
  filePath: string;
  /** 原生失败信息 */
  error: string | null;
}

/** 下载请求参数 */
export interface StartDownloadOptions {
  /** 已排好序的候选下载地址，原生逐个尝试、失败换下一个 */
  urls: string[];
  /** 保存的安装包文件名 */
  fileName: string;
  /** 预期字节数，用于进度与校验；Atom 源未知时为 0 */
  expectedSize: number;
  /** 发布附件提供的 SHA-256，64 位小写十六进制 */
  sha256: string;
}

/** SplayerUpdate 插件契约 */
export interface SplayerUpdatePlugin {
  /** 读取设备主 ABI，如 arm64-v8a */
  getAbi: () => Promise<{ abi: string }>;
  /** 读取原生下载快照 */
  getState: () => Promise<NativeUpdateSnapshot>;
  /** 开始下载，原生侧已有下载任务时直接忽略 */
  startDownload: (options: StartDownloadOptions) => Promise<void>;
  /** 拉起系统安装器 */
  install: () => Promise<{ ok: boolean; error: string | null }>;
  /** 读取并清除「用户点了通知」的一次性标记 */
  consumeOpenRequest: () => Promise<{ open: boolean }>;
  /** 事件订阅 */
  addListener: (
    eventName: string,
    listener: (payload: never) => void,
  ) => Promise<PluginListenerHandle>;
}

/** 原生更新插件代理 */
export const updatePlugin = registerNativePlugin<SplayerUpdatePlugin>("SplayerUpdate");

/**
 * 订阅下载进度
 * @param handler - 收到原生快照时回调
 * @returns 退订函数
 */
export const onUpdateProgress = (handler: (snapshot: NativeUpdateSnapshot) => void): (() => void) =>
  subscribeNativeEvent(updatePlugin, "progress", handler);

/**
 * 订阅「用户点了下载通知」事件
 * @param handler - 事件回调
 * @returns 退订函数
 */
export const onUpdateOpenProgress = (handler: () => void): (() => void) =>
  subscribeNativeEvent(updatePlugin, "openProgress", handler);
