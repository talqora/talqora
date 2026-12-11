import { useCallback, useEffect, useMemo, useState } from 'react';
import { Table, Tag, Space, InputNumber } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { EditOutlined, SearchOutlined } from '@ant-design/icons';
import { listUsers, setUserQuota, setUserAIAccess, type UserUsageItem } from './api';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import Button from '@/globalComponents/button';
import styles from './admin.module.scss';

function fmtCost(v: number | null | undefined): string {
  if (v === null || v === undefined) return '0';
  return v.toFixed(6);
}

// 每行的限额编辑草稿:undefined = 未在编辑;{editing: true, value} = 编辑中
interface Draft {
  editing: boolean;
  value: number | null;
}

function Tokens() {
  const { t } = useLang();
  const toast = useToast();
  const [items, setItems] = useState<UserUsageItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, Draft | undefined>>({});
  // 用户搜索(用户名/邮箱/id 子串,前端过滤):管理页常用于定位具体用户再设限额
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (u) =>
        u.username.toLowerCase().includes(q) ||
        (u.email ?? '').toLowerCase().includes(q) ||
        String(u.id) === q,
    );
  }, [items, query]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listUsers();
      setItems(res.data?.items ?? []);
    } catch {
      // 拦截器已 toast
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function startEdit(row: UserUsageItem) {
    setDrafts((d) => ({ ...d, [row.id]: { editing: true, value: row.dailyCostLimit } }));
  }

  function cancelEdit(row: UserUsageItem) {
    setDrafts((d) => ({ ...d, [row.id]: undefined }));
  }

  async function saveLimit(row: UserUsageItem) {
    const draft = drafts[row.id];
    if (!draft?.editing) return;
    const value = draft.value;
    if (value !== null && (isNaN(value) || value < 0)) {
      toast.err(t('admin.tokens.invalidLimit'));
      return;
    }
    try {
      await setUserQuota(row.id, value);
      toast.ok(t('admin.tokens.saved'));
      setDrafts((d) => ({ ...d, [row.id]: undefined }));
      await load();
    } catch {
      // 拦截器已 toast
    }
  }

  async function setUnlimited(row: UserUsageItem) {
    try {
      await setUserQuota(row.id, null);
      toast.ok(t('admin.tokens.saved'));
      setDrafts((d) => ({ ...d, [row.id]: undefined }));
      await load();
    } catch {
      // 拦截器已 toast
    }
  }

  async function toggleAI(row: UserUsageItem) {
    try {
      await setUserAIAccess(row.id, !row.aiEnabled);
      toast.ok(t('admin.tokens.saved'));
      setDrafts((d) => ({ ...d, [row.id]: undefined }));
      await load();
    } catch {
      // 拦截器已 toast
    }
  }

  const columns: ColumnsType<UserUsageItem> = [
    {
      title: t('admin.tokens.col.id'),
      dataIndex: 'id',
      key: 'id',
      width: 70,
    },
    {
      title: t('admin.tokens.col.username'),
      dataIndex: 'username',
      key: 'username',
      width: 140,
      render: (v: string) => <span className={styles.userName}>{v}</span>,
    },
    {
      title: t('admin.tokens.col.email'),
      dataIndex: 'email',
      key: 'email',
      width: 200,
      render: (v: string | null) => v ?? '—',
    },
    {
      title: t('admin.tokens.col.role'),
      dataIndex: 'isAdmin',
      key: 'isAdmin',
      width: 100,
      render: (isAdmin: boolean) =>
        isAdmin ? (
          <Tag color="gold">{t('admin.tokens.col.admin')}</Tag>
        ) : (
          <Tag>{t('admin.tokens.col.user')}</Tag>
        ),
    },
    {
      title: t('admin.tokens.col.aiAccess'),
      dataIndex: 'aiEnabled',
      key: 'aiEnabled',
      width: 110,
      render: (v: boolean) =>
        v ? (
          <Tag color="green">{t('admin.tokens.aiEnabled')}</Tag>
        ) : (
          <Tag color="red">{t('admin.tokens.aiDisabled')}</Tag>
        ),
    },
    {
      title: t('admin.tokens.col.todayPrompt'),
      dataIndex: 'todayPromptTokens',
      key: 'todayPromptTokens',
      width: 110,
      align: 'right',
      render: (v: number) => v.toLocaleString(),
    },
    {
      title: t('admin.tokens.col.todayCompletion'),
      dataIndex: 'todayCompletionTokens',
      key: 'todayCompletionTokens',
      width: 110,
      align: 'right',
      render: (v: number) => v.toLocaleString(),
    },
    {
      title: t('admin.tokens.col.todayCost'),
      dataIndex: 'todayCost',
      key: 'todayCost',
      width: 140,
      align: 'right',
      render: (v: number) => <span className={styles.cost}>${fmtCost(v)}</span>,
    },
    {
      title: t('admin.tokens.col.totalCost'),
      dataIndex: 'totalCost',
      key: 'totalCost',
      width: 140,
      align: 'right',
      render: (v: number) => <span className={styles.cost}>${fmtCost(v)}</span>,
    },
    {
      title: t('admin.tokens.col.dailyLimit'),
      dataIndex: 'dailyCostLimit',
      key: 'dailyCostLimit',
      width: 140,
      align: 'right',
      // 未开通 AI 时额度不生效;开通后 0/null = 不限额,正数 = 限额
      render: (v: number | null, row) =>
        !row.aiEnabled ? (
          <span className={styles.limitUnlimited}>{t('admin.tokens.aiDisabled')}</span>
        ) : (
          <span className={v === null || v === 0 ? styles.limitUnlimited : styles.limit}>
            {v === null || v === 0 ? t('admin.tokens.unlimited') : `$${v}`}
          </span>
        ),
    },
    {
      title: t('admin.tokens.col.actions'),
      key: 'actions',
      width: 360,
      render: (_, row) => {
        const draft = drafts[row.id];
        if (draft?.editing) {
          return (
            <Space size={4}>
              <InputNumber
                size="small"
                style={{ width: 110 }}
                min={0}
                step={0.1}
                placeholder={t('admin.tokens.unlimited')}
                value={draft.value}
                onChange={(v) =>
                  setDrafts((d) => ({ ...d, [row.id]: { editing: true, value: v ?? null } }))
                }
              />
              <Button variant="primary" size="sm" type="button" onClick={() => saveLimit(row)}>
                {t('admin.tokens.save')}
              </Button>
              <Button variant="ghost" size="sm" type="button" onClick={() => cancelEdit(row)}>
                {t('common.cancel')}
              </Button>
            </Space>
          );
        }
        return (
          <Space size={4}>
            <Button variant="ghost" size="sm" type="button" icon={<EditOutlined />} onClick={() => startEdit(row)}>
              {t('common.edit')}
            </Button>
            <Button variant="ghost" size="sm" type="button" onClick={() => setUnlimited(row)}>
              {t('admin.tokens.setUnlimited')}
            </Button>
            <Button variant="ghost" size="sm" type="button" onClick={() => toggleAI(row)}>
              {row.aiEnabled ? t('admin.tokens.disableAI') : t('admin.tokens.enableAI')}
            </Button>
          </Space>
        );
      },
    },
  ];

  return (
    <div className={styles.page}>
      <header className={styles.pageHead}>
        <h2 className={styles.pageTitle}>{t('admin.tokens.title')}</h2>
        <Space>
          <div className={styles.searchBox}>
            <SearchOutlined className={styles.searchIcon} />
            <input
              className={styles.searchInput}
              placeholder={t('admin.tokens.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </Space>
      </header>
      <Table<UserUsageItem>
        className={styles.table}
        rowKey="id"
        columns={columns}
        dataSource={filtered}
        loading={loading}
        locale={{ emptyText: t('admin.tokens.empty') }}
        pagination={{ pageSize: 20, showSizeChanger: true, hideOnSinglePage: true }}
        scroll={{ x: 1650 }}
      />
    </div>
  );
}

export default Tokens;
