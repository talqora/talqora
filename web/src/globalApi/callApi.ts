import { get } from '@/utils/http';
import type { ApiResponse } from '@/globalType/apiResponse';

// 呼叫可达性 REST(回前台 resync 用):活跃通话探测 + 未接来电。

export interface ActiveCallInfo {
  callId: string;
  callType: 'voice' | 'video';
  status: 'ringing' | 'connected' | 'reconnecting';
  startTime: number | null;
  myRole: 'caller' | 'callee';
  peerId: number;
}

export interface MissedCall {
  callId: string;
  caller: { id: number; username?: string; nickname?: string; avatar?: string };
  callType: 'voice' | 'video';
  ts: number;
}

/** 活跃通话探测:回前台时恢复「振铃/通话中」界面。无活跃通话返回 null。 */
// 【AVC-56】探测当前是否存在活跃通话(回前台 resync 时恢复振铃/通话界面)。
//
// 【执行流程】调用 useAppResync 在页面回到前台后发 GET /call/active:后台挂起期间可能漏掉 call:start/call:accept
// 等实时帧,这里用 REST 向服务端要权威的通话状态(含 callId/callType/status/startTime/myRole/peerId)。
// 有活跃通话时调用方据 status/myRole 用 restoreCall 恢复界面,必要时触发 rejoin(见 AVC-28);
// 无活跃通话时返回 null,不打扰当前界面。
export const getActiveCall = async () => {
  const res = await get<{ call: ActiveCallInfo | null }>('/call/active');
  return (res.data?.call ?? null) as ActiveCallInfo | null;
};

/** 未接来电列表(最新在前)。 */
// 【AVC-57】拉取未接来电列表(回前台 resync 补提示)。
//
// 【执行流程】发 GET /call/missed,服务端返回最新在前的 MissedCall 数组(含 callId/主叫/callType/时间)。
// useAppResync 把列表通过 window 自定义事件 oc:missed-calls 交给 useCall(见 AVC-28):
// useCall 按 callId 去重后弹带「回拨」按钮的通知,避免与实时 call:missed 帧重复提示。
export const getMissedCalls = async () => {
  const res = await get<{ missed: MissedCall[] }>('/call/missed');
  return (res.data?.missed ?? []) as MissedCall[];
};

/** 供类型复用(其他文件 import 时避免未使用告警)。 */
export type CallApiResponse = ApiResponse<unknown>;
