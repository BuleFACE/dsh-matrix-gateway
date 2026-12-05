/**
 * C7 AG-UI 出口的最小客户端契约。
 *
 * 端点（platform-core）：
 *   GET /v1/sessions/:sid/agui/snapshot
 *   GET /v1/sessions/:sid/agui/events?afterCursor=&limit=
 *   GET /v1/sessions/:sid/agui/stream   SSE，支持 Last-Event-ID
 *
 * 鉴权：X-Internal-Token = c7.internalToken；fail-closed。
 */
export interface C7ClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

export type AgUiEventType =
  | 'RUN_STARTED'
  | 'RUN_FINISHED'
  | 'RUN_ERROR'
  | 'STEP_STARTED'
  | 'STEP_FINISHED'
  | 'TEXT_MESSAGE_START'
  | 'TEXT_MESSAGE_CONTENT'
  | 'TEXT_MESSAGE_END'
  | 'TOOL_CALL_START'
  | 'TOOL_CALL_ARGS'
  | 'TOOL_CALL_END'
  | 'TOOL_CALL_RESULT'
  | 'STATE_SNAPSHOT'
  | 'STATE_DELTA'
  | 'SUBAGENT_STARTED'
  | 'SUBAGENT_FINISHED'
  | 'SUBAGENT_ERROR'
  | 'CUSTOM';

export interface AgUiEvent {
  readonly type: AgUiEventType;
  readonly runId?: string;
  readonly messageId?: string;
  readonly delta?: string;
  readonly message?: string;
  readonly code?: string;
  readonly [key: string]: unknown;
}

/**
 * TODO(MG-02): 订阅 SSE，带回退重连与 Last-Event-ID 续传。
 * 只暴露 onEvent / close，不暴露原始流。
 */
export class C7Stream {
  constructor(_options: C7ClientOptions, _sessionId: string, _onEvent: (event: AgUiEvent) => void) {
    throw new Error('TODO(MG-02): C7Stream');
  }

  close(): void {
    throw new Error('TODO(MG-02): C7Stream.close');
  }
}

/**
 * 聚合器：把 TEXT_MESSAGE_CONTENT 拼成完整文本，RUN_FINISHED 时交出去。
 * 非文本事件（tool/step/state）最小集忽略，但必须消费掉，不能阻塞流。
 *
 * TODO(MG-02): 实现。
 */
export class RunAggregator {
  push(_event: AgUiEvent): { readonly done: false } | { readonly done: true; readonly text: string; readonly runId: string } {
    throw new Error('TODO(MG-02): RunAggregator.push');
  }
}
