import type { Component } from "vue";

/** 动作栏最多直显的普通动作数量 */
export const ACTION_BAR_DIRECT_LIMIT = 5;
/** 动作栏含「更多」在内的可见按钮上限 */
export const ACTION_BAR_VISIBLE_LIMIT = ACTION_BAR_DIRECT_LIMIT + 1;
/** 溢出菜单项中动作键的前缀 */
export const ACTION_BAR_MENU_KEY_PREFIX = "action-bar:";

/** 可排序、可收纳的动作描述符 */
export interface ActionBarAction {
  /** 动作唯一标识 */
  id: string;
  /** 按钮与菜单共用的文案 */
  label: string;
  /** 动作原图标，菜单和直显按钮共用 */
  icon: Component;
  /** 直显优先级，数值越大越靠左；同值按 id 字典序保持确定 */
  priority: number;
  /** 当前是否可见，隐藏项不参与计数与排序 */
  visible: boolean;
  /** 当前是否处于激活态，直显按钮与菜单图标同步呈现 */
  active?: boolean;
  /** 当前是否禁用，直显按钮和菜单项都不可触发 */
  disabled?: boolean;
  /** 非激活态附着的样式类，用于沿用原入口的弱化配色 */
  inactiveClass?: string;
  /** 激活时是否切换高亮底色，图标本身表达状态的动作可设为 false */
  activeSurface?: boolean;
  /** 直显按钮的悬停提示 */
  title?: string;
  /** 直显按钮的无障碍名称 */
  ariaLabel?: string;
  /** 动作原行为，直显或移入菜单后都必须调用它 */
  handler: () => void;
}

/** 动作栏一次布局的结果 */
export interface ActionBarLayout<T extends ActionBarAction = ActionBarAction> {
  /** 直接显示的动作 */
  direct: T[];
  /** 收纳进「更多」的动作，保持优先级顺序 */
  overflow: T[];
  /** 当前隐藏的动作，保留原描述符供状态恢复使用 */
  hidden: T[];
}

/**
 * 过滤隐藏动作并按稳定优先级排序
 * @param actions - 完整动作列表
 * @returns 可见动作的有序副本
 */
export const getVisibleActionBarActions = <T extends ActionBarAction>(actions: readonly T[]): T[] =>
  actions
    .filter((action) => action.visible)
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/**
 * 把可见动作切分为直显、溢出和隐藏三组
 * @param actions - 完整动作列表
 * @returns 最多保留直显上限个普通动作，其余可见动作全部进入溢出菜单
 */
export const layoutActionBar = <T extends ActionBarAction>(
  actions: readonly T[],
): ActionBarLayout<T> => {
  const sorted = getVisibleActionBarActions(actions);
  const direct = sorted.slice(0, ACTION_BAR_DIRECT_LIMIT);
  const overflow = sorted.slice(ACTION_BAR_DIRECT_LIMIT);
  const visibleIds = new Set(sorted.map((action) => action.id));
  return {
    direct,
    overflow,
    hidden: actions.filter((action) => !visibleIds.has(action.id)),
  };
};

/**
 * 生成溢出菜单项对应的动作键
 * @param id - 动作唯一标识
 * @returns 带动作前缀的菜单键
 */
export const createActionBarMenuKey = (id: string): string => `${ACTION_BAR_MENU_KEY_PREFIX}${id}`;

/**
 * 从菜单回传键中还原动作标识
 * @param key - 菜单项键
 * @returns 属于动作栏的键返回动作标识，否则返回 null
 */
export const getActionBarIdFromMenuKey = (key: string): string | null =>
  key.startsWith(ACTION_BAR_MENU_KEY_PREFIX) ? key.slice(ACTION_BAR_MENU_KEY_PREFIX.length) : null;
