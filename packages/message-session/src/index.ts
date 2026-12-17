/**
 * message-session 骨架包：消息会话的归属、标识与会话状态记录。
 *
 * 定位：把 IM 侧的会话（私聊 / 线程 / 群内 @）与平台侧的 session 对齐，
 * 记录会话归属与状态；不负责触发判定、合并、投递调度（这些在 behavior / gateway）。
 *
 * 实现归落地工作清单批次；当前仅占位导出，不承载行为。
 */

/** 平台侧会话标识（占位类型，具体形态以落地批次契约为准）。 */
export type MessageSessionId = string;
