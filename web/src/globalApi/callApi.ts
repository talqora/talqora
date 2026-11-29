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
export const getActiveCall = async () => {
  const res = await get<{ call: ActiveCallInfo | null }>('/call/active');
  return (res.data?.call ?? null) as ActiveCallInfo | null;
};

/** 未接来电列表(最新在前)。 */
export const getMissedCalls = async () => {
  const res = await get<{ missed: MissedCall[] }>('/call/missed');
  return (res.data?.missed ?? []) as MissedCall[];
};

/** 供类型复用(其他文件 import 时避免未使用告警)。 */
export type CallApiResponse = ApiResponse<unknown>;
