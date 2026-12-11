import axios from 'axios';
import { post, get, put } from '@/utils/http';
import { API_BASE_URL } from '@/utils/runtime';

// ── 管理员会话 ──
export interface AdminProfile {
  id: number;
  username: string;
  email: string | null;
  nickname: string | null;
  avatar: string | null;
  status: string;
  isAdmin: boolean;
}

export const adminLogin = (username: string, password: string) =>
  post<AdminProfile>('/api/admin/login', { username, password });

// 会话探测走裸 axios(不走全局拦截器):未登录时返回 null 而不是触发 401 → 跳 /auth,
// 否则 /admin 页面会在未登录时被全局拦截器劫持到主站登录页。
export const adminMe = async (): Promise<AdminProfile | null> => {
  try {
    const res = await axios.get<{ data: AdminProfile }>(`${API_BASE_URL}/api/admin/me`, {
      withCredentials: true,
      timeout: 10000,
    });
    return res.data?.data ?? null;
  } catch {
    return null;
  }
};

export const adminLogout = () => post('/api/logout');

// ── 邀请码 ──
export interface InviteCodeItem {
  id: number;
  code: string;
  status: 'active' | 'used';
  createdBy: number | null;
  usedBy: number | null;
  createdAt: string;
  usedAt: string | null;
}

export const listInviteCodes = (params?: { status?: string; limit?: number; offset?: number }) =>
  get<{ items: InviteCodeItem[]; total: number }>('/api/admin/invite-codes', { params });

export const createInviteCode = () =>
  post<InviteCodeItem>('/api/admin/invite-codes');

// ── 用户 token 用量与限额 ──
export interface UserUsageItem {
  id: number;
  username: string;
  email: string | null;
  isAdmin: boolean;
  aiEnabled: boolean;
  dailyCostLimit: number | null;
  todayPromptTokens: number;
  todayCompletionTokens: number;
  todayCost: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCost: number;
  createdAt: string;
}

export const listUsers = () => get<{ items: UserUsageItem[] }>('/api/admin/users');

export const setUserQuota = (userId: number, dailyCostLimit: number | null) =>
  put(`/api/admin/users/${userId}/quota`, { dailyCostLimit });

export const setUserAIAccess = (userId: number, aiEnabled: boolean) =>
  put(`/api/admin/users/${userId}/ai-access`, { aiEnabled });
